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
    opts: { query?: Record<string, string | number | undefined>; body?: unknown; auth?: boolean } = {}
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

  async list(afterSeq = 0, limit = 100): Promise<Message[]> {
    return this.request('GET', '/v1/messages', { query: { after_seq: afterSeq, limit } });
  }

  async wait(afterSeq = 0, timeout = 30): Promise<Message[]> {
    return this.request('GET', '/v1/messages/wait', { query: { after_seq: afterSeq, timeout } });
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
   * between 1s and 30s and resuming via Last-Event-ID on reconnect.
   */
  stream(
    afterSeq: number,
    onMessage: (m: Message) => void,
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
      abortController = new AbortController();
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

      try {
        const res = await fetch(url, { headers, signal: abortController.signal });
        if (!res.ok || !res.body) {
          throw new Error(`stream_failed:${res.status}`);
        }
        backoffMs = 1000;
        onOpen?.();

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        let eventName = 'message';
        let dataLines: string[] = [];

        const dispatch = () => {
          if (dataLines.length === 0) {
            eventName = 'message';
            return;
          }
          const data = dataLines.join('\n');
          if (eventName === 'unpaired') {
            onUnpaired();
          } else if (eventName === 'paired') {
            if (onPaired && data.length > 0) {
              onPaired(JSON.parse(data) as PeerPublic);
            }
          } else if (eventName === 'left') {
            if (onLeft && data.length > 0) {
              onLeft(data);
            }
          } else if (eventName === 'message' && data.length > 0) {
            const parsed = JSON.parse(data) as Message;
            lastEventId = String(parsed.seq);
            onMessage(parsed);
          }
          eventName = 'message';
          dataLines = [];
        };

        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let newlineIndex: number;
          while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
            buffer = buffer.slice(newlineIndex + 1);

            if (line === '') {
              dispatch();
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
              lastEventId = line.slice(3).trim();
            }
          }
        }
      } catch {
        // Fall through to reconnect below unless closed/aborted deliberately.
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
