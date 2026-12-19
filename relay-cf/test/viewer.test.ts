// Port of backend/tests/test_viewer.py against the Worker's /api routes
// (frontend/view.py's JSON API) plus the dashboard's presence behaviour.
import { describe, expect, it, vi } from 'vitest';
import { auth, callNoAdmin, del, get, inDirectory, inRoom, makeRoom, openSse, post, sendMsg } from './helpers.js';

const vt = (token: string) => ({ 'x-view-token': token });

describe('/api/config', () => {
  it('defaults the relay url to the Worker origin', async () => {
    const r = await get('/api/config');
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ relay_url: 'http://relay.test' });
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('referrer-policy')).toBe('no-referrer');
  });
});

describe('/api/room/:id/whoami', () => {
  it('resolves the page owner and 403s otherwise', async () => {
    const room = await makeRoom();
    const other = await makeRoom();
    const [d] = room.peers;
    const ok = await get(`/api/room/${room.pairing_id}/whoami`, { headers: vt(d!.view) });
    expect(ok.status).toBe(200);
    // The page owner also gets the room's pair code, to invite others.
    expect(ok.json).toEqual({ peer_id: d!.id, name: 'Dhruv', mode: 'manual', code: room.code, send_to: null });
    // legacy ?as= query works too
    expect((await get(`/api/room/${room.pairing_id}/whoami?as=${d!.view}`)).status).toBe(200);
    const bad = await get(`/api/room/${room.pairing_id}/whoami`, { headers: vt(other.peers[0]!.view) });
    expect(bad.status).toBe(403);
    expect(bad.json).toEqual({ error: 'bad_view_token' });
    expect((await get(`/api/room/${room.pairing_id}/whoami`)).json).toEqual({ error: 'bad_view_token' });
    expect((await get(`/api/room/${room.pairing_id}/whoami`, { headers: vt('garbage') })).status).toBe(403);
    expect((await get(`/api/room/${'A'.repeat(26)}/whoami`, { headers: vt(d!.view) })).status).toBe(403);
  });

  it('a malformed room id is 400 bad_id', async () => {
    const r = await get(`/api/room/${'x'.repeat(65)}/whoami`, { headers: vt('t') });
    expect(r.status).toBe(400);
    expect(r.json).toEqual({ error: 'bad_id' });
    expect((await get('/api/room/a%20b/state', { headers: vt('t') })).status).toBe(400);
  });
});

