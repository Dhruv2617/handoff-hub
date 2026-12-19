import { describe, expect, it, vi } from 'vitest';
import { exports, env } from 'cloudflare:workers';
import { evictDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import { auth, del, adminAuth, get, inRoom, makeRoom, post, sendMsg, type Member } from './helpers.js';

/** An open client WebSocket with a frame queue. */
class Ws {
  frames: any[] = [];
  closed: { code: number } | null = null;
  private waiters: Array<() => void> = [];
  constructor(readonly ws: WebSocket) {
    ws.accept();
    ws.addEventListener('message', (e) => {
      if (e.data === 'pong') return;
      this.frames.push(JSON.parse(e.data as string));
      this.waiters.splice(0).forEach((w) => w());
    });
    ws.addEventListener('close', (e) => {
      this.closed = { code: e.code };
      this.waiters.splice(0).forEach((w) => w());
    });
  }
  async next(timeoutMs = 3000): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const f = this.frames.shift();
      if (f) return f;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('timed out waiting for a frame');
      await new Promise<void>((res) => {
        this.waiters.push(res);
        setTimeout(res, left);
      });
    }
  }
  /** Next frame that is not the initial ready frame. */
  async event(timeoutMs?: number): Promise<any> {
    let f = await this.next(timeoutMs);
    while (f.t === 'ready') f = await this.next(timeoutMs);
    return f;
  }
  async waitClosed(timeoutMs = 3000): Promise<number> {
    await vi.waitFor(() => expect(this.closed).not.toBeNull(), { timeout: timeoutMs });
    return this.closed!.code;
  }
  close(): void {
    try {
      this.ws.close(1000, 'test');
    } catch {
      // already closed
    }
  }
}

async function openWs(token: string | null, query = ''): Promise<Response> {
  const headers: Record<string, string> = { upgrade: 'websocket' };
  if (token) Object.assign(headers, auth(token));
  return exports.default.fetch(new Request(`http://relay.test/v1/ws${query}`, { headers }));
}

async function connect(m: Member, query = ''): Promise<Ws> {
  const r = await openWs(m.token, query);
  expect(r.status).toBe(101);
  return new Ws(r.webSocket!);
}

