// Port of backend/tests/test_admin.py and the admin parts of test_rooms.py.
import { describe, expect, it } from 'vitest';
import { newUlid } from '../src/ids.js';
import { adminAuth, auth, body, callNoAdmin, del, get, makeRoom, post, put, sendMsg } from './helpers.js';

describe('admin routes', () => {
  it('are disabled by default (503), even with a header', async () => {
    const room = await makeRoom();
    const r = await callNoAdmin('DELETE', `/v1/admin/pairings/${room.pairing_id}`, { headers: adminAuth() });
    expect(r.status).toBe(503);
    expect(r.json).toEqual({ error: 'admin_disabled' });
    // ...and the room is untouched.
    expect((await get('/v1/me', { headers: auth(room.peers[0]!.token) })).status).toBe(200);
    expect((await callNoAdmin('DELETE', `/v1/admin/peers/${room.peers[0]!.id}`, { headers: adminAuth('') })).status).toBe(503);
  });

  it('reject a wrong or missing token (401)', async () => {
    const room = await makeRoom();
    expect((await del(`/v1/admin/pairings/${room.pairing_id}`, { headers: adminAuth('wrong') })).status).toBe(401);
    expect((await del(`/v1/admin/pairings/${room.pairing_id}`)).status).toBe(401);
    // A token that merely shares a prefix with the real one.
    expect((await del(`/v1/admin/pairings/${room.pairing_id}`, { headers: adminAuth('test-admin-toke') })).status).toBe(401);
    expect((await get('/v1/me', { headers: auth(room.peers[0]!.token) })).status).toBe(200);
  });

  it('delete pairing removes everything', async () => {
    const room = await makeRoom();
    const r = await del(`/v1/admin/pairings/${room.pairing_id}`, { headers: adminAuth() });
    expect(r.status).toBe(204);
    expect(r.text).toBe('');
    // The deleted peer's token no longer authenticates anything.
    expect((await get('/v1/me', { headers: auth(room.peers[0]!.token) })).status).toBe(401);
    // ...nor does its pair code join.
    expect((await post('/v1/pairings/join', { json: { code: room.code, name: 'X', role: 'o' } })).status).toBe(404);
  });

  it('delete pairing 404s for an unknown id', async () => {
    for (const id of ['does-not-exist', newUlid()]) {
      const r = await del(`/v1/admin/pairings/${id}`, { headers: adminAuth() });
      expect(r.status).toBe(404);
      expect(r.json).toEqual({ error: 'pairing_not_found' });
    }
  });

  it('deleting twice: the second is 404', async () => {
    const room = await makeRoom();
    expect((await del(`/v1/admin/pairings/${room.pairing_id}`, { headers: adminAuth() })).status).toBe(204);
    expect((await del(`/v1/admin/pairings/${room.pairing_id}`, { headers: adminAuth() })).status).toBe(404);
  });

  it('remove a peer from a pair closes it like unpair', async () => {
    const room = await makeRoom();
    const [d, m] = room.peers;
    expect((await del(`/v1/admin/peers/${m!.id}`, { headers: adminAuth() })).status).toBe(204);
    // One member left: the room closes, exactly as when a member unpairs.
    expect((await get('/v1/me', { headers: auth(d!.token) })).status).toBe(401);
    expect((await get('/v1/me', { headers: auth(m!.token) })).status).toBe(401);
  });

  it('remove a peer from a trio keeps the room active', async () => {
    const room = await makeRoom(['Dhruv', 'Manish', 'Priya']);
    const [d, m] = room.peers;
    expect((await del(`/v1/admin/peers/${m!.id}`, { headers: adminAuth() })).status).toBe(204);
    expect((await get('/v1/me', { headers: auth(d!.token) })).status).toBe(200);
    expect((await get('/v1/me', { headers: auth(m!.token) })).status).toBe(401);
    expect((await sendMsg(d!.token)).status).toBe(201);
  });

  it('remove the last peer deletes the whole pairing', async () => {
    const room = await makeRoom();
    const [d, m] = room.peers;
    await del(`/v1/admin/peers/${m!.id}`, { headers: adminAuth() });
    const r = await del(`/v1/admin/peers/${d!.id}`, { headers: adminAuth() });
    expect(r.status).toBe(204);
    expect((await get('/v1/me', { headers: auth(d!.token) })).status).toBe(401);
    expect((await del(`/v1/admin/pairings/${room.pairing_id}`, { headers: adminAuth() })).status).toBe(404);
  });

  it('remove peer 404s for an unknown id', async () => {
    for (const id of ['does-not-exist', `${newUlid()}-${newUlid()}`]) {
      const r = await del(`/v1/admin/peers/${id}`, { headers: adminAuth() });
      expect(r.status).toBe(404);
      expect(r.json).toEqual({ error: 'peer_not_found' });
    }
  });

  it('the admin token is not accepted as a bearer token', async () => {
    expect((await get('/v1/me', { headers: auth('test-admin-token') })).status).toBe(401);
  });
});

