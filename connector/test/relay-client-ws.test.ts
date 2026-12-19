import { afterEach, describe, expect, test, vi } from 'vitest';
import { RelayClient, RelayError } from '../src/relay-client.js';

// The WebSocket block list is per base URL and process-wide: every test uses
// its own port so one test's fallback does not leak into another.
let port = 9100;
const nextUrl = (): string => `http://localhost:${port++}`;

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.HANDOFF_HUB_NO_WS;
});

type Listener = (ev: any) => void;

/** A scriptable stand-in for the global WebSocket. */
class FakeWs {
  static instances: FakeWs[] = [];
  static mode: 'open' | 'fail' = 'open';
  static onOpen: ((ws: FakeWs) => void) | null = null;
  readyState = 0;
  sent: string[] = [];
  closedWith: number | undefined;
  private listeners = new Map<string, Listener[]>();
  constructor(
    readonly url: string,
    readonly opts?: { headers?: Record<string, string> }
  ) {
    FakeWs.instances.push(this);
    setTimeout(() => {
      if (FakeWs.mode === 'fail') {
        this.emit('error', {});
        this.emit('close', {});
        return;
      }
      this.readyState = 1;
      this.emit('open', {});
      setTimeout(() => FakeWs.onOpen?.(this), 0);
    }, 0);
  }
  addEventListener(type: string, l: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), l]);
  }
  emit(type: string, ev: unknown): void {
    for (const l of this.listeners.get(type) ?? []) l(ev);
  }
  frame(f: unknown): void {
    this.emit('message', { data: JSON.stringify(f) });
  }
  send(d: string): void {
    this.sent.push(d);
  }
  close(code?: number): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closedWith = code;
    this.emit('close', {});
  }
}

const msg = (seq: number, text = 't') => ({ seq, msg_id: `m${seq}`, text, from_peer: 'p', to_peer: 'q', type: 'update' });

function useFake(mode: 'open' | 'fail' = 'open'): void {
  FakeWs.instances = [];
  FakeWs.mode = mode;
  FakeWs.onOpen = null;
  vi.stubGlobal('WebSocket', FakeWs);
}

