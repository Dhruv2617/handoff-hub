import type { Message, Mode, SendInput } from './schema.js';
import { noteRelayHeaders, versionHeaders } from './update-notice.js';

export class RelayError extends Error {
  constructor(
    public status: number,
    public code: string,
    public body: unknown
  ) {
    super(code);
    this.name = 'RelayError';
  }
}

export type PeerPublic = {
  id: string;
  name: string;
  role: string;
  prefix: string;
  mode: Mode;
};

export type MeResponse = {
  peer: PeerPublic;
  partner: PeerPublic | null;
  partner_online: boolean;
  peers: PeerPublic[];
  online: string[];
};

function assertSecureUrl(url: string): void {
  const parsed = new URL(url);
  const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !isLocal) {
    throw new Error('insecure_url');
  }
}

const REQUEST_TIMEOUT_MS = 30000;
const STREAM_IDLE_MS = 60000;
const WS_OPEN_TIMEOUT_MS = 10000;
const WS_PING_MS = 25000;
const WS_IDLE_MS = 70000;
const WS_RETRY_AFTER_MS = 10 * 60 * 1000;
const HTTP_WAIT_CHUNK_S = 60;

/** The slice of the WebSocket API used here (Node 22+ has a global one). */
type WsLike = {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (ev: any) => void): void;
};
type WsCtor = new (url: string, opts?: { headers?: Record<string, string> }) => WsLike;

function wsCtor(): WsCtor | null {
  if (process.env.HANDOFF_HUB_NO_WS === '1') return null;
  const c = (globalThis as { WebSocket?: unknown }).WebSocket;
  return typeof c === 'function' ? (c as WsCtor) : null;
}

// Relay URLs where a WebSocket could not be opened (a proxy that blocks
// upgrades, an older relay without /v1/ws): use SSE / long-poll there for a
// while, then try again.
const wsBlockedUntil = new Map<string, number>();

export class RelayClient {
  private readonly baseUrl: string;
  private token: string | undefined;

  constructor(url: string, token?: string) {
    assertSecureUrl(url);
    this.baseUrl = url.replace(/\/+$/, '');
    this.token = token;
  }

  setToken(token: string): void {
    this.token = token;
  }

