// Port of backend/tests/test_api.py and the HTTP-level parts of test_hardening.py.
import { describe, expect, it } from 'vitest';
import { RateLimiter } from '../src/guards.js';
import { newUlid } from '../src/ids.js';
import {
  auth, body, del, get, inDirectory, inRoom, makeRoom, openSse, post, put, raw, sendMsg, sleep, withSse,
} from './helpers.js';

const handoff = { type: 'handoff', feature_id: 'f', text: 'hello', client_msg_id: 'fixed-client-msg-id' };

describe('auth and pairing', () => {
  it('no token is 401', async () => {
    expect((await get('/v1/me')).status).toBe(401);
  });

  it('a bad token is 401', async () => {
    expect((await get('/v1/me', { headers: auth('not-a-real-token') })).status).toBe(401);
    // Right shape, but no such room.
    expect((await get('/v1/me', { headers: auth(`${newUlid()}.abcdef`) })).status).toBe(401);
    // A real room id with a wrong secret.
    const room = await makeRoom();
    expect((await get('/v1/me', { headers: auth(`${room.pairing_id}.wrong`) })).status).toBe(401);
  });

  it('pairing lifecycle: a code can be joined again, unknown codes 404', async () => {
    const created = await post('/v1/pairings', { json: { name: 'Dhruv', role: 'backend' } });
    expect(created.status).toBe(201);
    const code = created.json.code;
    expect(Object.keys(created.json).sort()).toEqual(
      ['code', 'expires_at', 'pairing_id', 'peer_id', 'peer_token', 'prefix', 'view_token'],
    );
    const joined = await post('/v1/pairings/join', { json: { code, name: 'Manish', role: 'frontend' } });
    expect(joined.status).toBe(200);
    expect(Object.keys(joined.json).sort()).toEqual(
      ['last_seq', 'pairing_id', 'partner', 'peer_id', 'peer_token', 'peers', 'prefix', 'view_token'],
    );
    const again = await post('/v1/pairings/join', { json: { code, name: 'X', role: 'other' } });
    expect(again.status).toBe(200);
    expect(again.json.peers).toHaveLength(2);
    expect(again.json.view_token).toBeTruthy();
    const missing = await post('/v1/pairings/join', { json: { code: 'ZZZZ-ZZZZ', name: 'X', role: 'other' } });
    expect(missing.status).toBe(404);
    expect(missing.json).toEqual({ error: 'code_not_found' });
  });

  it('a join code is matched in any case with stray whitespace', async () => {
    const created = await post('/v1/pairings', { json: { name: 'Alice', role: 'be' } });
    const j = await post('/v1/pairings/join', { json: { code: `  ${created.json.code.toLowerCase()} `, name: 'Bob', role: 'fe' } });
    expect(j.status).toBe(200);
    expect(j.json.pairing_id).toBe(created.json.pairing_id);
  });

  it('a join to a closed room is 410', async () => {
    const room = await makeRoom();
    await del('/v1/me/pairing', { headers: auth(room.peers[0]!.token) });
    const r = await post('/v1/pairings/join', { json: { code: room.code, name: 'X', role: 'o' } });
    expect(r.status).toBe(410);
    expect(r.json).toEqual({ error: 'code_expired_or_used' });
  });

  it('me and mode', async () => {
    const { peers } = await makeRoom();
    const [d] = peers;
    const me = (await get('/v1/me', { headers: auth(d!.token) })).json;
    expect(me.peer.name).toBe('Dhruv');
    expect(me.partner.name).toBe('Manish');
    expect(me.partner_online).toBe(false);
    expect(Object.keys(me.peer).sort()).toEqual(['delivery', 'id', 'mode', 'name', 'prefix', 'role']);
    const r = await put('/v1/me/mode', { headers: auth(d!.token), json: { mode: 'auto' } });
    expect(r.status).toBe(204);
    expect((await get('/v1/me', { headers: auth(d!.token) })).json.peer.mode).toBe('auto');
  });

  it('delivery is self-reported and shown on /me', async () => {
    const { peers } = await makeRoom();
    const [d, m] = peers;
    expect((await put('/v1/me/delivery', { headers: auth(m!.token), json: { delivery: 'poll' } })).status).toBe(204);
    expect((await get('/v1/me', { headers: auth(d!.token) })).json.partner.delivery).toBe('poll');
    expect((await put('/v1/me/delivery', { headers: auth(m!.token), json: { delivery: 'smoke' } })).status).toBe(400);
  });

  it('me lists the roster', async () => {
    const room = await makeRoom(['Dhruv', 'Manish', 'Priya']);
    const me = (await get('/v1/me', { headers: auth(room.peers[0]!.token) })).json;
    expect(new Set(me.peers.map((p: any) => p.name))).toEqual(new Set(['Manish', 'Priya']));
    expect(me.partner.name).toBe('Manish');
    expect(me.online).toEqual([]); // nobody has an open stream yet
  });

  it('a creator with no partner yet has partner null, then discovers one', async () => {
    const created = (await post('/v1/pairings', { json: { name: 'Dhruv', role: 'backend' } })).json;
    expect((await get('/v1/me', { headers: auth(created.peer_token) })).json.partner).toBeNull();
    await post('/v1/pairings/join', { json: { code: created.code, name: 'Manish', role: 'frontend' } });
    const me = (await get('/v1/me', { headers: auth(created.peer_token) })).json;
    expect(me.partner.name).toBe('Manish');
  });

  it('third joiner via api returns peers and a view token', async () => {
    const room = await makeRoom(['Dhruv', 'Manish', 'Priya']);
    const third = (await post('/v1/pairings/join', { json: { code: room.code, name: 'Quinn', role: 'x' } })).json;
    expect(third.peers).toHaveLength(3);
    expect(third.view_token).toBeTruthy();
  });

  it('both peers with no latin letters can each ask (distinct prefixes)', async () => {
    const created = (await post('/v1/pairings', { json: { name: '田中', role: 'backend' } })).json;
    const joined = (await post('/v1/pairings/join', { json: { code: created.code, name: '山田', role: 'frontend' } })).json;
    expect(created.prefix).not.toBe(joined.prefix);
    const r1 = await sendMsg(created.peer_token, { type: 'question', text: 'q1?', client_msg_id: 'q-d1' });
    const r2 = await sendMsg(joined.peer_token, { type: 'question', text: 'q2?', client_msg_id: 'q-m1' });
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r1.json.question_id).not.toBe(r2.json.question_id);
  });

  it('unpair closes the room: the partner token stops authenticating', async () => {
    const { peers } = await makeRoom();
    const [d, m] = peers;
    expect((await del('/v1/me/pairing', { headers: auth(d!.token) })).status).toBe(204);
    expect((await get('/v1/me', { headers: auth(m!.token) })).status).toBe(401);
  });
});