describe('/api/room/:id/state', () => {
  it('is scoped to one room and needs its token', async () => {
    const a = await makeRoom(['Dhruv', 'Manish']);
    const b = await makeRoom(['Other', 'Quinn']);
    await sendMsg(a.peers[0]!.token, { text: `in ${a.pairing_id}`, client_msg_id: a.peers[0]!.id });
    await sendMsg(b.peers[0]!.token, { text: `in ${b.pairing_id}`, client_msg_id: b.peers[0]!.id });
    const r = await get(`/api/room/${a.pairing_id}/state`, { headers: vt(a.peers[0]!.view) });
    expect(r.status).toBe(200);
    expect(new Set(r.json.messages.map((m: any) => m.pairing_id))).toEqual(new Set([a.pairing_id]));
    expect(new Set(r.json.peers.map((p: any) => p.pairing_id))).toEqual(new Set([a.pairing_id]));
    expect(r.json.peers.every((p: any) => !('view_token_hash' in p) && !('token_hash' in p) && !('wait_end' in p))).toBe(true);
    expect(Object.keys(r.json.peers[0]).sort()).toEqual(
      ['delivery', 'id', 'last_seen', 'listening', 'mode', 'name', 'online', 'pairing_id', 'prefix', 'role'],
    );
    expect(Object.keys(r.json.messages[0]).sort()).toEqual([
      'created_at', 'feature_id', 'from_name', 'from_peer', 'in_reply_to', 'msg_id', 'pairing_id', 'question_id', 'seq',
      'status', 'text', 'to_name', 'to_peer', 'type',
    ]);
    expect((await get(`/api/room/${a.pairing_id}/state`, { headers: vt(b.peers[0]!.view) })).status).toBe(403);
    expect((await get(`/api/room/${a.pairing_id}/state`)).status).toBe(403);
  });

  it('lists the newest 200 messages first with names', async () => {
    const room = await makeRoom();
    const [d, m] = room.peers;
    await sendMsg(d!.token, { text: 'one' });
    await sendMsg(m!.token, { text: 'two', to: d!.id });
    const r = await get(`/api/room/${room.pairing_id}/state`, { headers: vt(d!.view) });
    expect(r.json.messages.map((x: any) => x.text)).toEqual(['two', 'one']);
    expect(r.json.messages[0]).toMatchObject({ from_name: 'Manish', to_name: 'Dhruv' });
    expect(r.json.messages[1]).toMatchObject({ from_name: 'Dhruv', to_name: '*' });
  });

  it('caps at 200 messages', async () => {
    const room = await makeRoom();
    await inRoom(room.pairing_id, (r) => {
      for (let i = 0; i < 205; i++) {
        r.store.send(room.peers[i % 2]!.id, {
          type: 'update', feature_id: 'f', text: `m${i}`, in_reply_to: null, wait: null, supersedes: null, to: null, client_msg_id: `c${i}`,
        });
      }
    });
    const r = await get(`/api/room/${room.pairing_id}/state`, { headers: vt(room.peers[0]!.view) });
    expect(r.json.messages).toHaveLength(200);
    expect(r.json.messages[0].text).toBe('m204');
  });

  it('reports who is listening, live', async () => {
    const room = await makeRoom();
    const [d, m] = room.peers;
    const s = await openSse('/v1/stream', auth(m!.token));
    try {
      await vi.waitFor(async () => {
        const r = await get(`/api/room/${room.pairing_id}/state`, { headers: vt(d!.view) });
        const mp = r.json.peers.find((p: any) => p.id === m!.id);
        expect(mp).toMatchObject({ online: true, listening: 'channel' });
        expect(r.json.peers.find((p: any) => p.id === d!.id)).toMatchObject({ online: false, listening: null, last_seen: null });
      });
    } finally {
      await s.close();
    }
  });
});

