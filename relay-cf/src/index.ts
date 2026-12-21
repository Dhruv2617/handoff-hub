// Worker entry: routes the relay's HTTP API (same paths and bodies as the
// Python relay), the viewer's JSON API (frontend/view.py) and the static room
// viewer app.
import { createHash, timingSafeEqual } from 'node:crypto';
import { DIRECTORY_NAME, type Reply, type Room } from './room.js';
import { envNumber, type Env } from './env.js';
import { HttpError, MAX_BODY_BYTES, bearerToken, clientIp, errorResponse, fail, json, readBodyLimited, readJson } from './http.js';
import { clientVersion, tooOld, withUpdateHint } from './version.js';
import { isUlid, pairingIdOfPeerId, pairingIdOfToken } from './ids.js';

export { Room } from './room.js';
export { Directory } from './directory.js';

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const VIEWER_MAX_BODY = 65536;

/** Constant-time compare of two secrets (digests are fixed length). */
export function safeEqual(a: string, b: string): boolean {
  const da = createHash('sha256').update(a).digest();
  const db = createHash('sha256').update(b).digest();
  return timingSafeEqual(da, db);
}

/** Gates the destructive admin routes. Off by default: with HH_ADMIN_TOKEN
 * unset they refuse everyone, including a valid-looking header. */
function requireAdmin(request: Request, env: Env): void {
  if (!env.HH_ADMIN_TOKEN) throw fail(503, 'admin_disabled');
  const supplied = request.headers.get('x-admin-token') ?? '';
  if (!safeEqual(supplied, env.HH_ADMIN_TOKEN)) throw fail(401, 'unauthorized');
}

/** Forward a streaming (SSE) request to a Room and tie the response's lifetime to
 * the client: when the client disconnects, request.signal aborts (needs the
 * enable_request_signal compat flag) and pipeTo cancels the Room's response body,
 * which ends the Room-side stream and releases its presence. A bare pass-through
 * does not reliably propagate a client disconnect to the Durable Object. */
async function forwardStream(stub: DurableObjectStub<Room>, request: Request): Promise<Response> {
  console.log('DBG stream open');
  request.signal.addEventListener('abort', () => console.log('DBG worker abort'));
  const res = await stub.fetch(request);
  if (!res.body || !(res.headers.get('content-type') ?? '').startsWith('text/event-stream')) return res;
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  res.body.pipeTo(writable, { signal: request.signal }).catch(() => {});
  return new Response(readable, { status: res.status, headers: res.headers });
}

const room = (env: Env, pairingId: string) => env.ROOM.get(env.ROOM.idFromName(pairingId));
const directory = (env: Env) => env.DIRECTORY.get(env.DIRECTORY.idFromName(DIRECTORY_NAME));
const reply = (r: Reply, headers: Record<string, string> = {}) => json(r.status, r.body, headers);

const VIEWER_HEADERS = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };

// Routes whose peer Bearer token names the room (its first 26 chars).
const TOKEN_ROUTES: Array<[RegExp, string[]]> = [
  [/^\/v1\/me$/, ['GET']],
  [/^\/v1\/me\/mode$/, ['PUT']],
  [/^\/v1\/me\/delivery$/, ['PUT']],
  [/^\/v1\/me\/pairing$/, ['DELETE']],
  [/^\/v1\/messages$/, ['GET', 'POST']],
  [/^\/v1\/messages\/wait$/, ['GET']],
  [/^\/v1\/messages\/[^/]+\/status$/, ['POST']],
  [/^\/v1\/questions$/, ['GET']],
  [/^\/v1\/stream$/, ['GET']],
  [/^\/v1\/ws$/, ['GET']],
];

async function relay(request: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  const method = request.method;
  let m: RegExpExecArray | null;

  if (path === '/healthz') return method === 'GET' ? json(200, { ok: true }) : json(405, { detail: 'Method Not Allowed' });

  if (path === '/v1/pairings' || path === '/v1/pairings/join') {
    if (method !== 'POST') return json(405, { detail: 'Method Not Allowed' });
    const body = await readJson(request);
    const ip = clientIp(request);
    const r = path === '/v1/pairings' ? await directory(env).createPairing(ip, body) : await directory(env).joinPairing(ip, body);
    return reply(r);
  }

  for (const [re, methods] of TOKEN_ROUTES) {
    if (!re.test(path)) continue;
    if (!methods.includes(method)) return json(405, { detail: 'Method Not Allowed' });
    const token = bearerToken(request);
    const pid = token ? pairingIdOfToken(token) : null;
    if (!pid) throw fail(401, 'unauthorized');
    if (path === '/v1/stream') return await forwardStream(room(env, pid), request);
    return await room(env, pid).fetch(request);
  }

  if ((m = /^\/v1\/rooms\/([^/]+)\/stream$/.exec(path))) {
    if (method !== 'GET') return json(405, { detail: 'Method Not Allowed' });
    // No such room (or a malformed id) is indistinguishable from a bad token.
    if (!isUlid(m[1]!)) throw fail(403, 'bad_view_token');
    return await forwardStream(room(env, m[1]!), request);
  }

  if ((m = /^\/v1\/rooms\/([^/]+)\/peers\/([^/]+)\/(send|mode)$/.exec(path))) {
    if (method !== (m[3] === 'send' ? 'POST' : 'PUT')) return json(405, { detail: 'Method Not Allowed' });
    requireAdmin(request, env);
    if (!isUlid(m[1]!)) throw fail(404, 'peer_not_found');
    return await room(env, m[1]!).fetch(request);
  }

  if ((m = /^\/v1\/admin\/pairings\/([^/]+)$/.exec(path))) {
    if (method !== 'DELETE') return json(405, { detail: 'Method Not Allowed' });
    requireAdmin(request, env);
    if (!isUlid(m[1]!)) throw fail(404, 'pairing_not_found');
    return reply(await room(env, m[1]!).adminDelete());
  }

  if ((m = /^\/v1\/admin\/peers\/([^/]+)$/.exec(path))) {
    if (method !== 'DELETE') return json(405, { detail: 'Method Not Allowed' });
    requireAdmin(request, env);
    const pid = pairingIdOfPeerId(decodeURIComponent(m[1]!));
    if (!pid) throw fail(404, 'peer_not_found');
    return reply(await room(env, pid).adminRemovePeer(decodeURIComponent(m[1]!)));
  }
  return null;
}

