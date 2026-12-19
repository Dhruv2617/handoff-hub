import { env, exports } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import type { Room } from '../src/room.js';
import type { Directory } from '../src/directory.js';
import { newUlid } from '../src/ids.js';

export const ADMIN = 'test-admin-token';

export const auth = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });
export const adminAuth = (token = ADMIN): Record<string, string> => ({ 'x-admin-token': token });

export interface Res {
  status: number;
  headers: Headers;
  json: any;
  text: string;
}

export interface Init {
  headers?: Record<string, string>;
  json?: unknown;
  body?: string | Uint8Array;
}

export async function raw(method: string, path: string, init: Init = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  let body: BodyInit | undefined = init.body as BodyInit | undefined;
  if (init.json !== undefined) {
    body = JSON.stringify(init.json);
    headers['content-type'] = 'application/json';
  }
  return exports.default.fetch(new Request(`http://relay.test${path}`, { method, headers, body }));
}

export async function call(method: string, path: string, init: Init = {}): Promise<Res> {
  const r = await raw(method, path, init);
  const text = await r.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: r.status, headers: r.headers, json, text };
}

export const get = (path: string, init?: Init) => call('GET', path, init);
export const post = (path: string, init?: Init) => call('POST', path, init);
export const put = (path: string, init?: Init) => call('PUT', path, init);
export const del = (path: string, init?: Init) => call('DELETE', path, init);

export interface SseEvent {
  id?: string;
  event?: string;
  data?: string;
}

/** An open SSE connection: next() yields the next event (comments skipped). */
export class Sse {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buf = '';
  private dec = new TextDecoder();
  constructor(readonly response: Response) {
    this.reader = response.body!.getReader();
  }

  get status(): number {
    return this.response.status;
  }

  async next(timeoutMs = 5000): Promise<SseEvent> {
    let cur: SseEvent = {};
    let has = false;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let i: number;
      while ((i = this.buf.indexOf('\n')) !== -1) {
        const line = this.buf.slice(0, i).replace(/\r$/, '');
        this.buf = this.buf.slice(i + 1);
        if (line === '') {
          if (has) return cur;
          continue;
        }
        if (line.startsWith(':')) continue;
        const c = line.indexOf(':');
        const field = c === -1 ? line : line.slice(0, c);
        let value = c === -1 ? '' : line.slice(c + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        has = true;
        if (field === 'data') cur.data = (cur.data ?? '') + value;
        else (cur as any)[field] = value;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('timed out waiting for an SSE event');
      const r = await Promise.race([
        this.reader.read(),
        new Promise<'t'>((res) => setTimeout(() => res('t'), remaining)),
      ]);
      if (r === 't') throw new Error('timed out waiting for an SSE event');
      if (r.done) throw new Error('SSE stream ended');
      this.buf += this.dec.decode(r.value, { stream: true });
    }
  }

  /** The stream ended (closed by the server) within the timeout? */
  async ended(timeoutMs = 2000): Promise<boolean> {
    const r = await Promise.race([
      this.reader.read(),
      new Promise<'t'>((res) => setTimeout(() => res('t'), timeoutMs)),
    ]);
    return r !== 't' && r.done;
  }

  async close(): Promise<void> {
    await this.reader.cancel().catch(() => {});
  }
}

export async function openSse(path: string, headers: Record<string, string> = {}): Promise<Sse> {
  return new Sse(await raw('GET', path, { headers: { accept: 'text/event-stream', ...headers } }));
}

export async function withSse<T>(sse: Sse, fn: (s: Sse) => Promise<T>): Promise<T> {
  try {
    return await fn(sse);
  } finally {
    await sse.close();
  }
}

// --- room fixtures over the HTTP API ----------------------------------------

export interface Member {
  id: string;
  token: string;
  view: string;
  name: string;
  prefix: string;
}

export interface TestRoom {
  pairing_id: string;
  code: string;
  peers: Member[];
}

export async function makeRoom(names: string[] = ['Dhruv', 'Manish'], roles: string[] = []): Promise<TestRoom> {
  const created = await post('/v1/pairings', { json: { name: names[0], role: roles[0] ?? 'lead' } });
  if (created.status !== 201) throw new Error(`create failed ${created.status} ${created.text}`);
  const c = created.json;
  const peers: Member[] = [
    { id: c.peer_id, token: c.peer_token, view: c.view_token, name: names[0]!, prefix: c.prefix },
  ];
  for (const [i, name] of names.slice(1).entries()) {
    const j = await post('/v1/pairings/join', { json: { code: c.code, name, role: roles[i + 1] ?? '' } });
    if (j.status !== 200) throw new Error(`join failed ${j.status} ${j.text}`);
    peers.push({ id: j.json.peer_id, token: j.json.peer_token, view: j.json.view_token, name, prefix: j.json.prefix });
  }
  return { pairing_id: c.pairing_id, code: c.code, peers };
}

export const body = (over: Record<string, unknown> = {}) => ({
  type: 'update',
  feature_id: 'f',
  text: 'hi',
  client_msg_id: newUlid(),
  ...over,
});

export const sendMsg = (token: string, over: Record<string, unknown> = {}) =>
  post('/v1/messages', { headers: auth(token), json: body(over) });

// --- Durable Object access -----------------------------------------------------

export class FakeClock {
  constructor(public t = 1_000_000) {}
  fn = () => this.t;
  advance(s: number) {
    this.t += s;
  }
}

/** Run `fn` inside a fresh Room object whose clock the test controls. */
export async function withRoomObject<T>(fn: (r: { room: Room; store: Room['store']; clock: FakeClock }) => T | Promise<T>): Promise<T> {
  const stub = env.ROOM.get(env.ROOM.newUniqueId());
  return runInDurableObject(stub, async (room: Room) => {
    const clock = new FakeClock();
    room.now = clock.fn;
    return fn({ room, store: room.store, clock });
  });
}

export function roomStub(pairingId: string) {
  return env.ROOM.get(env.ROOM.idFromName(pairingId));
}

export async function inRoom<T>(pairingId: string, fn: (room: Room) => T | Promise<T>): Promise<T> {
  return runInDurableObject(roomStub(pairingId), async (room: Room) => fn(room));
}

export async function inDirectory<T>(fn: (d: Directory) => T | Promise<T>): Promise<T> {
  const stub = env.DIRECTORY.get(env.DIRECTORY.idFromName('directory'));
  return runInDurableObject(stub, async (d: Directory) => fn(d));
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// --- a Worker whose HH_ADMIN_TOKEN secret is unset ---------------------------------

import worker from '../src/index.js';

/** Like call(), but through the Worker with the admin secret unset (admin routes disabled). */
export async function callNoAdmin(method: string, path: string, init: Init = {}): Promise<Res> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  let reqBody: BodyInit | undefined = init.body as BodyInit | undefined;
  if (init.json !== undefined) {
    reqBody = JSON.stringify(init.json);
    headers['content-type'] = 'application/json';
  }
  const noAdminEnv = { ROOM: env.ROOM, DIRECTORY: env.DIRECTORY, ASSETS: env.ASSETS } as any;
  const r = await worker.fetch(new Request(`http://relay.test${path}`, { method, headers, body: reqBody }), noAdminEnv);
  const text = await r.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: r.status, headers: r.headers, json: parsed, text };
}