  private async request<T>(
    method: string,
    pathname: string,
    opts: { query?: Record<string, string | number | undefined>; body?: unknown; auth?: boolean; timeoutMs?: number } = {}
  ): Promise<T> {
    const url = new URL(this.baseUrl + pathname);
    if (opts.query) {
      for (const [key, value] of Object.entries(opts.query)) {
        if (value !== undefined) {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const headers: Record<string, string> = { ...versionHeaders() };
    if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    if (opts.auth !== false && this.token) {
      headers['authorization'] = `Bearer ${this.token}`;
    }

    const res = await fetch(url, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });

    noteRelayHeaders(res.headers);
    if (!res.ok) {
      let body: unknown = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      const code =
        body && typeof body === 'object' && 'error' in body ? String((body as { error: unknown }).error) : 'unknown';
      throw new RelayError(res.status, code, body);
    }

    if (res.status === 204) {
      return undefined as T;
    }
    return (await res.json()) as T;
  }

  async createPairing(
    name: string,
    role: string
  ): Promise<{
    pairing_id: string;
    code: string;
    expires_at: number;
    peer_id: string;
    peer_token: string;
    prefix: string;
    view_token: string;
  }> {
    return this.request('POST', '/v1/pairings', { body: { name, role }, auth: false });
  }

  async joinPairing(
    code: string,
    name: string,
    role: string
  ): Promise<{
    pairing_id: string;
    peer_id: string;
    peer_token: string;
    prefix: string;
    view_token: string;
    last_seq: number;
    partner: { id: string; name: string; role: string; prefix: string };
    peers: { id: string; name: string; role: string; prefix: string }[];
  }> {
    return this.request('POST', '/v1/pairings/join', { body: { code, name, role }, auth: false });
  }

  async me(): Promise<MeResponse> {
    return this.request('GET', '/v1/me');
  }

  async setMode(mode: Mode): Promise<void> {
    await this.request('PUT', '/v1/me/mode', { body: { mode } });
  }

  async setDelivery(delivery: 'channel' | 'poll'): Promise<void> {
    // Best-effort: a human watching the viewer benefits from this, but it
    // must never block or fail pairing/delivery itself.
    try {
      await this.request('PUT', '/v1/me/delivery', { body: { delivery } });
    } catch {
      // Ignore: purely informational.
    }
  }

  async send(input: SendInput): Promise<Message> {
    return this.request('POST', '/v1/messages', { body: input });
  }

  async list(afterSeq = 0, limit = 100, includeOwn = false): Promise<Message[]> {
    return this.request('GET', '/v1/messages', {
      query: { after_seq: afterSeq, limit, ...(includeOwn ? { include_own: 'true' } : {}) },
    });
  }

  /** True when a WebSocket can be tried for this relay right now. */
  socketUsable(): boolean {
    return wsCtor() !== null && Date.now() >= (wsBlockedUntil.get(this.baseUrl) ?? 0);
  }

  private blockSocket(): void {
    wsBlockedUntil.set(this.baseUrl, Date.now() + WS_RETRY_AFTER_MS);
  }

  /** Open /v1/ws (token in the Authorization header, never the URL). Resolves
   * with the open socket, or null if it could not be established. */
  private openSocket(mode: 'channel' | 'hook', afterSeq: number): Promise<WsLike | null> {
    const Ctor = wsCtor();
    if (!Ctor || !this.token) return Promise.resolve(null);
    const url = new URL(this.baseUrl + '/v1/ws');
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('mode', mode);
    url.searchParams.set('after_seq', String(afterSeq));
    return new Promise((resolve) => {
      let ws: WsLike;
      let settled = false;
      const done = (v: WsLike | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (v === null) {
          try {
            ws?.close();
          } catch {
            // never opened
          }
        }
        resolve(v);
      };
      const timer = setTimeout(() => done(null), WS_OPEN_TIMEOUT_MS);
      try {
        ws = new Ctor(url.toString(), { headers: { authorization: `Bearer ${this.token}`, ...versionHeaders() } });
      } catch {
        done(null);
        return;
      }
      ws.addEventListener('open', () => done(ws));
      ws.addEventListener('error', () => done(null));
      ws.addEventListener('close', () => done(null));
    });
  }

  /**
   * Hook-style wait over a WebSocket: the relay can hibernate while this
   * waits. Resolves with the messages, [] on timeout / roster change /
   * interrupt, throws RelayError(401) when the membership is gone. Returns
   * null if the socket was unusable or dropped early (caller falls back to HTTP).
   */
  private async waitSocket(afterSeq: number, timeout: number, interrupt?: () => boolean): Promise<Message[] | null> {
    const ws = await this.openSocket('hook', afterSeq);
    if (!ws) {
      this.blockSocket();
      return null;
    }
    return new Promise<Message[] | null>((resolve, reject) => {
      let finished = false;
      let lastRx = Date.now();
      const finish = (fn: () => void): void => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        clearInterval(ticker);
        try {
          ws.close(1000, 'done');
        } catch {
          // already closed
        }
        fn();
      };
      const deadline = setTimeout(() => finish(() => resolve([])), timeout * 1000);
      let sinceInterruptCheck = 0;
      const ticker = setInterval(() => {
        sinceInterruptCheck += 1;
        if (interrupt?.()) return finish(() => resolve([]));
        if (Date.now() - lastRx > WS_IDLE_MS) {
          this.blockSocket();
          return finish(() => resolve(null));
        }
        if (sinceInterruptCheck % 5 === 0) {
          try {
            ws.send('ping');
          } catch {
            // the close handler reports it
          }
        }
      }, 5000);
      ws.addEventListener('message', (ev: { data: unknown }) => {
        lastRx = Date.now();
        if (typeof ev.data !== 'string' || ev.data === 'pong') return;
        let f: { t?: string; messages?: Message[] };
        try {
          f = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (f.t === 'messages' && Array.isArray(f.messages)) finish(() => resolve(f.messages!));
        else if (f.t === 'wake') finish(() => resolve([]));
        else if (f.t === 'unauthorized') finish(() => reject(new RelayError(401, 'unauthorized', null)));
      });
      const dropped = (): void => finish(() => resolve(null));
      ws.addEventListener('close', dropped);
      ws.addEventListener('error', dropped);
    });
  }

  async wait(afterSeq = 0, timeout = 30, interrupt?: () => boolean): Promise<Message[]> {
    if (timeout >= 5 && this.socketUsable()) {
      const started = Date.now();
      const viaSocket = await this.waitSocket(afterSeq, timeout, interrupt);
      if (viaSocket !== null) return viaSocket;
      // The socket was unusable: finish the remaining time over plain HTTP.
      timeout = Math.max(0, timeout - Math.floor((Date.now() - started) / 1000));
    }
    // Long-poll in chunks: one long request is easily cut by a proxy or timeout.
    timeout = Math.min(timeout, HTTP_WAIT_CHUNK_S);
    return this.request('GET', '/v1/messages/wait', { query: { after_seq: afterSeq, timeout },
      timeoutMs: timeout * 1000 + 15000,
    });
  }

  async setStatus(msgId: string, status: 'accepted' | 'rejected', reason?: string): Promise<void> {
    await this.request('POST', `/v1/messages/${encodeURIComponent(msgId)}/status`, {
      body: { status, reason },
    });
  }

  async questions(featureId?: string): Promise<unknown[]> {
    return this.request('GET', '/v1/questions', { query: { feature_id: featureId } });
  }

  async unpair(): Promise<void> {
    await this.request('DELETE', '/v1/me/pairing');
  }

  /**
   * Subscribes to the SSE stream at /v1/stream, reconnecting with backoff
   * between 1s and 30s and resuming via Last-Event-ID on reconnect. The
   * resume point only advances once onMessage has succeeded, so a message
   * whose handling throws is redelivered after a reconnect. A stream silent
   * for 60s (heartbeats included) is dropped and reconnected; 401/404 mean the
   * membership is gone, so onUnpaired fires and retrying stops.
   */
  stream(
    afterSeq: number,
    onMessage: (m: Message) => void | Promise<void>,
    onUnpaired: () => void,
    onPaired?: (p: PeerPublic) => void,
    onLeft?: (peerId: string) => void,
    onOpen?: () => void
  ): { close(): void } {
    let closed = false;
    let backoffMs = 1000;
    const maxBackoffMs = 30000;
    let lastEventId: string | undefined = afterSeq > 0 ? String(afterSeq) : undefined;
    let abortController: AbortController | null = null;

    let socket: WsLike | null = null;

    // One WebSocket session (the relay can hibernate while it is open). Returns
    // 'unusable' if it could not be opened (use SSE instead), else 'dropped'.
    const connectSocket = async (): Promise<'unusable' | 'dropped'> => {
      const ws = await this.openSocket('channel', lastEventId ? Number(lastEventId) : afterSeq);
      if (!ws) return 'unusable';
      if (closed) {
        ws.close(1000, 'closed');
        return 'dropped';
      }
      socket = ws;
      onOpen?.();
      return new Promise<'dropped'>((resolve) => {
        let lastRx = Date.now();
        const openedAt = Date.now();
        // Frames are handled strictly in order; the resume point only advances
        // after onMessage succeeded (a throw drops the socket and re-delivers).
        let chain: Promise<void> = Promise.resolve();
        let ended = false;
        const end = (): void => {
          if (ended) return;
          ended = true;
          clearInterval(ticker);
          if (Date.now() - openedAt > 10000) backoffMs = 1000; // a healthy session: reconnect fast
          try {
            ws.close(1000, 'bye');
          } catch {
            // already closed
          }
          socket = null;
          resolve('dropped');
        };
        const ticker = setInterval(() => {
          if (Date.now() - lastRx > WS_IDLE_MS) return end();
          try {
            ws.send('ping');
          } catch {
            // the close handler reports it
          }
        }, WS_PING_MS);
        ws.addEventListener('message', (ev: { data: unknown }) => {
          lastRx = Date.now();
          if (typeof ev.data !== 'string' || ev.data === 'pong') return;
          const raw = ev.data;
          chain = chain.then(async () => {
            if (closed || ended) return;
            let f: { t?: string; message?: Message; peer?: PeerPublic; id?: string };
            try {
              f = JSON.parse(raw);
            } catch {
              return;
            }
            if (f.t === 'message' && f.message) {
              await onMessage(f.message);
              lastEventId = String(f.message.seq);
            } else if (f.t === 'paired' && f.peer) {
              onPaired?.(f.peer);
            } else if (f.t === 'left' && typeof f.id === 'string') {
              onLeft?.(f.id);
            } else if (f.t === 'unpaired') {
              onUnpaired();
            }
          }).catch(() => end());
        });
        ws.addEventListener('close', end);
        ws.addEventListener('error', end);
      });
    };

    const connect = async (): Promise<void> => {
      if (closed) return;
      if (this.socketUsable()) {
        const r = await connectSocket();
        if (closed) return;
        if (r === 'dropped') {
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
          void connect();
          return;
        }
        // Could not open one: SSE for the next while.
        this.blockSocket();
      }
      const controller = new AbortController();
      abortController = controller;
      const url = new URL(this.baseUrl + '/v1/stream');
      if (!lastEventId) {
        url.searchParams.set('after_seq', String(afterSeq));
      }
      const headers: Record<string, string> = { accept: 'text/event-stream', ...versionHeaders() };
      if (this.token) {
        headers['authorization'] = `Bearer ${this.token}`;
      }
      if (lastEventId) {
        headers['last-event-id'] = lastEventId;
      }

      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const armIdle = (): void => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => controller.abort(), STREAM_IDLE_MS);
      };

      try {
        armIdle();
        const res = await fetch(url, { headers, signal: controller.signal });
        noteRelayHeaders(res.headers);
        if (res.status === 401 || res.status === 404) {
          closed = true;
          onUnpaired();
          return;
        }
        if (!res.ok || !res.body) {
          throw new Error(`stream_failed:${res.status}`);
        }
        onOpen?.();

        const reader = res.body.getReader();
        const aborted = new Promise<never>((_, reject) => {
          controller.signal.addEventListener('abort', () => reject(new Error('stream_aborted')), { once: true });
        });
        aborted.catch(() => {});
        const decoder = new TextDecoder();
        let buffer = '';

        let eventName = 'message';
        let dataLines: string[] = [];

        const dispatch = async (): Promise<void> => {
          // close() may land while earlier events of this chunk are handled:
          // nothing buffered after that point is dispatched.
          if (closed) return;
          if (dataLines.length === 0) {
            eventName = 'message';
            return;
          }
          const data = dataLines.join('\n');
          const name = eventName;
          eventName = 'message';
          dataLines = [];
          if (name === 'unpaired') {
            onUnpaired();
          } else if (name === 'paired') {
            if (onPaired && data.length > 0) {
              onPaired(JSON.parse(data) as PeerPublic);
            }
          } else if (name === 'left') {
            if (onLeft && data.length > 0) {
              onLeft(data);
            }
          } else if (name === 'message' && data.length > 0) {
            const parsed = JSON.parse(data) as Message;
            await onMessage(parsed);
            lastEventId = String(parsed.seq);
          }
        };

        while (!closed) {
          const { value, done } = await Promise.race([reader.read(), aborted]);
          if (done) break;
          armIdle();
          backoffMs = 1000;
          buffer += decoder.decode(value, { stream: true });

          let newlineIndex: number;
          while (!closed && (newlineIndex = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
            buffer = buffer.slice(newlineIndex + 1);

            if (line === '') {
              await dispatch();
              continue;
            }
            if (line.startsWith(':')) {
              continue; // comment/heartbeat
            }
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            } else if (line.startsWith('id:')) {
              if (eventName !== 'message') {
                lastEventId = line.slice(3).trim();
              }
            }
          }
        }
      } catch {
        // Fall through to reconnect below unless closed/aborted deliberately.
      } finally {
        clearTimeout(idleTimer);
        controller.abort();
      }

      if (closed) return;
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
      backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
      void connect();
    };

    void connect();

    return {
      close(): void {
        closed = true;
        abortController?.abort();
        try {
          (socket as WsLike | null)?.close(1000, 'closed');
        } catch {
          // already closed
        }
      },
    };
  }
}
