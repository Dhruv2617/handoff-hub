// Port of test_stream.py, test_rooms.py (SSE parts), test_wait_roster.py,
// test_hardening.py (stream parts) and test_review_r3.py (SSE / closed-room parts).
import { describe, expect, it, vi } from 'vitest';
import { newUlid } from '../src/ids.js';
import { Bus, ROOM_QUEUE_MAX, RoomQueue, SSE_PING, sseFrame } from '../src/stream.js';
import {
  ADMIN, adminAuth, auth, body, del, get, inRoom, makeRoom, openSse, post, sendMsg, sleep, withSse,
} from './helpers.js';

const stream = (token: string, extra: Record<string, string> = {}, query = '') =>
  openSse(`/v1/stream${query}`, { ...auth(token), ...extra });

const spectate = (room: { pairing_id: string }, view: string) => openSse(`/v1/rooms/${room.pairing_id}/stream?as=${view}`);

describe('peer stream (/v1/stream)', () => {
  it('replays missed then live, no duplicates, in order, with ids', async () => {
    const { peers } = await makeRoom();
    const [d, m] = peers;
    for (const t of ['a', 'b', 'c']) await sendMsg(d!.token, { text: t });
    await withSse(await stream(m!.token, {}, '?after_seq=1'), async (events) => {
      await sendMsg(d!.token, { text: 'd' });
      const got = [];
      for (let i = 0; i < 3; i++) got.push(await events.next());
      expect(got.map((e) => e.id)).toEqual(['2', '3', '4']);
      expect(got.every((e) => e.event === 'message')).toBe(true);
      expect(JSON.parse(got[0]!.data!).text).toBe('b');
    });
  });

  it('answers with an SSE content type', async () => {
    const { peers } = await makeRoom();
    const s = await stream(peers[0]!.token);
    expect(s.response.headers.get('content-type')).toContain('text/event-stream');
    await s.close();
  });

  it('resumes from Last-Event-ID', async () => {
    const { peers } = await makeRoom();
    const [d, m] = peers;
    for (const t of ['a', 'b', 'c']) await sendMsg(d!.token, { text: t });
    await withSse(await stream(m!.token, { 'last-event-id': '2' }), async (events) => {
      const e = await events.next();
      expect(e.id).toBe('3');
      expect(JSON.parse(e.data!).text).toBe('c');
    });
  });

  it('Last-Event-ID wins over after_seq', async () => {
    const { peers } = await makeRoom();
    const [d, m] = peers;
    for (const t of ['a', 'b']) await sendMsg(d!.token, { text: t });
    await withSse(await stream(m!.token, { 'last-event-id': '1' }, '?after_seq=0'), async (events) => {
      expect((await events.next()).id).toBe('2');
    });
  });

  it('an invalid Last-Event-ID is 400', async () => {
    const { peers } = await makeRoom();
    const r = await get('/v1/stream', { headers: { ...auth(peers[0]!.token), 'last-event-id': 'not-a-number' } });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe('invalid_last_event_id');
  });

  it('the unpair event reaches the partner', async () => {
    const { peers } = await makeRoom();
    const [d, m] = peers;
    await withSse(await stream(m!.token), async (events) => {
      await del('/v1/me/pairing', { headers: auth(d!.token) });
      const e = await events.next();
      expect(e.event).toBe('unpaired');
      expect(e.data).toBe('');
      expect(await events.ended()).toBe(true);
    });
  });

  it('partner_online flips with an open stream', async () => {
    const { peers } = await makeRoom();
    const [d, m] = peers;
    const s = await stream(m!.token);
    await vi.waitFor(async () => expect((await get('/v1/me', { headers: auth(d!.token) })).json.partner_online).toBe(true));
    const me = (await get('/v1/me', { headers: auth(d!.token) })).json;
    expect(me.online).toEqual([m!.id]);
    await s.close();
    await vi.waitFor(async () => expect((await get('/v1/me', { headers: auth(d!.token) })).json.partner_online).toBe(false));
  });

  it('a long poll counts as online, with a grace period after it ends', async () => {
    const { peers, pairing_id } = await makeRoom();
    const [d, m] = peers;
    expect((await get('/v1/me', { headers: auth(d!.token) })).json.partner_online).toBe(false);
    await get('/v1/messages/wait?timeout=0', { headers: auth(m!.token) });
    expect((await get('/v1/me', { headers: auth(d!.token) })).json.partner_online).toBe(true);
    await inRoom(pairing_id, (room) => {
      room.bus.graceSeconds = 0;
    });
    expect((await get('/v1/me', { headers: auth(d!.token) })).json.partner_online).toBe(false);
  });

  it('a pending room stream does not fire a false unpaired; the creator gets paired', async () => {
    const created = (await post('/v1/pairings', { json: { name: 'Dhruv', role: 'backend' } })).json;
    await withSse(await stream(created.peer_token), async (events) => {
      const joined = (await post('/v1/pairings/join', { json: { code: created.code, name: 'Manish', role: 'frontend' } })).json;
      const paired = await events.next();
      expect(paired.event).toBe('paired');
      const who = JSON.parse(paired.data!);
      expect(who.name).toBe('Manish');
      expect(Object.keys(who).sort()).toEqual(['delivery', 'id', 'mode', 'name', 'prefix', 'role']);
      expect(paired.id).toBe('0');
      await sendMsg(joined.peer_token, { text: 'hello from new partner' });
      expect((await events.next()).event).toBe('message');
    });
  });

  it('emits paired for each joiner', async () => {
    const created = (await post('/v1/pairings', { json: { name: 'Dhruv', role: 'a' } })).json;
    await withSse(await stream(created.peer_token), async (events) => {
      for (const name of ['Manish', 'Priya']) await post('/v1/pairings/join', { json: { code: created.code, name, role: 'b' } });
      const names = [];
      for (let i = 0; i < 2; i++) {
        const ev = await events.next();
        expect(ev.event).toBe('paired');
        names.push(JSON.parse(ev.data!).name);
      }
      expect(names).toEqual(['Manish', 'Priya']);
    });
  });

  it('emits left when one member leaves a trio', async () => {
    const room = await makeRoom(['Dhruv', 'Manish', 'Priya']);
    const [d, m, p] = room.peers;
    await withSse(await stream(m!.token), async (events) => {
      await del('/v1/me/pairing', { headers: auth(p!.token) });
      const ev = await events.next();
      expect(ev.event).toBe('left');
      expect(ev.data).toBe(p!.id);
    });
    expect((await get('/v1/me', { headers: auth(d!.token) })).status).toBe(200);
  });

  it('hands out a final message before unpaired, even when the client was slow', async () => {
    const room = await makeRoom(['Alice', 'Bob']);
    const [a, b] = room.peers;
    await withSse(await stream(b!.token), async (events) => {
      await sendMsg(a!.token, { type: 'handoff', text: 'first' });
      const ev1 = await events.next();
      expect(ev1.event).toBe('message');
      // The member is "slow": the sender's final message and unpair land now.
      await sendMsg(a!.token, { type: 'handoff', text: 'final handoff' });
      await del('/v1/me/pairing', { headers: auth(a!.token) });
      const ev2 = await events.next();
      const ev3 = await events.next();
      expect(ev2.event).toBe('message');
      expect(JSON.parse(ev2.data!).text).toBe('final handoff');
      expect(ev3.event).toBe('unpaired');
    });
  });

  it('unpair wakes the leaver itself too', async () => {
    const { peers } = await makeRoom();
    await withSse(await stream(peers[0]!.token), async (events) => {
      await del('/v1/me/pairing', { headers: auth(peers[0]!.token) });
      expect((await events.next()).event).toBe('unpaired');
    });
  });
});

