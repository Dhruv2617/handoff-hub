import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { startChannel } from '../src/channel.js';
import { buildTools } from '../src/tools.js';
import { partMarker } from '../src/chunk.js';
import { RelayClient, RelayError } from '../src/relay-client.js';
import { deliverMessages } from '../src/deliver.js';
import { acquireLock, saveState, stateFile, type SessionState } from '../src/state.js';
import type { Message } from '../src/schema.js';
import type { FormattedPush } from '../src/format.js';

beforeAll(() => {
  process.env.HANDOFF_HUB_HOME = mkdtempSync(path.join(os.tmpdir(), 'hh-regress-'));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const msg = (o: Partial<Message>): Message => ({
  msg_id: `m${o.seq ?? 1}`,
  pairing_id: 'p1',
  from_peer: 'peerB',
  to_peer: 'peerA',
  feature_id: 'f',
  type: 'update',
  text: 't',
  seq: 1,
  question_id: null,
  in_reply_to: null,
  ref_msg_id: null,
  wait: null,
  supersedes: null,
  status: 'delivered',
  created_at: '',
  ...o,
});

const baseState = (o: Partial<SessionState> = {}): SessionState => ({
  relayUrl: 'http://localhost:1',
  peerId: 'peerA',
  peerToken: 't',
  pairingId: 'p1',
  prefix: 'A',
  peers: { peerB: { name: 'Bee', role: 'x' } },
  mode: 'auto',
  featureId: 'f',
  lastSeenSeq: 0,
  pending: {},
  waits: [],
  ...o,
});

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
const newCwd = (): string => mkdtempSync(path.join(os.tmpdir(), 'hh-regress-cwd-'));

/** A fake client whose me() hangs until released, to open the race window. */
function gatedClient(listed: Message[]) {
  let releaseMe: () => void = () => {};
  let onMsg!: (m: Message) => Promise<void>;
  let onUnpaired!: () => void;
  const client: any = {
    setStatus: vi.fn().mockResolvedValue(undefined),
    me: vi.fn(
      () =>
        new Promise((r) => {
          releaseMe = () => r({ peers: [], peer: { mode: 'auto' } });
        })
    ),
    list: vi.fn().mockResolvedValue(listed),
    questions: vi.fn().mockResolvedValue([]),
    stream: (_a: number, om: any, ou: any) => {
      onMsg = om;
      onUnpaired = ou;
      return { close() {} };
    },
  };
  return { client, release: () => releaseMe(), onMsg: (m: Message) => onMsg(m), unpaired: () => onUnpaired() };
}

describe('channel vs inbox delivery (each message shown once)', () => {
  test('split message completed while the channel awaits the relay: inbox shows it, channel does not, no bogus partial', async () => {
    let st = baseState();
    const g = 'ABCDEFGHIJKL';
    const p1 = msg({ seq: 1, text: partMarker(g, 1, 2) + 'hello ' });
    const p2 = msg({ seq: 2, text: partMarker(g, 2, 2) + 'world' });
    const f = gatedClient([p1, p2]);
    const pushed: string[] = [];
    startChannel({ client: f.client, getState: () => st, save: (s) => { st = s; }, push: async (p) => { pushed.push(p.content); } });
    const h = f.onMsg(p1);
    await tick();
    f.release();
    await h;
    const h2 = f.onMsg(p2);
    await tick();
    const tools = buildTools({ client: () => f.client, state: () => st, save: (s) => { st = s; }, cwd: newCwd(), sessionId: 's', owned: () => true });
    const out = await tools.find((t) => t.name === 'inbox')!.handler({});
    f.release();
    await h2;
    expect(out.split('hello world').length - 1).toBe(1);
    expect(pushed).toEqual([]);
    expect(st.partials).toBeUndefined();
    expect(st.lastSeenSeq).toBe(2);
  });

  test('plain message delivered by inbox while the channel awaits the relay is not pushed again', async () => {
    let st = baseState();
    const p2 = msg({ seq: 2, text: 'plain' });
    const f = gatedClient([p2]);
    const pushed: string[] = [];
    startChannel({ client: f.client, getState: () => st, save: (s) => { st = s; }, push: async (p) => { pushed.push(p.content); } });
    await tick();
    f.release();
    const h2 = f.onMsg(p2);
    await tick();
    const tools = buildTools({ client: () => f.client, state: () => st, save: (s) => { st = s; }, cwd: newCwd(), sessionId: 's', owned: () => true });
    const out = await tools.find((t) => t.name === 'inbox')!.handler({});
    f.release();
    await h2;
    expect(out).toContain('plain');
    expect(pushed).toEqual([]);
    expect(st.lastSeenSeq).toBe(2);
  });
});

describe('channel batches', () => {
  test('a failed push does not re-push the earlier, already shown message', async () => {
    const old = Date.now() - 60 * 60 * 1000;
    const stalePart = msg({ seq: 1, msg_id: 'mS', text: partMarker('GROUPAAAAAAA', 1, 2) + 'half' });
    let st = baseState({
      lastSeenSeq: 1,
      partials: { 'peerB:GROUPAAAAAAA': { total: 2, first: stalePart, last: stalePart, parts: { 1: 'half' }, createdAt: old } },
    });
    const f = gatedClient([]);
    f.client.me = vi.fn().mockResolvedValue({ peers: [], peer: { mode: 'auto' } });
    const pushed: string[] = [];
    let fail = true;
    startChannel({
      client: f.client,
      getState: () => st,
      save: (s) => { st = s; },
      push: async (p) => {
        if (p.content.includes('second') && fail) throw new Error('push failed');
        pushed.push(p.content);
      },
    });
    const m2 = msg({ seq: 2, text: 'second' });
    await expect(f.onMsg(m2)).rejects.toThrow('push failed');
    expect(pushed.length).toBe(1);
    expect(pushed[0]).toContain('INCOMPLETE');
    expect(st.partials).toBeUndefined();
    expect(st.lastSeenSeq).toBe(1);
    fail = false;
    await f.onMsg(m2);
    expect(pushed.length).toBe(2);
    expect(pushed[1]).toContain('second');
    expect(st.lastSeenSeq).toBe(2);
  });

  test('a rejected message with in_reply_to resolves the wait and shows the resume notice', async () => {
    let st = baseState({ waits: [{ ids: ['Q1'], mode: 'all', createdAt: Date.now() }] });
    const f = gatedClient([]);
    f.client.me = vi.fn().mockResolvedValue({ peers: [], peer: { mode: 'auto' } });
    const pushed: string[] = [];
    startChannel({ client: f.client, getState: () => st, save: (s) => { st = s; }, push: async (p) => { pushed.push(p.content); } });
    await f.onMsg(msg({ seq: 1, type: 'rejected', in_reply_to: 'Q1', text: 'member left' }));
    expect(pushed[0]).toContain('All answers you were waiting for are here: Q1');
    expect(st.waits).toEqual([]);
  });

  test('unpaired from the stream waits for queued messages before wiping state; ignored after stop()', async () => {
    let st: SessionState | null = baseState();
    const f = gatedClient([]);
    const pushed: string[] = [];
    const ch = startChannel({
      client: f.client,
      getState: () => {
        if (!st) throw new Error('no session state');
        return st;
      },
      save: (s) => { st = s; },
      push: async (p) => { pushed.push(p.content); },
      onUnpaired: () => {
        st = null;
        ch.stop();
      },
    });
    const h = f.onMsg(msg({ seq: 1, text: 'last words' }));
    f.unpaired();
    await tick();
    f.release();
    await h;
    await tick();
    expect(pushed[0]).toContain('last words');
    expect(pushed[1]).toBe('Your partner disconnected (unpaired).');

    // A channel stopped first (self-unpair) never reports a partner disconnect.
    let st2 = baseState();
    const f2 = gatedClient([]);
    const pushed2: string[] = [];
    const ch2 = startChannel({ client: f2.client, getState: () => st2, save: (s) => { st2 = s; }, push: async (p) => { pushed2.push(p.content); }, onUnpaired: () => {} });
    ch2.stop();
    f2.unpaired();
    await tick();
    expect(pushed2).toEqual([]);
  });
});

describe('fallback delivery', () => {
  test('an expired split reply then a reply: the second carries the "all answers" notice', async () => {
    const cwd = newCwd();
    saveState(cwd, baseState({ waits: [{ ids: ['Q1', 'Q2'], mode: 'all', createdAt: Date.now() }] }), 's');
    const g = 'GROUPBBBBBBB';
    const client: any = { setStatus: vi.fn().mockResolvedValue(undefined) };
    const old = Date.now() - 60 * 60 * 1000;
    const r1 = msg({ seq: 1, msg_id: 'r1', type: 'reply', in_reply_to: 'Q1', text: partMarker(g, 1, 2) + 'one' });
    const st = JSON.parse(readFileSync(stateFile(cwd, 's'), 'utf8')) as SessionState;
    saveState(cwd, { ...st, lastSeenSeq: 1, partials: { ['peerB:' + g]: { total: 2, first: r1, last: r1, parts: { 1: 'one' }, createdAt: old } } }, 's');
    const r2 = msg({ seq: 2, msg_id: 'r2', type: 'reply', in_reply_to: 'Q2', text: 'two' });
    const res = await deliverMessages(cwd, 's', client as RelayClient, [r2]);
    const joined = res.texts.join('\n---\n');
    expect(joined).toContain('All answers you were waiting for are here: Q1, Q2');
  });
});

describe('accept/reject when the relay already has a status', () => {
  const alreadySet = () => new RelayError(409, 'already_set', {});

  test('accept_message treats already_set as success', async () => {
    const pendingMsg = msg({ seq: 1, msg_id: 'H1', type: 'handoff', text: 'do the thing' });
    let st = baseState({ mode: 'manual', lastSeenSeq: 1, pending: { H1: pendingMsg } });
    const client: any = { setStatus: vi.fn().mockRejectedValue(alreadySet()) };
    const tools = buildTools({ client: () => client, state: () => st, save: (s) => { st = s; }, cwd: newCwd(), sessionId: 's', owned: () => true });
    const out = await tools.find((t) => t.name === 'accept_message')!.handler({ msg_id: 'H1' });
    expect(out).toContain('do the thing');
    expect(st.pending).toEqual({});
  });

  test('reject_message treats already_set as success', async () => {
    const pendingMsg = msg({ seq: 1, msg_id: 'H2', type: 'handoff' });
    let st = baseState({ mode: 'manual', lastSeenSeq: 1, pending: { H2: pendingMsg } });
    const client: any = { setStatus: vi.fn().mockRejectedValue(alreadySet()) };
    const tools = buildTools({ client: () => client, state: () => st, save: (s) => { st = s; }, cwd: newCwd(), sessionId: 's', owned: () => true });
    const out = await tools.find((t) => t.name === 'reject_message')!.handler({ msg_id: 'H2', reason: 'no' });
    expect(out).toContain('H2');
    expect(st.pending).toEqual({});
  });
});

describe('unpair stops listening before asking the relay', () => {
  test('beforeUnpair runs before client.unpair; unpairFailed on a real failure', async () => {
    const order: string[] = [];
    let st = baseState();
    const client: any = { unpair: vi.fn(async () => { order.push('relay'); }) };
    const tools = buildTools({
      client: () => client,
      state: () => st,
      save: (s) => { st = s; },
      cwd: newCwd(),
      sessionId: 's',
      owned: () => true,
      beforeUnpair: () => order.push('stop'),
      unpairFailed: () => order.push('restart'),
      onUnpaired: () => order.push('cleanup'),
    });
    await tools.find((t) => t.name === 'unpair')!.handler({});
    expect(order).toEqual(['stop', 'relay', 'cleanup']);

    order.length = 0;
    client.unpair = vi.fn(async () => { throw new RelayError(500, 'boom', {}); });
    expect(await tools.find((t) => t.name === 'unpair')!.handler({})).toContain('boom');
    expect(order).toEqual(['stop', 'restart']);
  });
});

describe('RelayClient.stream after close()', () => {
  test('events buffered in the same chunk are not dispatched once closed', async () => {
    const body =
      'id: 1\ndata: ' + JSON.stringify(msg({ seq: 1 })) + '\n\n' +
      'event: unpaired\ndata: x\n\n' +
      'id: 2\ndata: ' + JSON.stringify(msg({ seq: 2 })) + '\n\n';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(body)); } }), { status: 200 })
      )
    );
    const client = new RelayClient('http://localhost:8787', 'tok');
    const seen: number[] = [];
    const unpaired = vi.fn();
    await new Promise<void>((resolve) => {
      const handle = client.stream(
        0,
        (m) => {
          seen.push(m.seq);
          handle.close();
          setTimeout(resolve, 20);
        },
        unpaired
      );
    });
    expect(seen).toEqual([1]);
    expect(unpaired).not.toHaveBeenCalled();
  });
});