describe('RelayClient.wait over a WebSocket', () => {
  test('connects with the token in a header (not the URL) and returns the pushed messages', async () => {
    useFake();
    FakeWs.onOpen = (ws) => {
      ws.frame({ t: 'ready' });
      ws.frame({ t: 'messages', messages: [msg(7)] });
    };
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const out = await new RelayClient(nextUrl(), 'SECRET-TOKEN').wait(3, 600);
    expect(out.map((m) => m.seq)).toEqual([7]);
    const ws = FakeWs.instances[0]!;
    expect(ws.url).toMatch(/^ws:\/\/localhost:\d+\/v1\/ws\?mode=hook&after_seq=3$/);
    expect(ws.url).not.toContain('SECRET-TOKEN');
    expect(ws.opts?.headers?.authorization).toBe('Bearer SECRET-TOKEN');
    expect(ws.closedWith).toBe(1000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('a wake frame (roster change) resolves empty', async () => {
    useFake();
    FakeWs.onOpen = (ws) => ws.frame({ t: 'wake' });
    expect(await new RelayClient(nextUrl(), 't').wait(0, 600)).toEqual([]);
  });

  test('an unauthorized frame throws a 401 RelayError', async () => {
    useFake();
    FakeWs.onOpen = (ws) => ws.frame({ t: 'unauthorized' });
    await expect(new RelayClient(nextUrl(), 't').wait(0, 600)).rejects.toMatchObject({ status: 401 });
    await expect(new RelayClient(nextUrl(), 't').wait(0, 600)).rejects.toBeInstanceOf(RelayError);
  });

  test('the interrupt callback ends a long wait early', async () => {
    vi.useFakeTimers();
    try {
      useFake();
      const client = new RelayClient(nextUrl(), 't');
      let stop = false;
      const p = client.wait(0, 600, () => stop);
      await vi.advanceTimersByTimeAsync(10);
      stop = true;
      await vi.advanceTimersByTimeAsync(5000);
      expect(await p).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  test('falls back to HTTP /wait (chunked to 60 s) when the socket cannot open, and stays on HTTP afterwards', async () => {
    useFake('fail');
    const fetchMock = vi.fn(async () => new Response('[]', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new RelayClient(nextUrl(), 't');
    expect(client.socketUsable()).toBe(true);
    expect(await client.wait(5, 600)).toEqual([]);
    expect(String(fetchMock.mock.calls[0]![0])).toMatch(/\/v1\/messages\/wait\?after_seq=5&timeout=60$/);
    expect(client.socketUsable()).toBe(false);
    await client.wait(5, 600);
    expect(FakeWs.instances).toHaveLength(1); // no second attempt while blocked
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('a socket that drops before any frame falls back to HTTP for the rest', async () => {
    useFake();
    FakeWs.onOpen = (ws) => setTimeout(() => ws.close(1006), 0);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify([msg(9)]), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const out = await new RelayClient(nextUrl(), 't').wait(0, 600);
    expect(out.map((m) => m.seq)).toEqual([9]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('HANDOFF_HUB_NO_WS=1 never tries a socket', async () => {
    useFake();
    process.env.HANDOFF_HUB_NO_WS = '1';
    const fetchMock = vi.fn(async () => new Response('[]', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new RelayClient(nextUrl(), 't');
    expect(client.socketUsable()).toBe(false);
    await client.wait(0, 30);
    expect(FakeWs.instances).toHaveLength(0);
  });

  test('no WebSocket in the runtime: HTTP', async () => {
    vi.stubGlobal('WebSocket', undefined);
    const fetchMock = vi.fn(async () => new Response('[]', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new RelayClient(nextUrl(), 't');
    expect(client.socketUsable()).toBe(false);
    expect(await client.wait(0, 30)).toEqual([]);
  });
});

describe('RelayClient.stream over a WebSocket', () => {
  test('delivers messages in order, paired and left events, and unpaired', async () => {
    useFake();
    const url = nextUrl();
    FakeWs.onOpen = (ws) => {
      ws.frame({ t: 'ready' });
      ws.frame({ t: 'message', message: msg(1, 'a') });
      ws.frame({ t: 'paired', peer: { id: 'P2', name: 'M', role: 'r', prefix: 'M', mode: 'manual' } });
      ws.frame({ t: 'message', message: msg(2, 'b') });
      ws.frame({ t: 'left', id: 'P2' });
      ws.frame({ t: 'unpaired' });
    };
    const seen: string[] = [];
    let opened = 0;
    await new Promise<void>((resolve) => {
      const h = new RelayClient(url, 't').stream(
        0,
        async (m) => {
          await new Promise((r) => setTimeout(r, 5)); // slow handler: order must hold
          seen.push(`m:${m.text}`);
        },
        () => {
          seen.push('unpaired');
          setTimeout(() => {
            h.close();
            resolve();
          }, 20);
        },
        (p) => void seen.push(`paired:${p.id}`),
        (id) => void seen.push(`left:${id}`),
        () => void opened++
      );
    });
    expect(seen).toEqual(['m:a', 'paired:P2', 'm:b', 'left:P2', 'unpaired']);
    expect(opened).toBeGreaterThanOrEqual(1);
    expect(FakeWs.instances[0]!.url).toContain('mode=channel&after_seq=0');
  });

  test('reconnects after a drop and resumes from the last delivered seq', async () => {
    useFake();
    const url = nextUrl();
    let n = 0;
    FakeWs.onOpen = (ws) => {
      n++;
      if (n === 1) {
        ws.frame({ t: 'message', message: msg(5) });
        setTimeout(() => ws.close(1006), 20);
      }
    };
    const got: number[] = [];
    const h = new RelayClient(url, 't').stream(0, (m) => void got.push(m.seq), () => {});
    await vi.waitFor(() => expect(FakeWs.instances.length).toBeGreaterThanOrEqual(2), { timeout: 4000 });
    h.close();
    expect(got).toEqual([5]);
    expect(FakeWs.instances[1]!.url).toContain('after_seq=5');
  });

  test('falls back to SSE when the socket cannot open', async () => {
    useFake('fail');
    const sse = new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('event: left\nid: 3\ndata: PEER9\n\n'));
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    );
    const fetchMock = vi.fn(async () => sse);
    vi.stubGlobal('fetch', fetchMock);
    const client = new RelayClient(nextUrl(), 't');
    const left = await new Promise<string>((resolve) => {
      const h = client.stream(0, () => {}, () => {}, undefined, (id) => {
        h.close();
        resolve(id);
      });
    });
    expect(left).toBe('PEER9');
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/v1/stream');
    expect(client.socketUsable()).toBe(false);
  });

  test('close() closes the open socket', async () => {
    useFake();
    const h = new RelayClient(nextUrl(), 't').stream(0, () => {}, () => {});
    await vi.waitFor(() => expect(FakeWs.instances[0]?.readyState).toBe(1));
    h.close();
    expect(FakeWs.instances[0]!.readyState).toBe(3);
  });
});