// --- viewer API (port of frontend/view.py) ---------------------------------------

function viewToken(request: Request, url: URL): string {
  return request.headers.get('x-view-token') || url.searchParams.get('as') || '';
}

async function viewer(request: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  const method = request.method;
  const h = VIEWER_HEADERS;
  let m: RegExpExecArray | null;

  if (path === '/api/state' && method === 'GET') return reply({ status: 200, body: await directory(env).state() }, h);
  if (path === '/api/config' && method === 'GET') {
    return json(200, { relay_url: env.HH_PUBLIC_RELAY_URL || url.origin }, h);
  }
  if ((m = /^\/api\/room\/([^/]+)\/(whoami|state)$/.exec(path)) && method === 'GET') {
    if (!ID_RE.test(m[1]!)) return json(400, { error: 'bad_id' }, h);
    const token = viewToken(request, url);
    if (!isUlid(m[1]!) || !token) return json(403, { error: 'bad_view_token' }, h);
    const stub = room(env, m[1]!);
    if (m[2] === 'state') return reply(await stub.viewerState(token), h);
    // The token was checked by the room; only then add the pair code, so a
    // member can invite others from the room page.
    const who = (await stub.viewerWhoami(token)) as Reply;
    if (who.status === 200 && who.body && typeof who.body === 'object') {
      const code = await directory(env).codeOf(m[1]!);
      if (code) return reply({ ...who, body: { ...who.body, code } }, h);
    }
    return reply(who, h);
  }
  if ((m = /^\/api\/room\/([^/]+)\/(send|mode|sendto)$/.exec(path)) && method === 'POST') {
    if (!ID_RE.test(m[1]!)) return json(400, { error: 'bad_id' }, h);
    const declared = request.headers.get('content-length');
    if (declared !== null && !/^\d+$/.test(declared)) return json(400, { error: 'bad_content_length' }, h);
    let payload: unknown;
    try {
      const text = await readBodyLimited(request, VIEWER_MAX_BODY);
      payload = JSON.parse(text || '{}');
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new Error('not an object');
    } catch (e) {
      // Over the viewer's 64 KiB cap behaves like Python's truncated read: invalid JSON.
      void (e instanceof HttpError);
      return json(400, { error: 'schema_invalid' }, h);
    }
    const body = payload as Record<string, unknown>;
    const token = viewToken(request, url);
    if (token) body.as = token;
    const as = String(body.as ?? '');
    if (!isUlid(m[1]!) || !as) return json(403, { error: 'bad_view_token' }, h);
    const stub = room(env, m[1]!);
    const adminEnabled = !!env.HH_ADMIN_TOKEN;
    const out =
      m[2] === 'mode'
        ? await stub.viewerMode(as, body, adminEnabled)
        : m[2] === 'sendto'
          ? await stub.viewerSendTo(as, body, adminEnabled)
          : await stub.viewerSend(as, body, adminEnabled);
    return reply(out, h);
  }
  if ((m = /^\/api\/admin\/(pairings|peers)\/([^/]+)$/.exec(path)) && method === 'DELETE') {
    // Open by the operator's choice, as in view.py: the viewer forwards to the
    // relay's admin routes attaching the admin token itself.
    if (!env.HH_ADMIN_TOKEN) return json(503, { error: 'admin_disabled' }, h);
    const id = decodeURIComponent(m[2]!);
    if (!ID_RE.test(id)) return json(400, { error: 'bad_id' }, h);
    let r: Reply;
    if (m[1] === 'pairings') {
      r = isUlid(id) ? await room(env, id).adminDelete() : { status: 404, body: null };
    } else {
      const pid = pairingIdOfPeerId(id);
      r = pid ? await room(env, pid).adminRemovePeer(id) : { status: 404, body: null };
    }
    if (r.status === 204) return new Response(null, { status: 204, headers: h });
    return json(r.status, { error: 'relay_rejected', status: r.status }, h);
  }
  return null;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      const declared = request.headers.get('content-length');
      if (declared !== null && /^\d+$/.test(declared) && Number(declared) > MAX_BODY_BYTES) {
        throw fail(413, 'payload_too_large');
      }
      if (url.pathname.startsWith('/api/')) {
        return (await viewer(request, env, url)) ?? json(404, { detail: 'Not Found' }, VIEWER_HEADERS);
      }
      if (url.pathname === '/healthz' || url.pathname.startsWith('/v1/')) {
        const version = clientVersion(request);
        const old = tooOld(version, env);
        if (old && url.pathname !== '/healthz') return json(426, old);
        const res = (await relay(request, env, url)) ?? json(404, { detail: 'Not Found' });
        return withUpdateHint(res, version, env);
      }
      // Everything else is the room viewer app (SPA fallback by Workers assets).
      const res = await env.ASSETS.fetch(request);
      const out = new Response(res.body, res);
      out.headers.set('referrer-policy', 'no-referrer');
      if ((out.headers.get('content-type') ?? '').includes('text/html')) out.headers.set('cache-control', 'no-store');
      return out;
    } catch (e) {
      return errorResponse(e);
    }
  },
} satisfies ExportedHandler<Env>;

void envNumber;