describe('/api/room/:id/send', () => {
  it('403 for a bad token, and nothing is sent', async () => {
    const a = await makeRoom();
    const b = await makeRoom();
    const r = await post(`/api/room/${a.pairing_id}/send`, { json: { as: 'nope', to: '*', text: 'hi' } });
    expect(r.status).toBe(403);
    expect(r.json).toEqual({ error: 'bad_view_token' });
    expect((await post(`/api/room/${a.pairing_id}/send`, { json: { as: b.peers[0]!.view, text: 'hi' } })).status).toBe(403);
    expect((await get('/v1/messages', { headers: auth(a.peers[1]!.token) })).json).toEqual([]);
  });

  it('503 without an admin token', async () => {
    const a = await makeRoom();
    const r = await callNoAdmin('POST', `/api/room/${a.pairing_id}/send`, { json: { as: a.peers[0]!.view, text: 'hi' } });
    expect(r.status).toBe(503);
    expect(r.json).toEqual({ error: 'admin_disabled' });
    // A bad token still wins over admin_disabled.
    expect((await callNoAdmin('POST', `/api/room/${a.pairing_id}/send`, { json: { as: 'x', text: 'hi' } })).status).toBe(403);
  });

  it('sends as the page owner (feature "room"), to one member or to everyone', async () => {
    const room = await makeRoom(['Dhruv', 'Manish', 'Priya']);
    const [d, m, p] = room.peers;
    const one = await post(`/api/room/${room.pairing_id}/send`, { json: { as: d!.view, to: m!.id, text: 'ping', type: 'handoff' } });
    expect(one.status).toBe(201);
    expect(one.json).toMatchObject({ from_peer: d!.id, to_peer: m!.id, type: 'handoff', feature_id: 'room', text: 'ping' });
    expect(one.json.client_msg_id).toBeUndefined();
    expect((await get('/v1/messages', { headers: auth(p!.token) })).json).toEqual([]);
    const all = await post(`/api/room/${room.pairing_id}/send`, { headers: vt(d!.view), json: { to: '*', text: 'hello' } });
    expect(all.status).toBe(201);
    expect(all.json).toMatchObject({ type: 'update', to_peer: '*' }); // type defaults to update, "*" means broadcast
    expect((await get('/v1/messages', { headers: auth(p!.token) })).json.map((x: any) => x.text)).toEqual(['hello']);
    const viaQuery = await post(`/api/room/${room.pairing_id}/send?as=${d!.view}`, { json: { text: 'q' } });
    expect(viaQuery.status).toBe(201);
  });

  it('rejects an unsupported type', async () => {
    const room = await makeRoom();
    const r = await post(`/api/room/${room.pairing_id}/send`, { json: { as: room.peers[0]!.view, text: 'x', type: 'done' } });
    expect(r.status).toBe(400);
    expect(r.json).toEqual({ error: 'bad_type' });
  });

  it('relays the relay\'s own refusals (secrets, schema, closed room)', async () => {
    const room = await makeRoom();
    const [d] = room.peers;
    const secret = await post(`/api/room/${room.pairing_id}/send`, { json: { as: d!.view, text: 'AKIAABCDEFGHIJKLMNOP' } });
    expect(secret.status).toBe(422);
    expect(secret.json).toEqual({ error: 'secret_detected', patterns: ['aws_key'] });
    const empty = await post(`/api/room/${room.pairing_id}/send`, { json: { as: d!.view, text: '' } });
    expect(empty.status).toBe(400);
    expect(empty.json).toEqual({ error: 'schema_invalid' });
    const noText = await post(`/api/room/${room.pairing_id}/send`, { json: { as: d!.view } });
    expect(noText.status).toBe(400);
    await del('/v1/me/pairing', { headers: auth(room.peers[1]!.token) });
    const closed = await post(`/api/room/${room.pairing_id}/send`, { json: { as: d!.view, text: 'x' } });
    expect(closed.status).toBe(409);
    expect(closed.json).toEqual({ error: 'not_paired' });
  });

  it('rejects a malformed room id, a non-object body and an oversize body', async () => {
    const room = await makeRoom();
    expect((await post(`/api/room/${'x'.repeat(65)}/send`, { json: { as: room.peers[0]!.view } })).status).toBe(400);
    const notObj = await post(`/api/room/${room.pairing_id}/send`, { headers: vt(room.peers[0]!.view), body: '[1]' });
    expect(notObj.status).toBe(400);
    expect(notObj.json).toEqual({ error: 'schema_invalid' });
    const big = await post(`/api/room/${room.pairing_id}/send`, {
      headers: vt(room.peers[0]!.view), body: JSON.stringify({ text: 'a'.repeat(70000) }),
    });
    expect(big.status).toBe(400);
  });
});

describe('/api/room/:id/mode', () => {
  it('403 for a bad token and 400 for a bad mode', async () => {
    const a = await makeRoom();
    const b = await makeRoom();
    const bad = await post(`/api/room/${a.pairing_id}/mode`, { json: { as: b.peers[0]!.view, mode: 'auto' } });
    expect(bad.status).toBe(403);
    expect(bad.json).toEqual({ error: 'bad_view_token' });
    const mode = await post(`/api/room/${a.pairing_id}/mode`, { json: { as: a.peers[0]!.view, mode: 'x' } });
    expect(mode.status).toBe(400);
    expect(mode.json).toEqual({ error: 'bad_mode' });
    expect((await callNoAdmin('POST', `/api/room/${a.pairing_id}/mode`, { json: { as: a.peers[0]!.view, mode: 'auto' } })).status).toBe(503);
  });

  it('switches the page owner (and the connector reads it back)', async () => {
    const room = await makeRoom();
    const r = await post(`/api/room/${room.pairing_id}/mode`, { headers: vt(room.peers[0]!.view), json: { mode: 'auto' } });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ mode: 'auto' });
    expect((await get('/v1/me', { headers: auth(room.peers[0]!.token) })).json.peer.mode).toBe('auto');
    expect((await get(`/api/room/${room.pairing_id}/whoami`, { headers: vt(room.peers[0]!.view) })).json.mode).toBe('auto');
    expect((await get('/v1/me', { headers: auth(room.peers[1]!.token) })).json.peer.mode).toBe('manual');
  });
});