describe('closed rooms: a member whose partner left can still collect', () => {
  async function finalThenUnpair() {
    const room = await makeRoom();
    const [d, m] = room.peers;
    const final = (await sendMsg(d!.token, { text: 'final' })).json;
    expect((await del('/v1/me/pairing', { headers: auth(d!.token) })).status).toBe(204);
    return { d: d!, m: m!, final };
  }

  it('list serves the final message, then 401', async () => {
    const { m, final } = await finalThenUnpair();
    const r = await get('/v1/messages', { headers: auth(m.token) });
    expect(r.status).toBe(200);
    expect(r.json.map((x: any) => x.text)).toEqual(['final']);
    expect((await get(`/v1/messages?after_seq=${final.seq}`, { headers: auth(m.token) })).status).toBe(401);
  });

  it('wait serves the final message, then 401', async () => {
    const { m, final } = await finalThenUnpair();
    const r = await get('/v1/messages/wait?timeout=0', { headers: auth(m.token) });
    expect(r.status).toBe(200);
    expect(r.json.map((x: any) => x.text)).toEqual(['final']);
    expect((await get(`/v1/messages/wait?timeout=0&after_seq=${final.seq}`, { headers: auth(m.token) })).status).toBe(401);
  });

  it('a stream reconnect replays, then unpaired', async () => {
    const { m } = await finalThenUnpair();
    await withSse(await stream(m.token, { 'last-event-id': '0' }), async (events) => {
      expect(events.status).toBe(200);
      const first = await events.next();
      expect(first.event).toBe('message');
      expect(JSON.parse(first.data!).text).toBe('final');
      expect((await events.next()).event).toBe('unpaired');
    });
  });

  it('an ack is allowed, a reject / send / me / mode are not', async () => {
    const { m, final } = await finalThenUnpair();
    const h = auth(m.token);
    const url = `/v1/messages/${final.msg_id}/status`;
    expect((await post(url, { headers: h, json: { status: 'rejected', reason: 'no' } })).status).toBe(401);
    expect((await post(url, { headers: h, json: { status: 'accepted' } })).status).toBe(204);
    expect((await sendMsg(m.token, { text: 'late' })).status).toBe(401);
    expect((await get('/v1/me', { headers: h })).status).toBe(401);
    expect((await (await import('./helpers.js')).put('/v1/me/mode', { headers: h, json: { mode: 'auto' } })).status).toBe(401);
  });

  it('the member who left is refused on the read routes', async () => {
    const { d } = await finalThenUnpair();
    const h = auth(d.token);
    expect((await get('/v1/messages', { headers: h })).status).toBe(401);
    expect((await get('/v1/messages/wait?timeout=0', { headers: h })).status).toBe(401);
    expect((await get('/v1/stream', { headers: h })).status).toBe(401);
  });

  it('a direct question to a leaver is withdrawn and the asker is woken with a rejected message', async () => {
    const room = await makeRoom(['Alice', 'Bob', 'Carl']);
    const [a, , c] = room.peers;
    const q = (await sendMsg(a!.token, { type: 'question', text: 'q?', to: c!.id })).json;
    await withSse(await stream(a!.token, {}, `?after_seq=${q.seq}`), async (events) => {
      await del('/v1/me/pairing', { headers: auth(c!.token) });
      // The stream reports the leaver ('left') before handing out the message.
      let ev;
      do ev = await events.next();
      while (ev.event !== 'message');
      const data = JSON.parse(ev.data!);
      expect(data.type).toBe('rejected');
      expect(data.in_reply_to).toBe(q.question_id);
      expect(data.ref_msg_id).toBe(q.msg_id);
      expect(data.text).toContain('Carl left the room');
    });
    const qs = (await get('/v1/questions', { headers: auth(a!.token) })).json;
    expect(qs[0].status).toBe('withdrawn');
  });

  it('a room question is not released when one member leaves', async () => {
    const room = await makeRoom(['Alice', 'Bob', 'Carl']);
    const [a, , c] = room.peers;
    await sendMsg(a!.token, { type: 'question', text: 'anyone?' });
    await del('/v1/me/pairing', { headers: auth(c!.token) });
    expect((await get('/v1/questions', { headers: auth(a!.token) })).json[0].status).toBe('open');
  });
});