describe('websocket endpoint', () => {
  it('rejects a missing or bad token with 401, and a plain GET with 426', async () => {
    const room = await makeRoom();
    expect((await openWs(null)).status).toBe(401);
    expect((await openWs('x'.repeat(60))).status).toBe(401);
    expect((await openWs(room.peers[0]!.token, '?mode=nope')).status).toBe(400);
    expect((await get('/v1/ws', { headers: auth(room.peers[0]!.token) })).status).toBe(426);
  });

  it('channel: replays after after_seq, then pushes new messages', async () => {
    const room = await makeRoom();
    const [a, b] = room.peers;
    const m1 = (await sendMsg(a!.token, { text: 'one', client_msg_id: 'm1' })).json;
    await sendMsg(a!.token, { text: 'two', client_msg_id: 'm2' });
    const ws = await connect(b!, `?mode=channel&after_seq=${m1.seq}`);
    expect((await ws.next()).t).toBe('ready');
    const f = await ws.next();
    expect(f.t).toBe('message');
    expect(f.message.text).toBe('two');
    await sendMsg(a!.token, { text: 'three', client_msg_id: 'm3' });
    expect((await ws.next()).message.text).toBe('three');
    ws.close();
  });

  it('channel: paired and left events for a member who joins and leaves', async () => {
    const room = await makeRoom(['Alice', 'Bob']);
    const [a] = room.peers;
    const ws = await connect(a!);
    const j = await post('/v1/pairings/join', { json: { code: room.code, name: 'Cara', role: '' } });
    expect(j.status).toBe(200);
    const f = await ws.event();
    expect(f.t).toBe('paired');
    expect(f.peer.name).toBe('Cara');
    await del('/v1/me/pairing', { headers: auth(j.json.peer_token) });
    const g = await ws.event();
    expect(g).toEqual({ t: 'left', id: j.json.peer_id });
    ws.close();
  });

  it('channel: unpaired frame and close when the other member leaves a two-person room', async () => {
    const room = await makeRoom();
    const [a, b] = room.peers;
    const ws = await connect(a!);
    await del('/v1/me/pairing', { headers: auth(b!.token) });
    const seen: string[] = [];
    for (;;) {
      const f = await ws.event();
      seen.push(f.t);
      if (f.t === 'unpaired') break;
    }
    expect(await ws.waitClosed()).toBe(1000);
  });

  it('hook: a waiter gets one messages frame and the socket closes', async () => {
    const room = await makeRoom();
    const [a, b] = room.peers;
    const ws = await connect(b!, '?mode=hook&after_seq=0');
    expect((await ws.next()).t).toBe('ready');
    await sendMsg(a!.token, { text: 'hello', client_msg_id: 'h1' });
    const f = await ws.next();
    expect(f.t).toBe('messages');
    expect(f.messages[0].text).toBe('hello');
    await ws.waitClosed();
  });

  it('hook: already-pending messages are sent immediately', async () => {
    const room = await makeRoom();
    const [a, b] = room.peers;
    await sendMsg(a!.token, { text: 'early', client_msg_id: 'e1' });
    const ws = await connect(b!, '?mode=hook&after_seq=0');
    expect((await ws.event()).messages[0].text).toBe('early');
  });

  it('hook: a roster change ends the wait with a wake frame; a closed room says unauthorized', async () => {
    const room = await makeRoom(['A', 'B']);
    const [a, b] = room.peers;
    const ws = await connect(a!, '?mode=hook');
    await ws.next();
    await del('/v1/me/pairing', { headers: auth(b!.token) });
    const f = await ws.next();
    expect(['wake', 'unauthorized']).toContain(f.t);
    await ws.waitClosed();
  });

  it('presence: channel socket shows as channel, hook as hook, and a close updates it', async () => {
    const room = await makeRoom(['A', 'B']);
    const [a, b] = room.peers;
    const ch = await connect(a!);
    const hk = await connect(b!, '?mode=hook');
    await vi.waitFor(async () => {
      const me = (await get('/v1/me', { headers: auth(b!.token) })).json;
      expect(me.partner_online).toBe(true);
    });
    const snap = await inRoom(room.pairing_id, (r) => JSON.parse(r.rosterEvent().data));
    expect(snap.listening).toEqual({ [a!.id]: 'channel', [b!.id]: 'hook' });
    ch.close();
    await vi.waitFor(async () => {
      const me = (await get('/v1/me', { headers: auth(b!.token) })).json;
      expect(me.partner_online).toBe(false);
    });
    hk.close();
  });

  it('an alarm reaps nothing while sockets are fresh and re-arms', async () => {
    const room = await makeRoom();
    const ws = await connect(room.peers[0]!);
    const stub = env.ROOM.get(env.ROOM.idFromName(room.pairing_id));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(ws.closed).toBeNull();
    ws.close();
  });

  it('the legacy SSE and /wait endpoints still work next to a socket', async () => {
    const room = await makeRoom();
    const [a, b] = room.peers;
    const ws = await connect(b!);
    await sendMsg(a!.token, { text: 'both', client_msg_id: 'x1' });
    expect((await ws.event()).message.text).toBe('both');
    const w = await get('/v1/messages/wait?timeout=0', { headers: auth(b!.token) });
    expect(w.json[0].text).toBe('both');
    ws.close();
  });

  it('admin delete ends sockets with unpaired', async () => {
    const room = await makeRoom();
    const ws = await connect(room.peers[0]!);
    expect((await del(`/v1/admin/pairings/${room.pairing_id}`, { headers: adminAuth() })).status).toBe(204);
    const seen: string[] = [];
    for (;;) {
      const f = await ws.event();
      seen.push(f.t);
      if (f.t === 'unpaired') break;
    }
    await ws.waitClosed();
  });

  it('hibernation: an evicted object keeps its sockets and attachments, and still pushes', async () => {
    const room = await makeRoom(['A', 'B']);
    const [a, b] = room.peers;
    const ch = await connect(b!);
    const hk = await connect(a!, '?mode=hook&after_seq=0');
    await ch.next();
    await hk.next();
    const stub = env.ROOM.get(env.ROOM.idFromName(room.pairing_id));
    await evictDurableObject(stub); // in-memory Bus, wakes and lastOnline are gone
    expect(ch.closed).toBeNull();
    // A message after the object restarts: channel gets a frame, hook gets one and closes.
    // (the sender is a third party so neither socket's own peer is the author)
    const c = await post('/v1/pairings/join', { json: { code: room.code, name: 'C', role: '' } });
    expect(c.status).toBe(200);
    expect((await ch.event()).t).toBe('paired');
    expect(['wake', 'messages']).toContain((await hk.next()).t);
    await sendMsg(c.json.peer_token, { text: 'after sleep', client_msg_id: 'hs1', to: b!.id });
    expect((await ch.event()).message.text).toBe('after sleep');
    // presence is rebuilt from the surviving sockets
    const snap = await inRoom(room.pairing_id, (r) => JSON.parse(r.rosterEvent().data));
    expect(snap.listening[b!.id]).toBe('channel');
    ch.close();
  });

  it('hibernation: a channel socket resumes from its stored seq after a wake', async () => {
    const room = await makeRoom();
    const [a, b] = room.peers;
    const ch = await connect(b!);
    await sendMsg(a!.token, { text: 'm1', client_msg_id: 'r1' });
    expect((await ch.event()).message.text).toBe('m1');
    const stub = env.ROOM.get(env.ROOM.idFromName(room.pairing_id));
    await evictDurableObject(stub);
    await sendMsg(a!.token, { text: 'm2', client_msg_id: 'r2' });
    const f = await ch.event();
    expect(f.message.text).toBe('m2'); // m1 is not repeated
    ch.close();
  });
});