describe('validation', () => {
  it('create with a missing role is schema_invalid', async () => {
    const r = await post('/v1/pairings', { json: { name: 'X' } });
    expect(r.status).toBe(400);
    expect(r.json).toEqual({ error: 'schema_invalid' });
  });

  it('a non-JSON or non-object body is schema_invalid', async () => {
    expect((await post('/v1/pairings', { body: 'nope' })).json).toEqual({ error: 'schema_invalid' });
    expect((await post('/v1/pairings', { json: [1] })).json).toEqual({ error: 'schema_invalid' });
    const { peers } = await makeRoom();
    expect((await post('/v1/messages', { headers: auth(peers[0]!.token), body: '[]' })).status).toBe(400);
  });

  it('join with a non-string code is schema_invalid', async () => {
    const r = await post('/v1/pairings/join', { json: { code: 123, name: 'X', role: 'other' } });
    expect(r.status).toBe(400);
    expect(r.json).toEqual({ error: 'schema_invalid' });
  });

  it('a bad mode enum is schema_invalid', async () => {
    const { peers } = await makeRoom();
    const r = await put('/v1/me/mode', { headers: auth(peers[0]!.token), json: { mode: 'bogus' } });
    expect(r.status).toBe(400);
    expect(r.json).toEqual({ error: 'schema_invalid' });
  });

  it('auth is checked before the body (401 beats 400)', async () => {
    expect((await put('/v1/me/mode', { json: { mode: 'bogus' } })).status).toBe(401);
  });

  it('a malformed status body is schema_invalid', async () => {
    const { peers } = await makeRoom();
    const sent = (await post('/v1/messages', { headers: auth(peers[0]!.token), json: handoff })).json;
    const r = await post(`/v1/messages/${sent.msg_id}/status`, { headers: auth(peers[1]!.token), json: { status: 'not-a-real-status' } });
    expect(r.status).toBe(400);
    expect(r.json).toEqual({ error: 'schema_invalid' });
  });

  it('a secret is refused', async () => {
    const { peers } = await makeRoom();
    const r = await post('/v1/messages', { headers: auth(peers[0]!.token), json: { ...handoff, text: 'AKIAABCDEFGHIJKLMNOP' } });
    expect(r.status).toBe(422);
    expect(r.json).toEqual({ error: 'secret_detected', patterns: ['aws_key'] });
  });

  it('text too long is 413', async () => {
    const { peers } = await makeRoom();
    const r = await post('/v1/messages', {
      headers: auth(peers[0]!.token), json: { ...handoff, client_msg_id: 'too-long', text: 'a'.repeat(32001) },
    });
    expect(r.status).toBe(413);
    expect(r.json).toEqual({ error: 'text_too_long' });
  });

  it('a reply without in_reply_to is schema_invalid', async () => {
    const { peers } = await makeRoom();
    const r = await post('/v1/messages', {
      headers: auth(peers[0]!.token), json: { type: 'reply', feature_id: 'f', text: 'x', client_msg_id: 'no-in-reply-to' },
    });
    expect(r.status).toBe(400);
  });

  it('negative limit is rejected as schema_invalid', async () => {
    const { peers } = await makeRoom();
    const r = await get('/v1/messages?after_seq=0&limit=-1', { headers: auth(peers[0]!.token) });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe('schema_invalid');
    expect((await get('/v1/messages?limit=1001', { headers: auth(peers[0]!.token) })).status).toBe(400);
    expect((await get('/v1/messages?after_seq=abc', { headers: auth(peers[0]!.token) })).status).toBe(400);
  });

  it('oversized inputs are rejected', async () => {
    expect((await post('/v1/pairings', { json: { name: 'n'.repeat(81), role: 'x' } })).status).toBe(400);
    expect((await post('/v1/pairings', { json: { name: 'n', role: 'r'.repeat(41) } })).status).toBe(400);
    expect((await post('/v1/pairings/join', { json: { code: 'c'.repeat(65), name: 'n', role: 'x' } })).status).toBe(400);
    const { peers } = await makeRoom();
    const t = peers[0]!.token;
    expect((await post('/v1/messages', { headers: auth(t), json: body({ client_msg_id: 'c'.repeat(129) }) })).status).toBe(400);
    expect((await post('/v1/messages', { headers: auth(t), json: body({ to: 't'.repeat(65) }) })).status).toBe(400);
  });

  it('a request body over 256 KiB is 413 before anything else', async () => {
    const r = await post('/v1/messages', { headers: auth('x'), body: 'a'.repeat(256 * 1024 + 1) });
    expect(r.status).toBe(413);
    expect(r.json).toEqual({ error: 'payload_too_large' });
    // Without a content-length (chunked) it is still capped.
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('a'.repeat(256 * 1024 + 1)));
        c.close();
      },
    });
    const { peers } = await makeRoom();
    const res = await fetchChunked('/v1/messages', stream, auth(peers[0]!.token));
    expect(res.status).toBe(413);
  });

  it('unknown routes and wrong methods follow the FastAPI shapes', async () => {
    expect(await get('/v1/nope')).toMatchObject({ status: 404, json: { detail: 'Not Found' } });
    expect(await post('/v1/me')).toMatchObject({ status: 405, json: { detail: 'Method Not Allowed' } });
  });

  it('healthz', async () => {
    expect((await get('/healthz')).json).toEqual({ ok: true });
  });
});

