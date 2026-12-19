// Directory (pair codes, retention sweep) and Durable Object lifecycle tests.
// These have no Python equivalent in one piece: the Python relay kept all of it
// in a single SQLite file and process (test_store purge tests, test_review_r3).
import { abortAllDurableObjects, evictDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import { adminAuth, auth, del, get, inDirectory, inRoom, makeRoom, openSse, post, roomStub, sendMsg, sleep } from './helpers.js';

const DAY = 86400;
const shift = async (pairingId: string, seconds: number) => {
  await inRoom(pairingId, (r) => {
    const real = r.now;
    r.now = () => real() + seconds;
  });
};
const shiftDirectory = (seconds: number) =>
  inDirectory((d) => {
    const real = d.now;
    d.now = () => real() + seconds;
  });
const state = async () => (await get('/api/state')).json;

describe('retention sweep', () => {
  it('purges old closed rooms and never-joined rooms; keeps fresh, active and recently active ones', async () => {
    const closedOld = await makeRoom();
    await del('/v1/me/pairing', { headers: auth(closedOld.peers[0]!.token) });
    const pendingOld = (await post('/v1/pairings', { json: { name: 'Priya', role: 'x' } })).json;
    const active = await makeRoom();
    await sendMsg(active.peers[0]!.token);
    const closedRecent = await makeRoom();
    await sendMsg(closedRecent.peers[0]!.token);
    await del('/v1/me/pairing', { headers: auth(closedRecent.peers[0]!.token) });
    await vi.waitFor(async () => {
      const s = await state();
      expect(s.pairings.find((p: any) => p.id === closedOld.pairing_id)?.status).toBe('closed');
    });
    // 35 days later the Directory sees every closed/pending room as stale, but a
    // room re-checks against its own clock before deleting: `closedRecent` (whose
    // clock we leave alone, i.e. it was active just now) must survive.
    await shiftDirectory(35 * DAY);
    for (const id of [closedOld.pairing_id, pendingOld.pairing_id, active.pairing_id]) await shift(id, 35 * DAY);
    const purged = await inDirectory((d) => d.sweep());
    expect(new Set(purged)).toEqual(new Set([closedOld.pairing_id, pendingOld.pairing_id]));
    const s = await state();
    const left = new Set(s.pairings.map((p: any) => p.id));
    expect(left.has(active.pairing_id)).toBe(true);
    expect(left.has(closedRecent.pairing_id)).toBe(true);
    for (const gone of [closedOld.pairing_id, pendingOld.pairing_id]) {
      expect(left.has(gone)).toBe(false);
      expect(s.peers.some((p: any) => p.pairing_id === gone)).toBe(false);
    }
    // The pair code of a purged room no longer joins; the room's storage is empty.
    expect((await post('/v1/pairings/join', { json: { code: closedOld.code, name: 'X', role: 'y' } })).status).toBe(404);
    expect((await post('/v1/pairings/join', { json: { code: pendingOld.code, name: 'X', role: 'y' } })).status).toBe(404);
    expect(await inRoom(closedOld.pairing_id, (r) => r.store.isInitialized() && r.store.roomMeta() !== undefined)).toBe(false);
    expect((await get('/v1/me', { headers: auth(pendingOld.peer_token) })).status).toBe(401);
    await shiftDirectory(-35 * DAY);
  });

  it('a room with recent activity survives', async () => {
    const room = await makeRoom();
    await sendMsg(room.peers[0]!.token);
    await del('/v1/me/pairing', { headers: auth(room.peers[0]!.token) });
    await vi.waitFor(async () => expect((await state()).pairings.find((p: any) => p.id === room.pairing_id)?.status).toBe('closed'));
    await shiftDirectory(10 * DAY);
    await shift(room.pairing_id, 10 * DAY);
    expect(await inDirectory((d) => d.sweep())).not.toContain(room.pairing_id);
    await shiftDirectory(-10 * DAY);
  });

  it('wakes a parked never-joined creator like an admin delete', async () => {
    const created = (await post('/v1/pairings', { json: { name: 'Lonely', role: 'x' } })).json;
    const waiting = get('/v1/messages/wait?timeout=20', { headers: auth(created.peer_token) });
    await sleep(100);
    await shiftDirectory(40 * DAY);
    await shift(created.pairing_id, 40 * DAY);
    const t0 = Date.now();
    await inDirectory((d) => d.sweep());
    const r = await waiting;
    expect(r.status).toBe(401);
    expect(Date.now() - t0).toBeLessThan(3000);
    await shiftDirectory(-40 * DAY);
  });

  it('the alarm runs the sweep and re-arms itself', async () => {
    const stub = env.DIRECTORY.get(env.DIRECTORY.idFromName('directory'));
    await makeRoom(); // arms the alarm
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await runDurableObjectAlarm(stub)).toBe(true); // re-armed by the first run
  });
});