describe('room (spectator) stream', () => {
  it('emits roster then message metadata', async () => {
    const room = await makeRoom();
    const [d, m] = room.peers;
    await withSse(await spectate(room, d!.view), async (events) => {
      const first = await events.next();
      expect(first.event).toBe('roster');
      const roster = JSON.parse(first.data!);
      expect(new Set(roster.peers.map((p: any) => p.name))).toEqual(new Set(['Dhruv', 'Manish']));
      expect(roster.online).toEqual([]);
      expect(roster.listening).toEqual({});
      const sent = (await sendMsg(d!.token, { text: 'hi', to: m!.id })).json;
      const ev = await events.next();
      expect(ev.event).toBe('message');
      const data = JSON.parse(ev.data!);
      expect(data).toEqual({ msg_id: sent.msg_id, from_peer: d!.id, to_peer: m!.id, type: 'update', seq: sent.seq });
      expect(data).not.toHaveProperty('text');
    });
  });

  it('emits a roster when someone joins', async () => {
    const room = await makeRoom();
    await withSse(await spectate(room, room.peers[0]!.view), async (events) => {
      await events.next();
      await post('/v1/pairings/join', { json: { code: room.code, name: 'Priya', role: '' } });
      const ev = await events.next();
      expect(ev.event).toBe('roster');
      expect(JSON.parse(ev.data!).peers).toHaveLength(3);
    });
  });

  it('emits a roster when a member changes mode', async () => {
    const room = await makeRoom();
    await withSse(await spectate(room, room.peers[0]!.view), async (events) => {
      await events.next();
      await (await import('./helpers.js')).put('/v1/me/mode', { headers: auth(room.peers[1]!.token), json: { mode: 'auto' } });
      const ev = await events.next();
      expect(ev.event).toBe('roster');
      expect(JSON.parse(ev.data!).peers.map((p: any) => p.mode)).toEqual(['manual', 'auto']);
    });
  });

  it('requires a view token of that room', async () => {
    const room = await makeRoom();
    const other = await makeRoom();
    const base = `/v1/rooms/${room.pairing_id}/stream`;
    expect((await get(base)).status).toBe(403);
    expect((await get(`${base}?as=garbage`)).status).toBe(403);
    const cross = await get(`${base}?as=${other.peers[0]!.view}`);
    expect(cross.status).toBe(403);
    expect(cross.json).toEqual({ error: 'bad_view_token' });
    expect((await get('/v1/rooms/nope/stream')).status).toBe(403);
    expect((await get(`/v1/rooms/${newUlid()}/stream?as=${room.peers[0]!.view}`)).status).toBe(403);
  });

  it('accepts the view token as a header', async () => {
    const room = await makeRoom();
    const s = await openSse(`/v1/rooms/${room.pairing_id}/stream`, { 'x-view-token': room.peers[1]!.view });
    expect(s.status).toBe(200);
    await s.close();
  });

  it('has a CORS header', async () => {
    const room = await makeRoom();
    const s = await spectate(room, room.peers[0]!.view);
    expect(s.response.headers.get('access-control-allow-origin')).toBe('*');
    await s.close();
  });

  it('a duplicate send does not re-notify the room', async () => {
    const room = await makeRoom();
    const [d] = room.peers;
    const dup = body();
    await withSse(await spectate(room, d!.view), async (events) => {
      expect((await events.next()).event).toBe('roster');
      const first = await post('/v1/messages', { headers: auth(d!.token), json: dup });
      const again = await post('/v1/messages', { headers: auth(d!.token), json: dup });
      expect(again.status).toBe(201);
      expect(again.json.msg_id).toBe(first.json.msg_id);
      const second = (await sendMsg(d!.token)).json;
      expect(JSON.parse((await events.next()).data!).seq).toBe(first.json.seq);
      expect(JSON.parse((await events.next()).data!).seq).toBe(second.seq);
    });
  });

  it('a spectator of a room closed before it connected gets closed at once', async () => {
    const room = await makeRoom();
    await del('/v1/me/pairing', { headers: auth(room.peers[0]!.token) });
    // The leaver's view token is gone with its row; the partner's still resolves.
    await withSse(await spectate(room, room.peers[1]!.view), async (events) => {
      expect((await events.next()).event).toBe('closed');
      expect(await events.ended()).toBe(true);
    });
  });

  it('unpair closes room spectators (roster, then closed)', async () => {
    const room = await makeRoom();
    const [d] = room.peers;
    await withSse(await spectate(room, d!.view), async (spec) => {
      await spec.next();
      await withSse(await stream(d!.token), async (own) => {
        await del('/v1/me/pairing', { headers: auth(d!.token) });
        expect((await own.next()).event).toBe('unpaired');
      });
      expect((await spec.next()).event).toBe('roster');
      expect((await spec.next()).event).toBe('closed');
      expect(await spec.ended()).toBe(true);
    });
  });

  it('admin delete closes spectators and wakes members', async () => {
    const room = await makeRoom();
    const [d, m] = room.peers;
    await withSse(await spectate(room, d!.view), async (spec) => {
      await spec.next();
      await withSse(await stream(m!.token), async (member) => {
        expect((await del(`/v1/admin/pairings/${room.pairing_id}`, { headers: adminAuth() })).status).toBe(204);
        expect((await member.next()).event).toBe('unpaired');
      });
      expect((await spec.next()).event).toBe('closed');
    });
  });

  it('admin remove peer wakes the removed peer', async () => {
    const room = await makeRoom();
    const [, m] = room.peers;
    await withSse(await stream(m!.token), async (member) => {
      await del(`/v1/admin/peers/${m!.id}`, { headers: adminAuth() });
      expect((await member.next()).event).toBe('unpaired');
    });
  });

  it('admin remove releases a direct question and wakes the asker', async () => {
    const room = await makeRoom(['Alice', 'Bob', 'Carl']);
    const [a, , c] = room.peers;
    const q = (await sendMsg(a!.token, { type: 'question', text: 'q?', client_msg_id: 'q1', to: c!.id })).json;
    await withSse(await stream(a!.token, {}, `?after_seq=${q.seq}`), async (events) => {
      expect((await del(`/v1/admin/peers/${c!.id}`, { headers: adminAuth() })).status).toBe(204);
      let ev;
      do ev = await events.next();
      while (ev.event !== 'message');
      const data = JSON.parse(ev.data!);
      expect(data.type).toBe('rejected');
      expect(data.in_reply_to).toBe(q.question_id);
    });
  });
});

