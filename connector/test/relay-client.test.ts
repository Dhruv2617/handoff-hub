import { afterEach, describe, expect, test, vi } from 'vitest';
import { RelayClient } from '../src/relay-client.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function sseResponse(body: string): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      // Leave open like a real SSE stream; the test closes the client.
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('RelayClient.stream', () => {
  test('an SSE left event invokes onLeft with the peer id', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse('event: left\nid: 3\ndata: PEER42\n\n')));
    const client = new RelayClient('http://localhost:8787', 'tok');
    const left = await new Promise<string>((resolve) => {
      const handle = client.stream(
        0,
        () => {},
        () => {},
        undefined,
        (peerId) => {
          handle.close();
          resolve(peerId);
        }
      );
    });
    expect(left).toBe('PEER42');
  });

  test('a paired event still invokes onPaired', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse(
          'event: paired\ndata: {"id":"P2","name":"M","role":"x","prefix":"M","mode":"manual"}\n\n'
        )
      )
    );
    const client = new RelayClient('http://localhost:8787', 'tok');
    const peer = await new Promise<{ id: string }>((resolve) => {
      const handle = client.stream(
        0,
        () => {},
        () => {},
        (p) => {
          handle.close();
          resolve(p);
        }
      );
    });
    expect(peer.id).toBe('P2');
  });
});