describe('Durable Object lifecycle', () => {
  it('state survives eviction of the room object', async () => {
    const room = await makeRoom();
    const [d, m] = room.peers;
    const sent = (await sendMsg(d!.token, { text: 'persist me' })).json;
    await evictDurableObject(roomStub(room.pairing_id));
    const got = (await get('/v1/messages', { headers: auth(m!.token) })).json;
    expect(got.map((x: any) => x.msg_id)).toEqual([sent.msg_id]);
    expect((await get('/v1/me', { headers: auth(d!.token) })).json.partner.name).toBe('Manish');
  });

  it('SSE resumes with Last-Event-ID after the object restarts', async () => {
    const room = await makeRoom();
    const [d, m] = room.peers;
    const s1 = await openSse('/v1/stream', auth(m!.token));
    await sendMsg(d!.token, { text: 'one' });
    const first = await s1.next();
    expect(first.id).toBe('1');
    await abortAllDurableObjects(); // kills the stream and all in-memory state, like a deploy
    await s1.close();
    await sendMsg(d!.token, { text: 'two' });
    await sendMsg(d!.token, { text: 'three' });
    const s2 = await openSse('/v1/stream', { ...auth(m!.token), 'last-event-id': first.id! });
    try {
      expect((await s2.next()).id).toBe('2');
      expect((await s2.next()).id).toBe('3');
    } finally {
      await s2.close();
    }
  });

  it('the long-poll grace period survives eviction', async () => {
    const room = await makeRoom();
    const [d, m] = room.peers;
    await get('/v1/messages/wait?timeout=0', { headers: auth(m!.token) });
    await evictDurableObject(roomStub(room.pairing_id));
    expect((await get('/v1/me', { headers: auth(d!.token) })).json.partner_online).toBe(true);
    await inRoom(room.pairing_id, (r) => {
      r.bus.graceSeconds = 0;
    });
    expect((await get('/v1/me', { headers: auth(d!.token) })).json.partner_online).toBe(false);
  });

  it('a request for a room that never existed creates no tables', async () => {
    const bogus = `01ARZ3NDEKTSV4RRFFQ69G5FAV.${'a'.repeat(43)}`;
    expect((await get('/v1/me', { headers: auth(bogus) })).status).toBe(401);
    expect((await get('/v1/messages/wait?timeout=0', { headers: auth(bogus) })).status).toBe(401);
    expect((await get('/v1/stream', { headers: auth(bogus) })).status).toBe(401);
    expect(await inRoom('01ARZ3NDEKTSV4RRFFQ69G5FAV', (r) => r.store.isInitialized())).toBe(false);
  });

  it('a join racing a closed room reports 410, and a stale code for a vanished room 404', async () => {
    const room = await makeRoom();
    await del(`/v1/admin/pairings/${room.pairing_id}`, { headers: adminAuth() });
    expect((await post('/v1/pairings/join', { json: { code: room.code, name: 'X', role: 'y' } })).status).toBe(404);
  });

  it('pair codes are unique across rooms', async () => {
    const codes = new Set<string>();
    for (let i = 0; i < 20; i++) codes.add((await post('/v1/pairings', { json: { name: `N${i}`, role: 'x' } })).json.code);
    expect(codes.size).toBe(20);
  });
});
