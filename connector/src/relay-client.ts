import type { Message, Mode, SendInput } from './schema.js';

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

    const headers: Record<string, string> = {};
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

  async wait(afterSeq = 0, timeout = 30): Promise<Message[]> {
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

    const connect = async (): Promise<void> => {
      if (closed) return;
      const controller = new AbortController();
      abortController = controller;
      const url = new URL(this.baseUrl + '/v1/stream');
      if (!lastEventId) {
        url.searchParams.set('after_seq', String(afterSeq));
      }
      const headers: Record<string, string> = { accept: 'text/event-stream' };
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
      },
    };
  }
}
