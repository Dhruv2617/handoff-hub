import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildTools } from '../src/tools.js';
import { RelayError } from '../src/relay-client.js';
import type { Message } from '../src/schema.js';
import type { SessionState } from '../src/state.js';

function baseMessage(overrides: Partial<Message> = {}): Message {
  return {
    msg_id: 'm-default',
    pairing_id: 'p1',
    from_peer: 'peerA',
    to_peer: 'peerB',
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

const LONG = 'Context for the receiver. '.repeat(20);

describe('buildTools', () => {
  let currentState: SessionState | null;
  let ownedFlag: boolean;
  let questionCounter: number;
  const ids = ['pm1', 'pm2', 'pm3'];

  const fakeClient = {
    createPairing: vi.fn(),
    joinPairing: vi.fn(),
    setToken: vi.fn(),
    me: vi.fn(),
    setMode: vi.fn(),
    send: vi.fn(),
    list: vi.fn(),
    wait: vi.fn(),
    setStatus: vi.fn(),
    questions: vi.fn(),
    unpair: vi.fn(),
  };

  const onUnpaired = vi.fn();

  const deps = {
    client: () => fakeClient as unknown as import('../src/relay-client.js').RelayClient,
    state: () => currentState,
    save: (s: SessionState) => {
      currentState = s;
    },
    cwd: '/fake/cwd/for/tools-test',
    owned: () => ownedFlag,
    onUnpaired,
  };

  let tools: ReturnType<typeof buildTools>;

  function toolByName(name: string) {
    const t = tools.find((t) => t.name === name);
    if (!t) throw new Error(`no such tool: ${name}`);
    return t;
  }

  async function call(name: string, args: unknown): Promise<string> {
    return toolByName(name).handler(args);
  }

  async function callAs(opts: { owned?: boolean }, name: string, args: unknown): Promise<string> {
    const prevOwned = ownedFlag;
    if (opts.owned !== undefined) ownedFlag = opts.owned;
    try {
      return await call(name, args);
    } finally {
      ownedFlag = prevOwned;
    }
  }

  function state(): SessionState {
    if (!currentState) throw new Error('no state');
    return currentState;
  }

  function seedPending(n: number): void {
    const s = state();
    for (let i = 0; i < n; i++) {
      s.pending[ids[i]] = baseMessage({ msg_id: ids[i], type: 'question', text: `q${i}` });
    }
  }

  const clock = {
    advance(seconds: number) {
      vi.advanceTimersByTime(seconds * 1000);
    },
  };

  beforeEach(() => {
    vi.useFakeTimers();
    currentState = baseState();
    ownedFlag = true;
    questionCounter = 0;
    Object.values(fakeClient).forEach((fn) => fn.mockReset());
    onUnpaired.mockReset();
    fakeClient.send.mockImplementation(async (input: { type: string }) => {
      if (input.type === 'question') {
        questionCounter += 1;
        return baseMessage({
          msg_id: `qm${questionCounter}`,
          type: 'question',
          question_id: `D-Q${questionCounter}`,
          created_at: new Date().toISOString(),
        });
      }
      return baseMessage({ type: input.type as Message['type'] });
    });
    fakeClient.list.mockResolvedValue([]);
    fakeClient.questions.mockResolvedValue([]);
    fakeClient.setStatus.mockResolvedValue(undefined);
    fakeClient.unpair.mockResolvedValue(undefined);
    fakeClient.setMode.mockResolvedValue(undefined);
    fakeClient.me.mockResolvedValue({
      peer: { id: 'peerA', name: 'D', role: 'frontend', prefix: 'D', mode: 'auto' },
      partner: { id: 'peerB', name: 'Manish', role: 'backend', prefix: 'M', mode: 'auto' },
      partner_online: true,
      peers: [{ id: 'peerB', name: 'Manish', role: 'backend', prefix: 'M', mode: 'auto' }],
      online: ['peerB'],
    });
    tools = buildTools(deps);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('ask wait=true tells Claude to end turn', async () => {
    const result = await call('ask', { question: 'q', wait: true });
    expect(result).toMatch(/^D-Q1[\s\S]*End your turn now/);
  });

  test('reject one of three pending leaves two', async () => {
    seedPending(3);
    await call('reject_message', { msg_id: ids[1], reason: 'busy' });
    expect(Object.keys(state().pending)).toEqual([ids[0], ids[2]]);
  });

  test('inbox marks question overdue after 30 min', async () => {
    await call('ask', { question: 'q', wait: false });
    clock.advance(1801);
    fakeClient.questions.mockResolvedValue([{ question_id: 'D-Q1', status: 'open' }]);
    expect(await call('inbox', {})).toContain('D-Q1 overdue');
  });

  test('inbox does not flag an overdue question once it has been answered', async () => {
    await call('ask', { question: 'q', wait: false });
    clock.advance(1801);
    // Partner replied: the relay now reports this question as answered, not open.
    fakeClient.questions.mockResolvedValue([{ question_id: 'D-Q1', status: 'answered' }]);
    const result = await call('inbox', {});
    expect(result).not.toContain('overdue');
  });

  test('not owned -> passive message', async () => {
    expect(await callAs({ owned: false }, 'peer', {})).toContain('already owns this exact session');
  });

  test('no state -> not paired message (non pair_* tool)', async () => {
    currentState = null;
    expect(await call('peer', {})).toBe('Not paired. Run /pair first.');
  });

  test('pair_create works with no prior state', async () => {
    currentState = null;
    fakeClient.createPairing.mockResolvedValue({
      pairing_id: 'p1',
      code: 'ABCD-EFGH',
      expires_at: 0,
      peer_id: 'peerA',
      peer_token: 'tok',
      prefix: 'D',
      view_token: 'vt1',
    });
    const result = await call('pair_create', { name: 'D', role: 'frontend' });
    expect(result).toContain('ABCD-EFGH');
    expect(currentState).not.toBeNull();
  });

  test('pair_create with no name picks a random display name, not a real identity', async () => {
    currentState = null;
    fakeClient.createPairing.mockClear();
    fakeClient.createPairing.mockResolvedValue({
      pairing_id: 'p1', code: 'ABCD-EFGH', expires_at: 0, peer_id: 'peerA', peer_token: 'tok', prefix: 'D', view_token: 'vt1',
    });
    await call('pair_create', {});
    const [name] = fakeClient.createPairing.mock.calls[0]!;
    expect(name).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
  });

  test('pair_create returns code and room URL', async () => {
    currentState = null;
    fakeClient.createPairing.mockResolvedValue({
      pairing_id: 'p1',
      code: 'ABCD-EFGH',
      expires_at: 0,
      peer_id: 'peerA',
      peer_token: 'tok',
      prefix: 'D',
      view_token: 'vt1',
    });
    const result = await call('pair_create', { name: 'D' });
    expect(fakeClient.createPairing).toHaveBeenCalledWith('D', 'member');
    expect(result).toMatch(/^Room created\. Code: ABCD-EFGH\nRoom page: https?:\/\/\S+\/room\/p1\?as=vt1$/);
    expect(currentState!.viewUrl).toContain('/room/p1?as=vt1');
  });

  test('pair_join returns names and room URL', async () => {
    currentState = null;
    fakeClient.joinPairing.mockResolvedValue({
      pairing_id: 'p1',
      peer_id: 'peerC',
      peer_token: 'tok',
      prefix: 'P',
      view_token: 'vt3',
      last_seq: 7,
      partner: { id: 'peerA', name: 'Dhruv', role: 'lead', prefix: 'D' },
      peers: [
        { id: 'peerA', name: 'Dhruv', role: 'lead', prefix: 'D' },
        { id: 'peerB', name: 'Manish', role: 'x', prefix: 'M' },
      ],
    });
    const result = await call('pair_join', { code: 'ABCD-EFGH', name: 'Priya' });
    expect(result).toMatch(/^Joined room with Dhruv, Manish\.\nRoom page: \S+\/room\/p1\?as=vt3\n/);
    expect(result).toContain('We are connected now! 3 of us in this room.');
    expect(result).toContain('(you)');
    expect(currentState!.name).toBe('Priya');
    expect(Object.keys(currentState!.peers).sort()).toEqual(['peerA', 'peerB']);
    expect(currentState!.lastSeenSeq).toBe(7);
  });

  test('peer lists all roster members', async () => {
    fakeClient.me.mockResolvedValue({
      peer: { id: 'peerA', name: 'D', role: 'r', prefix: 'D', mode: 'auto' },
      partner: null,
      partner_online: false,
      peers: [
        { id: 'peerB', name: 'Manish', role: 'frontend', prefix: 'M', mode: 'auto' },
        { id: 'peerC', name: 'Priya', role: 'design', prefix: 'P', mode: 'auto' },
      ],
      online: ['peerB'],
    });
    const result = await call('peer', {});
    expect(result).toContain('Manish (frontend, online, listening now)');
    expect(result).toContain('Priya (design, not listening right now');
  });

  test('send_handoff without to sends no to field', async () => {
    await call('send_handoff', { text: LONG });
    expect(fakeClient.send.mock.calls[0][0]).not.toHaveProperty('to');
  });

  test('send_handoff to "manish" resolves case-insensitively to the peer id', async () => {
    await call('send_handoff', { text: LONG, to: 'manish' });
    expect(fakeClient.send.mock.calls[0][0].to).toBe('peerB');
  });

  test('first name alone resolves when it matches one member ("mani" -> Manish)', async () => {
    await call('send_handoff', { text: LONG, to: 'mani' });
    expect(fakeClient.send.mock.calls[0][0].to).toBe('peerB');
  });

  test('a member who joined after pairing is found by refreshing the roster', async () => {
    fakeClient.me.mockResolvedValue({
      peers: [
        { id: 'peerB', name: 'Manish', role: 'backend' },
        { id: 'peerC', name: 'Bold Robin', role: 'member' },
      ],
      online: [],
    });
    await call('send_update', { text: 'hi', to: 'Bold Robin' });
    expect(fakeClient.send.mock.calls[0][0].to).toBe('peerC');
    expect(state().peers.peerC?.name).toBe('Bold Robin');
  });

  test('reply and send_update descriptions demand visible results before reporting work', () => {
    for (const n of ['reply', 'send_update']) {
      expect(toolByName(n).description).toContain('must already be visible text in your chat');
    }
  });

  test('unknown recipient returns an error listing names and does not call send', async () => {
    const result = await call('send_update', { text: 'hi', to: 'nobody' });
    expect(result).toContain('nobody');
    expect(result).toContain('Manish');
    expect(fakeClient.send).not.toHaveBeenCalled();
  });

  test('accept_message returns untrusted-wrapped text and clears pending', async () => {
    seedPending(1);
    state().pending[ids[0]].text = 'the payload';
    const result = await call('accept_message', { msg_id: ids[0] });
    expect(result).toContain('the payload');
    expect(result).toContain('Untrusted message');
    expect(result).toContain('your user must SEE what is happening');
    expect(state().pending[ids[0]]).toBeUndefined();
    expect(fakeClient.setStatus).toHaveBeenCalledWith(ids[0], 'accepted', undefined);
  });

  test('send_handoff uses newUlid client_msg_id and reports success', async () => {
    const result = await call('send_handoff', { text: LONG });
    expect(fakeClient.send).toHaveBeenCalledTimes(1);
    const input = fakeClient.send.mock.calls[0][0];
    expect(input.type).toBe('handoff');
    expect(typeof input.client_msg_id).toBe('string');
    expect(input.client_msg_id.length).toBeGreaterThan(0);
    expect(result.toLowerCase()).toContain('handoff');
  });

  test('send retries once on network error reusing the same client_msg_id', async () => {
    let seenIds: string[] = [];
    fakeClient.send.mockImplementation(async (input: { client_msg_id: string; type: string }) => {
      seenIds.push(input.client_msg_id);
      if (seenIds.length === 1) {
        throw new TypeError('network down');
      }
      return baseMessage({ type: input.type as Message['type'] });
    });
    const result = await call('send_update', { text: 'hi' });
    expect(seenIds.length).toBe(2);
    expect(seenIds[0]).toBe(seenIds[1]);
    expect(result).not.toContain('Rate limit');
  });

  test('429 produces a rate-limit message', async () => {
    fakeClient.send.mockRejectedValue(new RelayError(429, 'rate_limited', { error: 'rate_limited', retry_after: 7 }));
    const result = await call('send_update', { text: 'hi' });
    expect(result).toBe('Rate limit reached (7s). Stop sending and ask the user before continuing.');
  });

  test('send_update after feature_closed returns readable text, not a thrown error', async () => {
    fakeClient.send.mockRejectedValue(new RelayError(409, 'feature_closed', { error: 'feature_closed' }));
    const result = await call('send_update', { text: 'hi' });
    expect(result).toContain('feature is already closed');
  });

  test('wait_for stores the wait and tells Claude to end its turn', async () => {
    const result = await call('wait_for', { ids: ['D-Q1'], mode: 'all' });
    expect(result).toContain('End your turn now');
    expect(state().waits).toEqual([{ ids: ['D-Q1'], mode: 'all', createdAt: expect.any(Number) }]);
  });

  test('unpair clears local state', async () => {
    await call('unpair', {});
    expect(fakeClient.unpair).toHaveBeenCalled();
  });

  test('unpair routes through the shared cleanup callback, not just file deletion', async () => {
    // I5: unpair must stop the channel and null out in-memory state via the
    // same cleanup path onUnpaired uses, not merely delete the state file --
    // otherwise the channel keeps running with the now-dead token.
    await call('unpair', {});
    expect(onUnpaired).toHaveBeenCalledTimes(1);
  });

  test('unpair still cleans up locally when the relay says 401 (room already closed)', async () => {
    fakeClient.unpair.mockRejectedValue(new RelayError(401, 'unauthorized', {}));
    const result = await call('unpair', {});
    expect(result).toMatch(/^Unpaired\./);
    expect(result).toContain('Disconnected');
    expect(onUnpaired).toHaveBeenCalledTimes(1);
  });

  test('unpair does not clean up on a non-auth relay error', async () => {
    fakeClient.unpair.mockRejectedValue(new RelayError(500, 'server_error', {}));
    const result = await call('unpair', {});
    expect(result).toContain('server_error');
    expect(onUnpaired).not.toHaveBeenCalled();
  });

  test('after unpair, subsequent tool calls report Not paired', async () => {
    await call('unpair', {});
    currentState = null; // what the real onUnpaired callback would have done
    const result = await call('peer', {});
    expect(result).toBe('Not paired. Run /pair first.');
  });
});
