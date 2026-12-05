import { beforeEach, describe, expect, test, vi } from 'vitest';
import { startChannel } from '../src/channel.js';
import { serverCapabilities } from '../src/server.js';
import type { Message } from '../src/schema.js';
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
    partner: { id: 'peerB', name: 'Manish', role: 'backend' },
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
  let seq: number;

  const fakeClient = {
    setStatus: vi.fn().mockResolvedValue(undefined),
    stream: vi.fn((_afterSeq: number, onMessage: (m: Message) => void, onUnpaired: () => void) => {
      onMessageCb = onMessage;
      onUnpairedCb = onUnpaired;
      return { close: vi.fn() };
    }),
  };

  function m(overrides: Partial<Message> = {}): Message {
    seq += 1;
    return baseMessage({ msg_id: `m${overrides.seq ?? seq}`, seq: overrides.seq ?? seq, ...overrides });
  }

  function question(questionId: string): Message {
    return m({ type: 'question', question_id: questionId });
  }

  function reply(questionId: string): Message {
    return m({ type: 'reply', question_id: questionId, in_reply_to: 'some-question-msg-id' });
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

  test('manual mode queues the message as pending instead of auto-accepting', async () => {
    st.mode = 'manual';
    await feed([m()]);
    expect(fakeClient.setStatus).not.toHaveBeenCalled();
    expect(Object.keys(st.pending)).toEqual(['m1']);
  });

  test('auto mode marks the message accepted on the relay', async () => {
    await feed([m()]);
    expect(fakeClient.setStatus).toHaveBeenCalledWith('m1', 'accepted', undefined);
  });

  test('unpaired pushes a disconnect notice', async () => {
    onUnpairedCb();
    await tick();
    expect(pushed.at(-1)!.content).toBe('Your partner disconnected (unpaired).');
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