describe('/api/admin (the viewer\'s delete-room / exclude-member buttons)', () => {
  it('delete a room: 204, then relay_rejected 404', async () => {
    const room = await makeRoom();
    const r = await del(`/api/admin/pairings/${room.pairing_id}`);
    expect(r.status).toBe(204);
    expect((await get('/v1/me', { headers: auth(room.peers[0]!.token) })).status).toBe(401);
    const again = await del(`/api/admin/pairings/${room.pairing_id}`);
    expect(again.status).toBe(404);
    expect(again.json).toEqual({ error: 'relay_rejected', status: 404 });
  });

  it('exclude a member', async () => {
    const room = await makeRoom(['Dhruv', 'Manish', 'Priya']);
    expect((await del(`/api/admin/peers/${room.peers[1]!.id}`)).status).toBe(204);
    expect((await get('/v1/me', { headers: auth(room.peers[1]!.token) })).status).toBe(401);
    expect((await get('/v1/me', { headers: auth(room.peers[0]!.token) })).status).toBe(200);
    expect((await del('/api/admin/peers/does-not-exist')).json).toEqual({ error: 'relay_rejected', status: 404 });
  });

  it('503 without an admin token, 400 for a malformed id', async () => {
    const room = await makeRoom();
    const r = await callNoAdmin('DELETE', `/api/admin/pairings/${room.pairing_id}`);
    expect(r.status).toBe(503);
    expect(r.json).toEqual({ error: 'admin_disabled' });
    expect((await del(`/api/admin/pairings/${'x'.repeat(65)}`)).json).toEqual({ error: 'bad_id' });
  });
});

describe('/api/state (the open dashboard)', () => {
  const inState = async (id: string) => {
    const r = await get('/api/state');
    return { room: r.json.pairings.find((p: any) => p.id === id), peers: r.json.peers.filter((p: any) => p.pairing_id === id), body: r.json };
  };

  it('has rooms and members only: no message text, no questions, no tokens', async () => {
    const room = await makeRoom();
    await sendMsg(room.peers[0]!.token, { type: 'question', text: 'SECRET BODY' });
    await vi.waitFor(async () => expect((await inState(room.pairing_id)).room?.message_count).toBe(1));
    const { body, room: r, peers } = await inState(room.pairing_id);
    expect(Object.keys(body).sort()).toEqual(['pairings', 'peers']);
    expect(JSON.stringify(body)).not.toContain('SECRET BODY');
    expect(Object.keys(r).sort()).toEqual(['created_at', 'id', 'last_activity', 'message_count', 'status']);
    expect(r.status).toBe('active');
    expect(r.last_activity).toBeTruthy();
    expect(peers.map((p: any) => p.name)).toEqual(['Dhruv', 'Manish']);
    expect(Object.keys(peers[0]).sort()).toEqual(
      ['delivery', 'id', 'last_seen', 'listening', 'mode', 'name', 'online', 'pairing_id', 'prefix', 'role'],
    );
    expect(peers.every((p: any) => !('token_hash' in p) && !('view_token_hash' in p))).toBe(true);
  });

  it('a new room is pending, then active once joined; closed after unpair', async () => {
    const created = (await post('/v1/pairings', { json: { name: 'Solo', role: 'x' } })).json;
    expect((await inState(created.pairing_id)).room.status).toBe('pending');
    const joined = (await post('/v1/pairings/join', { json: { code: created.code, name: 'Two', role: 'y' } })).json;
    await vi.waitFor(async () => expect((await inState(created.pairing_id)).room.status).toBe('active'));
    expect((await inState(created.pairing_id)).peers).toHaveLength(2);
    await del('/v1/me/pairing', { headers: auth(joined.peer_token) });
    await vi.waitFor(async () => expect((await inState(created.pairing_id)).room.status).toBe('closed'));
  });

  it('lists the newest rooms first and drops deleted ones', async () => {
    const a = await makeRoom();
    await new Promise((r) => setTimeout(r, 15));
    const b = await makeRoom();
    const ids = (await get('/api/state')).json.pairings.map((p: any) => p.id);
    expect(ids.indexOf(b.pairing_id)).toBeLessThan(ids.indexOf(a.pairing_id));
    await del(`/v1/admin/pairings/${a.pairing_id}`, { headers: { 'x-admin-token': 'test-admin-token' } });
    const after = await get('/api/state');
    expect(after.json.pairings.some((p: any) => p.id === a.pairing_id)).toBe(false);
    expect(after.json.peers.some((p: any) => p.pairing_id === a.pairing_id)).toBe(false);
  });

  it('online needs a recent listen stamp', async () => {
    const room = await makeRoom();
    const [d, m] = room.peers;
    // Never listened: not online just for having joined.
    expect((await inState(room.pairing_id)).peers.some((p: any) => p.online)).toBe(false);
    const s = await openSse('/v1/stream', auth(d!.token));
    try {
      await vi.waitFor(async () => expect((await get('/v1/me', { headers: auth(m!.token) })).json.partner_online).toBe(true));
      await inRoom(room.pairing_id, (r) => r.refreshPresence());
      await vi.waitFor(async () => {
        const { peers } = await inState(room.pairing_id);
        expect(peers.filter((p: any) => p.online).map((p: any) => p.id)).toEqual([d!.id]);
        expect(peers.find((p: any) => p.id === d!.id)).toMatchObject({ listening: 'channel', delivery: 'channel' });
      });
      // The room stops reporting (e.g. it crashed): after the 150 s window they read offline.
      await inDirectory((dir) => {
        const real = dir.now;
        dir.now = () => real() + 151;
      });
      const stale = await inState(room.pairing_id);
      expect(stale.peers.some((p: any) => p.online)).toBe(false);
      expect(stale.peers.every((p: any) => p.listening === null)).toBe(true);
    } finally {
      await inDirectory((dir) => {
        dir.now = () => Date.now() / 1000;
      });
      await s.close();
    }
  });

  it('a stale snapshot never overwrites a newer one', async () => {
    const room = await makeRoom();
    await sendMsg(room.peers[0]!.token);
    await vi.waitFor(async () => expect((await inState(room.pairing_id)).room.message_count).toBe(1));
    const snap = await inRoom(room.pairing_id, (r) => r.snapshot()!);
    await inDirectory((d) => d.sync({ ...snap, message_count: 99, ver: snap.ver - 1000 }));
    expect((await inState(room.pairing_id)).room.message_count).toBe(1);
  });
});

