import { beforeEach, describe, expect, test, vi } from 'vitest';
import { startChannel } from '../src/channel.js';
import { serverCapabilities } from '../src/server.js';
import type { Message } from '../src/schema.js';
import { RelayError } from '../src/relay-client.js';
import type { SessionState } from '../src/state.js';
import type { FormattedPush } from '../src/format.js';

function baseMessage(overrides: Partial<Message> = {}): Message {
  return {
    msg_id: 'm-default',
    pairing_id: 'p1',
    from_peer: 'peerB',
    to_peer: 'peerA',
    feature_id: 'f1',
    type: 'update',
    text: 'text',
    seq: 1,
    question_id: null,
    in_reply_to: null,
    ref_msg_id: null,
    wait: null,
    supersedes: null,
    status: 'delivered',
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

function baseState(overrides: Partial<SessionState> = {}): SessionState {
  return {
    relayUrl: 'http://localhost:8787',
    peerId: 'peerA',
    peerToken: 'tok',
    pairingId: 'p1',
    prefix: 'D',
    peers: { peerB: { name: 'Manish', role: 'backend' } },
    mode: 'auto',
    featureId: 'f1',
    lastSeenSeq: 0,
    pending: {},
    waits: [],
    ...overrides,
  };
}

// Flushes any microtask chains queued by the channel's fire-and-forget
// message handler (await setStatus / await push). setImmediate always runs
// after the current microtask queue is fully drained, so a single tick is
// enough regardless of how many awaits the handler chains.
function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

const id3 = 'm3';

describe('startChannel', () => {
  let st: SessionState;
  let pushed: FormattedPush[];
  let onMessageCb: (m: Message) => void;
  let onUnpairedCb: () => void;
  let onPairedCb: (p: { id: string; name: string; role: string }) => void;
  let onLeftCb: (id: string) => void;
  let onOpenCb: () => void;
  let seq: number;

  const fakeClient = {
    setStatus: vi.fn().mockResolvedValue(undefined),
    me: vi.fn().mockResolvedValue({ peers: [] }),
    stream: vi.fn(
      (
        _afterSeq: number,
        onMessage: (m: Message) => void,
        onUnpaired: () => void,
        onPaired?: (p: { id: string; name: string; role: string }) => void,
        onLeft?: (id: string) => void,
        onOpen?: () => void
      ) => {
      onMessageCb = onMessage;
      onUnpairedCb = onUnpaired;
      onPairedCb = onPaired!;
      onLeftCb = onLeft!;
      onOpenCb = onOpen!;
      return { close: vi.fn() };
      }
    ),
  };

  function m(overrides: Partial<Message> = {}): Message {
    seq += 1;
    return baseMessage({ msg_id: `m${overrides.seq ?? seq}`, seq: overrides.seq ?? seq, ...overrides });
  }

  function question(questionId: string): Message {
    return m({ type: 'question', question_id: questionId });
  }

  function reply(questionId: string): Message {
    // Matches the real backend shape (backend/src/hh_relay/schema.py's
    // Message / store.py's reply-construction): a reply's own question_id is
    // always null, and in_reply_to carries the id of the question it answers.
    return m({ type: 'reply', question_id: null, in_reply_to: questionId });
  }

  async function feed(messages: Message[]): Promise<void> {
    for (const message of messages) {
      onMessageCb(message);
      await tick();
    }
  }

  beforeEach(() => {
    seq = 0;
    pushed = [];
    st = baseState();
    fakeClient.setStatus.mockClear();
    fakeClient.stream.mockClear();
    startChannel({
      client: fakeClient as any,
      getState: () => st,
      save: (s) => {
        st = s;
      },
      push: async (p) => {
        pushed.push(p);
      },
    });
  });

  test('restart does not re-push seen messages', async () => {
    st.lastSeenSeq = 2;
    await feed([m({ seq: 1 }), m({ seq: 2 }), m({ seq: 3 })]);
    expect(pushed.map((p) => p.meta.msg_id)).toEqual([id3]);
  });

  test('reconnect duplicates are dropped', async () => {
    await feed([m({ seq: 1 }), m({ seq: 2 }), m({ seq: 2 }), m({ seq: 3 })]);
    expect(pushed.length).toBe(3);
  });

  test('wait_for all resumes only when every id answered', async () => {
    st.waits = [{ ids: ['D-Q1', 'D-Q3'], mode: 'all' }];

    await feed([reply('D-Q1')]);
    expect(pushed.at(-1)!.meta.resume).toBeUndefined();

    await feed([reply('D-Q3')]);
    expect(pushed.at(-1)!.meta.resume).toBe('true');
    expect(st.waits).toEqual([]);
  });

  test('new question still pushed while waiting', async () => {
    st.waits = [{ ids: ['D-Q1'], mode: 'all' }];
    await feed([question('M-Q2')]);
    expect(pushed.at(-1)!.meta.question_id).toBe('M-Q2');
  });

  test('wait_for any resumes on the first matching reply', async () => {
    st.waits = [{ ids: ['D-Q1', 'D-Q2'], mode: 'any' }];
    await feed([reply('D-Q1')]);
    expect(pushed.at(-1)!.meta.resume).toBe('true');
    expect(st.waits).toEqual([]);
  });

  test('manual mode queues a handoff as pending instead of auto-accepting', async () => {
    st.mode = 'manual';
    await feed([m({ type: 'handoff' })]);
    expect(fakeClient.setStatus).not.toHaveBeenCalled();
    expect(Object.keys(st.pending)).toEqual(['m1']);
  });

  test('manual mode auto-accepts an update (no gate needed for non-actionable types)', async () => {
    st.mode = 'manual';
    await feed([m({ type: 'update' })]);
    expect(fakeClient.setStatus).toHaveBeenCalledWith('m1', 'accepted', undefined);
    expect(st.pending).toEqual({});
  });

  test('auto mode marks the message accepted on the relay', async () => {
    await feed([m()]);
    expect(fakeClient.setStatus).toHaveBeenCalledWith('m1', 'accepted', undefined);
  });

  test('onPaired adds the peer to state.peers', () => {
    onPairedCb({ id: 'peerC', name: 'Priya', role: 'design' });
    expect(st.peers.peerC).toEqual({ name: 'Priya', role: 'design' });
    expect(st.peers.peerB).toBeDefined();
  });

  test('a member leaving an open room pushes the disconnected picture once', async () => {
    onLeftCb('peerB');
    onLeftCb('peerB');
    await tick();
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.content).toContain('Disconnected from Manish. The room is still open.');
    expect(st.peers.peerB).toBeUndefined();
  });

  test('a new member pushes the connected picture once; a rename does not', async () => {
    st.name = 'Aman';
    onPairedCb({ id: 'peerC', name: 'Priya', role: 'design' });
    await tick();
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.content).toContain('Priya joined the room.');
    expect(pushed[0]!.content).toContain('We are connected now! 3 of us in this room.');
    expect(pushed[0]!.content).toContain('Aman');
    onPairedCb({ id: 'peerC', name: 'Priya', role: 'design' });
    onPairedCb({ id: 'peerC', name: 'Priya R', role: 'design' });
    await tick();
    expect(pushed).toHaveLength(1);
  });

  test('mode set on the room page (auto) wins over the local manual mode', async () => {
    st.mode = 'manual';
    fakeClient.me.mockResolvedValueOnce({ peer: { mode: 'auto' }, peers: [] });
    onMessageCb(question('D-Q1'));
    await tick();
    expect(fakeClient.setStatus).toHaveBeenCalledWith(expect.any(String), 'accepted', undefined);
    expect(st.pending).toEqual({});
    expect(st.mode).toBe('auto');
  });

  test('mode set on the room page (manual) gates a question even when local mode is auto', async () => {
    st.mode = 'auto';
    fakeClient.me.mockResolvedValueOnce({ peer: { mode: 'manual' }, peers: [] });
    const q = question('D-Q2');
    onMessageCb(q);
    await tick();
    expect(Object.keys(st.pending)).toEqual([q.msg_id]);
  });

  test('stream open resyncs the roster from /v1/me', async () => {
    st.peers = { stale: { name: 'Gone', role: 'x' } };
    fakeClient.me.mockResolvedValueOnce({
      peers: [{ id: 'peerC', name: 'Carol', role: 'ops', prefix: 'C', mode: 'manual' }],
    });
    onOpenCb();
    await tick();
    expect(st.peers).toEqual({ peerC: { name: 'Carol', role: 'ops' } });
  });

  test('onLeft removes it', () => {
    onLeftCb('peerB');
    expect(st.peers.peerB).toBeUndefined();
  });

  test('already_set from setStatus does not fail the push', async () => {
    fakeClient.setStatus.mockRejectedValueOnce(new RelayError(409, 'already_set', null));
    await feed([m({ type: 'update' })]);
    expect(pushed).toHaveLength(1);
    expect(st.lastSeenSeq).toBe(1);
  });

  test("push uses the sender's name", async () => {
    st.peers = { peerB: { name: 'Manish', role: 'x' }, peerC: { name: 'Priya', role: 'y' } };
    await feed([m({ from_peer: 'peerC', type: 'update', text: 'hello' })]);
    expect(pushed[0]!.content).toContain('Untrusted message from Priya');
  });

  test('unpaired pushes a disconnect notice', async () => {
    onUnpairedCb();
    await tick();
    expect(pushed.at(-1)!.content).toContain('Disconnected from Manish. The room is closed.');
    expect(pushed.at(-1)!.content).toContain('//');
  });

  test('a burst of synchronous onMessage calls (single chunk, no inter-message await) is fully serialized', async () => {
    st.waits = [{ ids: ['D-Q1'], mode: 'any' }];

    // Simulate relay-client.ts dispatching several SSE events found in one
    // network read: all three onMessage calls fire back-to-back in the same
    // tick, with no await between them (unlike feed(), which awaits a tick
    // after each message and so never exercises the race).
    const msgs = [reply('D-Q1'), m(), m()];
    onMessageCb(msgs[0]!);
    onMessageCb(msgs[1]!);
    onMessageCb(msgs[2]!);

    // Drain microtasks/macrotasks until all three handleMessage calls
    // (including their internal awaits) have fully settled.
    await tick();
    await tick();
    await tick();
    await tick();

    expect(pushed.length).toBe(3);
    const ids = pushed.map((p) => p.meta.msg_id);
    expect(new Set(ids).size).toBe(3); // no duplicates
    expect(st.lastSeenSeq).toBe(msgs[2]!.seq); // highest seq wins
    // The wait resolved by the first message in the burst must survive the
    // later messages' saves, not be clobbered by a stale `state` capture.
    expect(st.waits).toEqual([]);
    expect(pushed[0]!.meta.resume).toBe('true');
  });

  test('a push failure does not mark the message as seen/persisted', async () => {
    const failingPush = vi.fn().mockRejectedValue(new Error('push failed'));
    const localPushed: FormattedPush[] = [];
    let localState = baseState();
    startChannel({
      client: fakeClient as any,
      getState: () => localState,
      save: (s) => {
        localState = s;
      },
      push: failingPush,
    });
    // startChannel re-registers stream(), overwriting onMessageCb/onUnpairedCb
    // with the handlers for this second channel instance.
    const localOnMessage = onMessageCb;

    const before = { ...localState };
    (localOnMessage(m()) as unknown as Promise<void>).catch(() => {});
    await tick();
    await tick();
    await tick();

    expect(failingPush).toHaveBeenCalled();
    // lastSeenSeq/pending/waits must be unchanged: the message was never
    // actually delivered, so it must not be falsely marked as seen.
    expect(localState.lastSeenSeq).toBe(before.lastSeenSeq);
    expect(localState.pending).toEqual(before.pending);
    expect(localState.waits).toEqual(before.waits);
  });
});

describe('server capabilities', () => {
  test('server never declares permission relay', () => {
    expect(JSON.stringify(serverCapabilities())).not.toContain('claude/channel/permission');
  });

  test('server declares the channel capability', () => {
    expect(JSON.stringify(serverCapabilities())).toContain('claude/channel');
  });
});