async function fetchChunked(path: string, stream: ReadableStream, headers: Record<string, string>): Promise<Response> {
  const { exports } = await import('cloudflare:workers');
  return exports.default.fetch(
    new Request(`http://relay.test${path}`, { method: 'POST', headers, body: stream, duplex: 'half' } as RequestInit),
  );
}

describe('messages', () => {
  it('send and list', async () => {
    const { peers } = await makeRoom();
    const sent = await post('/v1/messages', { headers: auth(peers[0]!.token), json: handoff });
    expect(sent.status).toBe(201);
    expect(sent.json.type).toBe('handoff');
    expect(Object.keys(sent.json).sort()).toEqual([
      'created_at', 'feature_id', 'from_peer', 'in_reply_to', 'msg_id', 'pairing_id', 'question_id', 'ref_msg_id',
      'seq', 'status', 'supersedes', 'text', 'to_peer', 'type', 'wait',
    ]);
    const got = (await get('/v1/messages?after_seq=0', { headers: auth(peers[1]!.token) })).json;
    expect(got).toHaveLength(1);
    expect(got[0].msg_id).toBe(sent.json.msg_id);
  });

  it('a room with no partner yet answers 409 not_paired (and is not charged)', async () => {
    const solo = (await post('/v1/pairings', { json: { name: 'Solo', role: 'other' } })).json;
    for (let i = 0; i < 25; i++) {
      const r = await post('/v1/messages', { headers: auth(solo.peer_token), json: { ...handoff, client_msg_id: `solo-${i}` } });
      expect(r.status).toBe(409);
      expect(r.json).toEqual({ error: 'not_paired' });
    }
  });

  it('a stranger in another room cannot read this room', async () => {
    const a = await makeRoom();
    await sendMsg(a.peers[0]!.token);
    const x = await makeRoom(['Xavier', 'Yara']);
    expect((await get('/v1/messages?after_seq=0', { headers: auth(x.peers[0]!.token) })).json).toEqual([]);
  });

  it('a stranger cannot set status on another room\'s message', async () => {
    const a = await makeRoom();
    const sent = (await sendMsg(a.peers[0]!.token, { type: 'handoff' })).json;
    const x = await makeRoom(['Xavier', 'Yara']);
    const r = await post(`/v1/messages/${sent.msg_id}/status`, { headers: auth(x.peers[1]!.token), json: { status: 'accepted' } });
    expect(r.status).toBe(404);
    expect(r.json).toEqual({ error: 'message_not_found' });
  });

  it('a broadcast does not leak into another room', async () => {
    const a = await makeRoom(['Dhruv', 'Manish', 'Priya']);
    const other = await makeRoom(['Zed', 'Yan']);
    await sendMsg(a.peers[0]!.token, { text: 'room one only' });
    expect((await get('/v1/messages', { headers: auth(other.peers[0]!.token) })).json).toEqual([]);
  });

  it('status change and question listing', async () => {
    const { peers } = await makeRoom();
    const [d, m] = peers;
    const q = (await sendMsg(d!.token, { type: 'question', text: 'why?', client_msg_id: 'q1' })).json;
    const r = await post(`/v1/messages/${q.msg_id}/status`, { headers: auth(m!.token), json: { status: 'accepted' } });
    expect(r.status).toBe(204);
    const qs = (await get('/v1/questions?feature_id=f', { headers: auth(d!.token) })).json;
    expect(qs.some((row: any) => row.question_id === q.question_id)).toBe(true);
    expect(Object.keys(qs[0]).sort()).toEqual(['answer_msg_id', 'asked_by', 'feature_id', 'msg_id', 'pairing_id', 'question_id', 'status']);
    expect((await get('/v1/questions?feature_id=nope', { headers: auth(d!.token) })).json).toEqual([]);
    expect((await get(`/v1/questions?feature_id=${'x'.repeat(65)}`, { headers: auth(d!.token) })).status).toBe(400);
  });

  it('a reject notifies the sender', async () => {
    const { peers } = await makeRoom();
    const [d, m] = peers;
    const sent = (await sendMsg(d!.token, { type: 'handoff', client_msg_id: 'to-reject' })).json;
    const r = await post(`/v1/messages/${sent.msg_id}/status`, { headers: auth(m!.token), json: { status: 'rejected', reason: 'busy' } });
    expect(r.status).toBe(204);
    const back = (await get('/v1/messages?after_seq=0', { headers: auth(d!.token) })).json;
    expect(back.some((x: any) => x.type === 'rejected' && x.ref_msg_id === sent.msg_id)).toBe(true);
    expect(back.find((x: any) => x.type === 'rejected').text).toBe('busy');
  });

  it('a reject after an accept is 409, and a double reject is 409', async () => {
    const { peers } = await makeRoom();
    const [d, m] = peers;
    const a = (await sendMsg(d!.token, { type: 'handoff', client_msg_id: 'acc-then-rej' })).json;
    expect((await post(`/v1/messages/${a.msg_id}/status`, { headers: auth(m!.token), json: { status: 'accepted' } })).status).toBe(204);
    const late = await post(`/v1/messages/${a.msg_id}/status`, { headers: auth(m!.token), json: { status: 'rejected', reason: 'too late' } });
    expect(late.status).toBe(409);
    expect(late.json).toEqual({ error: 'already_set' });
    const b = (await sendMsg(d!.token, { type: 'handoff', client_msg_id: 'double-rej' })).json;
    const first = await post(`/v1/messages/${b.msg_id}/status`, { headers: auth(m!.token), json: { status: 'rejected', reason: 'busy' } });
    expect(first.status).toBe(204);
    const second = await post(`/v1/messages/${b.msg_id}/status`, { headers: auth(m!.token), json: { status: 'rejected', reason: 'busy again' } });
    expect(second.status).toBe(409);
  });

  it('a status reason is bounded, scanned for secrets, and a reject is accepted', async () => {
    const { peers } = await makeRoom();
    const [d, m] = peers;
    const sent = (await sendMsg(d!.token, { type: 'handoff' })).json;
    const url = `/v1/messages/${sent.msg_id}/status`;
    const tooLong = await post(url, { headers: auth(m!.token), json: { status: 'rejected', reason: 'x'.repeat(32001) } });
    expect(tooLong.status).toBe(400);
    const secret = await post(url, { headers: auth(m!.token), json: { status: 'rejected', reason: 'AKIAABCDEFGHIJKLMNOP' } });
    expect(secret.status).toBe(422);
    expect(secret.json.error).toBe('secret_detected');
    const ok = await post(url, { headers: auth(m!.token), json: { status: 'rejected', reason: 'no' } });
    expect(ok.status).toBe(204);
  });

  it('unknown_question is 404, other store errors 409', async () => {
    const { peers } = await makeRoom();
    const r = await sendMsg(peers[0]!.token, { type: 'reply', in_reply_to: 'D-Q9' });
    expect(r.status).toBe(404);
    expect(r.json).toEqual({ error: 'unknown_question' });
    const u = await sendMsg(peers[0]!.token, { to: 'nobody' });
    expect(u.status).toBe(409);
    expect(u.json).toEqual({ error: 'unknown_recipient' });
  });
});