describe('presence', () => {
  it('listening is channel for a stream, hook for a long poll, and rides on roster events', async () => {
    const room = await makeRoom(['Alice', 'Bob', 'Cara']);
    const [a, b, c] = room.peers;
    await withSse(await spectate(room, a!.view), async (spec) => {
      await spec.next();
      const ch = await stream(a!.token);
      await get('/v1/messages/wait?timeout=0', { headers: auth(b!.token) });
      // The room reports presence changes on its ~20 s tick; run it now.
      await inRoom(room.pairing_id, (r) => r.refreshPresence());
      const ev = await spec.next();
      expect(ev.event).toBe('roster');
      const data = JSON.parse(ev.data!);
      expect(data.listening).toEqual({ [a!.id]: 'channel', [b!.id]: 'hook' });
      expect(new Set(data.online)).toEqual(new Set([a!.id, b!.id]));
      expect(data.listening[c!.id]).toBeUndefined();
      await ch.close();
    });
  });

  it('the alarm runs the presence tick and re-arms itself', async () => {
    const { runDurableObjectAlarm } = await import('cloudflare:test');
    const { env } = await import('cloudflare:workers');
    const room = await makeRoom();
    const [a] = room.peers;
    const stub = env.ROOM.get(env.ROOM.idFromName(room.pairing_id));
    await withSse(await spectate(room, a!.view), async (spec) => {
      await spec.next();
      const ch = await stream(a!.token);
      await vi.waitFor(async () => expect((await get('/v1/me', { headers: auth(room.peers[1]!.token) })).json.partner_online).toBe(true));
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect((await spec.next()).event).toBe('roster');
      await ch.close();
      await vi.waitFor(async () => expect((await get('/v1/me', { headers: auth(room.peers[1]!.token) })).json.partner_online).toBe(false));
      await inRoom(room.pairing_id, (r) => r.refreshPresence());
      const ev = await spec.next();
      expect(JSON.parse(ev.data!).listening).toEqual({});
    });
  });
});