describe('stale lock takeover', () => {
  test('a stale lock is taken over once, then held', () => {
    const cwd = newCwd();
    const dead = spawnSync('true').pid!;
    writeFileSync(`${stateFile(cwd, 's')}.lock`, String(dead));
    const first = acquireLock(cwd, 'main', 's');
    expect(first.owned).toBe(true);
    expect(acquireLock(cwd, 'main', 's').owned).toBe(false);
    first.release();
  });

  test('several processes racing for one stale lock: exactly one wins', async () => {
    const cwd = newCwd();
    const dead = spawnSync('true').pid!;
    writeFileSync(`${stateFile(cwd, 's')}.lock`, String(dead));
    const script = path.join(__dirname, '../src/state.ts');
    const code =
      `import { acquireLock } from ${JSON.stringify(script)};` +
      `const go = Number(process.env.GO);` +
      `while (Date.now() < go) {}` +
      `const l = acquireLock(${JSON.stringify(cwd)}, 'main', 's');` +
      `console.log(l.owned ? 'OWNED' : 'NOT');` +
      // Stay alive (holding any lock) until the test has every answer.
      `process.stdin.resume(); process.stdin.on('end', () => process.exit(0));`;
    const go = String(Date.now() + 4000);
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'hh-lockrace-')), 'race.mts');
    writeFileSync(file, code);
    const children = Array.from({ length: 4 }, () => spawn('npx', ['tsx', file], { env: { ...process.env, GO: go } }));
    const results = await Promise.all(
      children.map(
        (child) =>
          new Promise<string>((resolve) => {
            let out = '';
            child.stdout.on('data', (d) => {
              out += d;
              if (out.includes('\n')) resolve(out.trim());
            });
            child.on('close', () => resolve(out.trim()));
          })
      )
    );
    for (const child of children) child.stdin.end();
    expect(results.filter((r) => r === 'OWNED').length).toBe(1);
    expect(results.filter((r) => r === 'NOT').length).toBe(3);
  }, 30000);
});