describe('long poll', () => {
  it('returns when the partner sends', async () => {
    const { peers } = await makeRoom();
    const [d, m] = peers;
    const waiting = get('/v1/messages/wait?after_seq=0&timeout=5', { headers: auth(m!.token) });
    await sleep(100);
    await post('/v1/messages', { headers: auth(d!.token), json: handoff });
    const r = await waiting;
    expect(r.json).toHaveLength(1);
  });

  it('times out empty', async () => {
    const { peers } = await makeRoom();
    const t0 = Date.now();
    const r = await get('/v1/messages/wait?after_seq=0&timeout=0.3', { headers: auth(peers[1]!.token) });
    expect(r.json).toEqual([]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
  });

  it('nan, negative and -inf timeouts do not hang', async () => {
    const { peers } = await makeRoom();
    for (const value of ['nan', '-5', '-inf']) {
      const r = await get(`/v1/messages/wait?timeout=${value}`, { headers: auth(peers[0]!.token) });
      expect(r.status).toBe(200);
      expect(r.json).toEqual([]);
    }
    expect((await get('/v1/messages/wait?timeout=abc', { headers: auth(peers[0]!.token) })).status).toBe(400);
  });

  it('a broadcast wakes all other peers', async () => {
    const room = await makeRoom(['Dhruv', 'Manish', 'Priya']);
    const [d, m, p] = room.peers;
    const t0 = Date.now();
    const waits = [m, p].map((x) => get('/v1/messages/wait?after_seq=0&timeout=5', { headers: auth(x!.token) }));
    await sleep(300);
    await sendMsg(d!.token, { text: 'hello all' });
    for (const w of waits) {
      const r = await w;
      expect(r.json).toHaveLength(1);
      expect(r.json[0].to_peer).toBe('*');
    }
    expect(Date.now() - t0).toBeLessThan(4000);
  });

  it('ends with 401 when unpaired mid wait', async () => {
    const { peers } = await makeRoom();
    const [d, m] = peers;
    void d;
    const t0 = Date.now();
    const waiting = get('/v1/messages/wait?timeout=20', { headers: auth(m!.token) });
    await sleep(500);
    await del('/v1/me/pairing', { headers: auth(m!.token) });
    const r = await waiting;
    expect(r.status).toBe(401);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('returns early (empty) when someone joins', async () => {
    const created = (await post('/v1/pairings', { json: { name: 'Alice', role: 'be' } })).json;
    const t0 = Date.now();
    const waiting = get('/v1/messages/wait?after_seq=0&timeout=30', { headers: auth(created.peer_token) });
    await sleep(100);
    await post('/v1/pairings/join', { json: { code: created.code, name: 'Bob', role: 'fe' } });
    const r = await waiting;
    expect(r.json).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('returns early (empty) when a member leaves an open room', async () => {
    const room = await makeRoom(['Alice', 'Bob', 'Cara']);
    const [a, b] = room.peers;
    const t0 = Date.now();
    const waiting = get('/v1/messages/wait?after_seq=0&timeout=30', { headers: auth(a!.token) });
    await sleep(100);
    await del('/v1/me/pairing', { headers: auth(b!.token) });
    const r = await waiting;
    expect(r.status).toBe(200);
    expect(r.json).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('without a roster change it still times out', async () => {
    const { peers } = await makeRoom(['Alice', 'Bob']);
    const t0 = Date.now();
    const r = await get('/v1/messages/wait?after_seq=0&timeout=0.3', { headers: auth(peers[0]!.token) });
    expect(r.json).toEqual([]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
  });
});

describe('rate limits', () => {
  it('an idempotent retry is not charged', async () => {
    const { peers } = await makeRoom(); // 20 per hour in the test config
    for (let i = 0; i < 25; i++) {
      const r = await post('/v1/messages', { headers: auth(peers[0]!.token), json: { ...handoff, client_msg_id: 'retry-same' } });
      expect(r.status).toBe(201);
    }
    const r = await post('/v1/messages', { headers: auth(peers[0]!.token), json: { ...handoff, client_msg_id: 'retry-new-1' } });
    expect(r.status).toBe(201);
  });

  it('the 21st send in an hour is 429 with retry_after', async () => {
    const { peers } = await makeRoom();
    for (let i = 0; i < 20; i++) expect((await sendMsg(peers[0]!.token)).status).toBe(201);
    const r = await sendMsg(peers[0]!.token);
    expect(r.status).toBe(429);
    expect(r.json.error).toBe('rate_limited');
    expect(r.json.retry_after).toBeGreaterThan(3500);
  });

  it('accepting messages does not use the send budget', async () => {
    const { peers } = await makeRoom();
    const [d, m] = peers;
    const ids: string[] = [];
    for (let i = 0; i < 19; i++) {
      const r = await sendMsg(d!.token, { text: `u${i}` });
      expect(r.status).toBe(201);
      ids.push(r.json.msg_id);
    }
    for (const id of ids) {
      expect((await post(`/v1/messages/${id}/status`, { headers: auth(m!.token), json: { status: 'accepted' } })).status).toBe(204);
    }
    expect((await sendMsg(m!.token, { text: 'still can send' })).status).toBe(201);
  });

  it('a reject counts against the send budget, an accept does not', async () => {
    const { peers, pairing_id } = await makeRoom();
    const [d, m] = peers;
    await inRoom(pairing_id, (room) => {
      room.rateLimiter = new RateLimiter(1, () => room.now());
    });
    const one = (await sendMsg(d!.token, { type: 'handoff' })).json;
    expect((await sendMsg(d!.token, { type: 'handoff' })).status).toBe(429); // d's own budget of 1 is spent
    expect((await post(`/v1/messages/${one.msg_id}/status`, { headers: auth(m!.token), json: { status: 'accepted' } })).status).toBe(204);
    const mine = (await sendMsg(m!.token, { type: 'handoff' })).json;
    const rej = await post(`/v1/messages/${mine.msg_id}/status`, { headers: auth(d!.token), json: { status: 'rejected', reason: 'no' } });
    expect(rej.status).toBe(429);
  });

  it('the pairing limit is per client IP (cf-connecting-ip, x-fly-client-ip, x-forwarded-for)', async () => {
    await inDirectory((d) => {
      d.pairLimiter = new RateLimiter(2, () => d.now());
    });
    try {
      const b = { name: 'A', role: 'x' };
      expect((await post('/v1/pairings', { json: b })).status).toBe(201);
      expect((await post('/v1/pairings', { json: b })).status).toBe(201);
      const limited = await post('/v1/pairings', { json: b });
      expect(limited.status).toBe(429);
      expect(limited.json.error).toBe('rate_limited');
      expect(limited.json).toHaveProperty('retry_after');
      const join = await post('/v1/pairings/join', { json: { code: 'AAAA-BBBB', name: 'A', role: 'x' } });
      expect(join.status).toBe(429);
      expect((await post('/v1/pairings', { json: b, headers: { 'x-fly-client-ip': '9.9.9.9' } })).status).toBe(201);
      expect((await post('/v1/pairings', { json: b, headers: { 'x-forwarded-for': '8.8.8.8, 1.1.1.1' } })).status).toBe(201);
      expect((await post('/v1/pairings', { json: b, headers: { 'cf-connecting-ip': '7.7.7.7', 'x-forwarded-for': '8.8.8.8' } })).status).toBe(201);
      // A malformed body is rejected before it can burn the limiter.
      expect((await post('/v1/pairings', { json: { name: 'A' }, headers: { 'x-fly-client-ip': '5.5.5.5' } })).status).toBe(400);
    } finally {
      await inDirectory((d) => {
        d.pairLimiter = new RateLimiter(100000, () => d.now());
      });
    }
  });
});

describe('full room flow', () => {
  it('broadcast, direct, reply-to-asker, all-done closure; spectators see metadata only', async () => {
    const room = await makeRoom(['Dhruv', 'Manish', 'Priya'], ['api', '', '']);
    const [d, m, p] = room.peers;
    const spectator = await openSse(`/v1/rooms/${room.pairing_id}/stream?as=${d!.view}`);
    await withSse(spectator, async (events) => {
      expect((await events.next()).event).toBe('roster');
      expect((await sendMsg(d!.token, { text: 'to everyone' })).status).toBe(201);
      expect((await sendMsg(m!.token, { text: 'just you', to: p!.id })).status).toBe(201);
      const question = (await sendMsg(d!.token, { type: 'question', text: 'which port?' })).json;
      const reply = await sendMsg(p!.token, { type: 'reply', text: '8787', in_reply_to: question.question_id });
      expect(reply.status).toBe(201);
      expect(reply.json.to_peer).toBe(d!.id);
      for (const who of [d, m, p]) expect((await sendMsg(who!.token, { type: 'done', text: 'finished' })).status).toBe(201);
      const closed = await sendMsg(d!.token, { text: 'one more' });
      expect(closed.status).toBe(409);
      expect(closed.json).toEqual({ error: 'feature_closed' });
      const seen = [];
      for (let i = 0; i < 7; i++) seen.push(JSON.parse((await events.next()).data!));
      expect(seen.map((x) => x.type)).toEqual(['update', 'update', 'question', 'reply', 'done', 'done', 'done']);
      expect(seen.every((x) => Object.keys(x).sort().join() === 'from_peer,msg_id,seq,to_peer,type')).toBe(true);
      expect(seen.map((x) => x.seq)).toEqual([...seen.map((x) => x.seq)].sort((a, b) => a - b));
    });
  });

  it('a direct message only reaches the addressee', async () => {
    const room = await makeRoom(['Dhruv', 'Manish', 'Priya']);
    const [d, m, p] = room.peers;
    expect((await sendMsg(d!.token, { text: 'for m', to: m!.id })).status).toBe(201);
    expect((await get('/v1/messages', { headers: auth(m!.token) })).json).toHaveLength(1);
    expect((await get('/v1/messages', { headers: auth(p!.token) })).json).toEqual([]);
  });

  it('an unknown recipient is 409', async () => {
    const room = await makeRoom(['Dhruv', 'Manish']);
    const r = await sendMsg(room.peers[0]!.token, { text: 'x', to: 'nobody' });
    expect(r.status).toBe(409);
    expect(r.json).toEqual({ error: 'unknown_recipient' });
  });

  it('list_for include_own over HTTP', async () => {
    const { peers } = await makeRoom();
    const [d, m] = peers;
    await sendMsg(d!.token, { text: 'mine' });
    await sendMsg(m!.token, { text: 'theirs' });
    expect((await get('/v1/messages', { headers: auth(d!.token) })).json.map((x: any) => x.text)).toEqual(['theirs']);
    expect((await get('/v1/messages?include_own=true', { headers: auth(d!.token) })).json.map((x: any) => x.text)).toEqual(['mine', 'theirs']);
  });
});

void raw;