describe('stream plumbing units', () => {
  it('listening_via channel / hook / none', () => {
    let t = 1000;
    const bus = new Bus(() => t);
    expect(bus.listeningVia('nobody')).toBeNull();
    bus.openWait('h1');
    expect(bus.listeningVia('h1')).toBe('hook');
    bus.closeWait('h1');
    expect(bus.listeningVia('h1')).toBe('hook'); // grace period between two polls
    t += 91;
    expect(bus.listeningVia('h1')).toBeNull();
    bus.openStream('c1');
    expect(bus.listeningVia('c1')).toBe('channel');
    bus.closeStream('c1');
    expect(bus.listeningVia('c1')).toBeNull();
  });

  it('online_peer_ids lists only those online', () => {
    const bus = new Bus(() => 1000);
    bus.openStream('a');
    bus.openWait('b');
    bus.closeWait('c');
    expect(bus.onlinePeerIds()).toEqual(new Set(['a', 'b', 'c']));
    bus.closeStream('a');
    expect(bus.onlinePeerIds()).toEqual(new Set(['b', 'c']));
  });

  it('a room queue overflow drops the subscriber', () => {
    const bus = new Bus();
    const q = bus.subscribeRoom();
    for (let i = 0; i < ROOM_QUEUE_MAX; i++) bus.publishRoom({ event: 'message', data: String(i) });
    expect(q.dropped).toBe(false);
    expect(bus.spectatorCount).toBe(1);
    bus.publishRoom({ event: 'message', data: 'overflow' });
    expect(q.dropped).toBe(true);
    expect(bus.spectatorCount).toBe(0);
  });

  it('a waiting queue consumer gets pushed events and ends cleanly', async () => {
    const q = new RoomQueue();
    const p = q.next();
    expect(q.push({ event: 'a', data: '1' })).toBe(true);
    expect(await p).toEqual({ event: 'a', data: '1' });
    const p2 = q.next();
    q.end();
    expect(await p2).toBeNull();
  });

  it('wake signals are replaced after firing', async () => {
    const bus = new Bus();
    const first = bus.eventFor('p');
    expect(bus.eventFor('p')).toBe(first);
    bus.wake('p');
    await first;
    expect(bus.eventFor('p')).not.toBe(first);
  });

  it('SSE frames use CRLF, always carry a data line, and pings are comments', () => {
    const dec = new TextDecoder();
    expect(dec.decode(sseFrame({ event: 'message', id: '3', data: '{"a":1}' }))).toBe('event: message\r\nid: 3\r\ndata: {"a":1}\r\n\r\n');
    expect(dec.decode(sseFrame({ event: 'unpaired', data: '' }))).toBe('event: unpaired\r\ndata: \r\n\r\n');
    expect(dec.decode(SSE_PING)).toBe(': hb\r\n\r\n');
  });
});

describe('stream lifetime cap', () => {
  it('ends a peer stream after sseMaxMs and releases presence', async () => {
    const { pairing_id, peers } = await makeRoom();
    const [d, m] = peers;
    await inRoom(pairing_id, (room) => {
      room.sseMaxMs = 150;
    });
    const sse = await stream(m!.token, {});
    expect(await sse.ended(2000)).toBe(true);
    await sleep(50);
    const me = await get('/v1/me', { headers: auth(d!.token) });
    expect(me.json.partner_online).toBe(false);
  });
});

void ADMIN;
void sleep;