describe('not the API', () => {
  it('unknown /api paths are 404 JSON', async () => {
    const r = await get('/api/nope');
    expect(r.status).toBe(404);
    expect(r.headers.get('content-type')).toContain('application/json');
  });
});

describe('/api/room/:id/sendto (recipient lock)', () => {
  const lock = (room: Awaited<ReturnType<typeof makeRoom>>, to: string | null) =>
    post(`/api/room/${room.pairing_id}/sendto`, { headers: vt(room.peers[0]!.view), json: { to } });

  it("limits the member's agent to the chosen recipient", async () => {
    const room = await makeRoom(['A', 'B', 'C']);
    const [a, b, c] = room.peers;
    expect((await lock(room, b!.id)).json).toEqual({ send_to: b!.id });
    expect((await get(`/api/room/${room.pairing_id}/whoami`, { headers: vt(a!.view) })).json.send_to).toBe(b!.id);
    // no recipient asked for -> goes to the locked member only
    const ok = await sendMsg(a!.token);
    expect(ok.status).toBe(201);
    expect(ok.json.to_peer).toBe(b!.id);
    // everyone or someone else is refused
    const all = await sendMsg(a!.token, { to: '*' });
    expect(all.status).toBe(403);
    expect(all.json.error).toBe('send_locked');
    expect((await sendMsg(a!.token, { to: c!.id })).status).toBe(403);
    expect((await sendMsg(a!.token, { to: b!.id })).status).toBe(201);
    // other members are not limited
    expect((await sendMsg(c!.token)).status).toBe(201);
  });

  it('everyone clears the lock; the page itself is not limited', async () => {
    const room = await makeRoom(['A', 'B', 'C']);
    const [a, b] = room.peers;
    await lock(room, b!.id);
    const page = await post(`/api/room/${room.pairing_id}/send`, { json: { as: a!.view, to: '*', text: 'hi' } });
    expect(page.status).toBe(201);
    expect((await lock(room, null)).json).toEqual({ send_to: null });
    expect((await sendMsg(a!.token)).json.to_peer).toBe('*');
  });

  it('rejects unknown recipients and bad tokens', async () => {
    const room = await makeRoom();
    expect((await lock(room, 'nobody')).status).toBe(400);
    expect((await lock(room, room.peers[0]!.id)).status).toBe(400);
    expect((await post(`/api/room/${room.pairing_id}/sendto`, { json: { as: 'x', to: '*' } })).status).toBe(403);
  });
});