function sendAs(room: { pairing_id: string; peers: { id: string }[] }, idx: number, headers: Record<string, string>, over: Record<string, unknown> = {}) {
  return post(`/v1/rooms/${room.pairing_id}/peers/${room.peers[idx]!.id}/send`, {
    headers, json: { type: 'update', feature_id: 'f', text: 'from ui', client_msg_id: newUlid(), ...over },
  });
}

describe('send as a member (room page compose box)', () => {
  it('requires the admin token', async () => {
    const room = await makeRoom();
    expect((await sendAs(room, 0, {})).status).toBe(401);
    expect((await sendAs(room, 0, adminAuth('wrong'))).status).toBe(401);
  });

  it('is disabled without an admin token (503)', async () => {
    const room = await makeRoom();
    const r = await callNoAdmin('POST', `/v1/rooms/${room.pairing_id}/peers/${room.peers[0]!.id}/send`, {
      headers: adminAuth(), json: body(),
    });
    expect(r.status).toBe(503);
  });

  it('delivers as that peer', async () => {
    const room = await makeRoom(['Dhruv', 'Manish', 'Priya']);
    const r = await sendAs(room, 0, adminAuth(), { to: room.peers[1]!.id });
    expect(r.status).toBe(201);
    expect(r.json.from_peer).toBe(room.peers[0]!.id);
    const got = (await get('/v1/messages', { headers: auth(room.peers[1]!.token) })).json;
    expect(got.map((m: any) => m.text)).toEqual(['from ui']);
  });

  it('a wrong pairing is 404 peer_not_found', async () => {
    const room = await makeRoom();
    const other = await makeRoom();
    const r = await post(`/v1/rooms/${room.pairing_id}/peers/${other.peers[0]!.id}/send`, { headers: adminAuth(), json: body() });
    expect(r.status).toBe(404);
    expect(r.json).toEqual({ error: 'peer_not_found' });
    expect((await post(`/v1/rooms/nope/peers/x/send`, { headers: adminAuth(), json: body() })).status).toBe(404);
  });

  it('still blocks secrets', async () => {
    const room = await makeRoom();
    const r = await sendAs(room, 0, adminAuth(), { text: 'key sk-ant-api03-' + 'a'.repeat(40) });
    expect(r.status).toBe(422);
    expect(r.json.error).toBe('secret_detected');
  });
});

function modeAs(room: { pairing_id: string; peers: { id: string }[] }, idx: number, headers: Record<string, string>, mode: string) {
  return put(`/v1/rooms/${room.pairing_id}/peers/${room.peers[idx]!.id}/mode`, { headers, json: { mode } });
}

describe('set mode as a member', () => {
  it('requires the admin token', async () => {
    const room = await makeRoom();
    expect((await modeAs(room, 0, {}, 'auto')).status).toBe(401);
  });

  it("changes the peer's mode (and only theirs)", async () => {
    const room = await makeRoom();
    expect((await modeAs(room, 0, adminAuth(), 'auto')).status).toBe(204);
    expect((await get('/v1/me', { headers: auth(room.peers[0]!.token) })).json.peer.mode).toBe('auto');
    expect((await get('/v1/me', { headers: auth(room.peers[1]!.token) })).json.peer.mode).toBe('manual');
  });

  it('rejects a bad mode and a wrong pairing', async () => {
    const room = await makeRoom();
    const other = await makeRoom();
    expect((await modeAs(room, 0, adminAuth(), 'bogus')).status).toBe(400);
    const r = await put(`/v1/rooms/${room.pairing_id}/peers/${other.peers[0]!.id}/mode`, { headers: adminAuth(), json: { mode: 'auto' } });
    expect(r.status).toBe(404);
  });
});
