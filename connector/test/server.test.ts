import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const startChannelMock = vi.fn(() => ({ stop: vi.fn() }));

// Hermetic: never inspect the real process tree of whoever runs the tests.
const launchedWithChannelMock = vi.fn(() => false);
vi.mock('../src/channel-flag.js', () => ({
  launchedWithChannel: () => launchedWithChannelMock(),
}));

vi.mock('../src/channel.js', () => ({
  startChannel: (...args: unknown[]) => startChannelMock(...args),
}));

const setDeliveryMock = vi.fn(async () => {});
const setStatusMock = vi.fn(async () => ({}));
const createPairingMock = vi.fn(async (name: string, role: string) => ({
  pairing_id: 'p1',
  code: 'ABCD-1234',
  expires_at: 0,
  peer_id: 'peerA',
  peer_token: 'tok',
  prefix: 'D',
}));
vi.mock('../src/relay-client.js', async () => {
  const actual = await vi.importActual<typeof import('../src/relay-client.js')>('../src/relay-client.js');
  return {
    ...actual,
    RelayClient: class extends actual.RelayClient {
      setDelivery(...args: unknown[]) {
        return setDeliveryMock(...args);
      }
      setStatus(...args: unknown[]) {
        return setStatusMock(...args);
      }
      createPairing(...args: [string, string]) {
        return createPairingMock(...args);
      }
    },
  };
});

import { loadState, saveState, type SessionState } from '../src/state.js';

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

let hhHome: string;
let cwd: string;

// Fixed, not the ambient CLAUDE_CODE_SESSION_ID this test process may itself
// be running under (server.ts reads that env var) -- keeps these tests
// independent of whatever host happens to run them.
const TEST_SESSION_ID = 'test-session-id';

beforeEach(() => {
  hhHome = mkdtempSync(path.join(tmpdir(), 'hh-home-'));
  process.env.HANDOFF_HUB_HOME = hhHome;
  process.env.CLAUDE_CODE_SESSION_ID = TEST_SESSION_ID;
  cwd = mkdtempSync(path.join(tmpdir(), 'hh-cwd-'));
  startChannelMock.mockClear();
  launchedWithChannelMock.mockReset();
  launchedWithChannelMock.mockReturnValue(false);
  setDeliveryMock.mockClear();
});

afterEach(() => {
  delete process.env.HANDOFF_HUB_HOME;
  delete process.env.HANDOFF_HUB_NO_CHANNEL;
  delete process.env.HANDOFF_HUB_CHANNEL;
  delete process.env.CLAUDE_CODE_SESSION_ID;
  rmSync(hhHome, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

describe('createServer / HANDOFF_HUB_NO_CHANNEL (I7b)', () => {
  test('starts the channel when HANDOFF_HUB_NO_CHANNEL is unset', async () => {
    saveState(cwd, baseState(), TEST_SESSION_ID);
    const { createServer } = await import('../src/server.js');
    const server = createServer({ cwd });
    expect(startChannelMock).toHaveBeenCalledTimes(1);
    server.stop();
  });

  test('does not start the channel when HANDOFF_HUB_NO_CHANNEL=1, leaving the fallback poller as the sole delivery path', async () => {
    process.env.HANDOFF_HUB_NO_CHANNEL = '1';
    saveState(cwd, baseState(), TEST_SESSION_ID);
    const { createServer } = await import('../src/server.js');
    const server = createServer({ cwd });
    expect(startChannelMock).not.toHaveBeenCalled();
    server.stop();
  });
});

describe('createServer / auto-detected channel support (oninitialized)', () => {
  test('client without the claude/channel capability: stops the channel, persists channelSupported=false, reports delivery=poll', async () => {
    saveState(cwd, baseState(), TEST_SESSION_ID);
    const { createServer } = await import('../src/server.js');
    const created = createServer({ cwd });
    expect(startChannelMock).toHaveBeenCalledTimes(1); // assumed supported pre-handshake

    vi.spyOn(created.server, 'getClientCapabilities').mockReturnValue({ experimental: {} });
    created.server.oninitialized?.();

    expect(startChannelMock).toHaveBeenCalledTimes(1); // not started again
    expect(loadState(cwd, TEST_SESSION_ID)?.channelSupported).toBe(false);
    expect(setDeliveryMock).toHaveBeenLastCalledWith('poll');
    created.stop();
  });

  test('client with the claude/channel capability: keeps the channel running, persists channelSupported=true, reports delivery=channel', async () => {
    saveState(cwd, baseState(), TEST_SESSION_ID);
    const { createServer } = await import('../src/server.js');
    const created = createServer({ cwd });

    vi.spyOn(created.server, 'getClientCapabilities').mockReturnValue({ experimental: { 'claude/channel': {} } });
    created.server.oninitialized?.();

    expect(startChannelMock).toHaveBeenCalledTimes(2); // stopped+restarted on oninitialized
    expect(loadState(cwd, TEST_SESSION_ID)?.channelSupported).toBe(true);
    expect(setDeliveryMock).toHaveBeenLastCalledWith('channel');
    created.stop();
  });

  test('regression: a real pair_create call after oninitialized persists channelSupported onto the freshly built state', async () => {
    // No saveState before creation: state starts null, same as a session
    // with no prior pairing -- this is the exact situation that silently
    // dropped the detected verdict before the fix, since oninitialized's
    // own `if (state) save(...)` had nothing to save onto at that point,
    // and pair_create's handler builds a brand new SessionState object that
    // doesn't carry channelSupported forward on its own.
    const { createServer } = await import('../src/server.js');
    const created = createServer({ cwd });

    vi.spyOn(created.server, 'getClientCapabilities').mockReturnValue({ experimental: {} });
    created.server.oninitialized?.(); // channelSupported becomes false; no state yet to persist onto

    // Invoke the real registered tools/call handler -- the same path a real
    // MCP client hits -- so pair_create's actual save() (not a test double)
    // runs, exercising restartChannel()'s wrapper exactly as production does.
    const callToolHandler = (created.server as unknown as {
      _requestHandlers: Map<string, (request: unknown) => Promise<unknown>>;
    })._requestHandlers.get('tools/call');
    expect(callToolHandler).toBeDefined();
    await callToolHandler!({
      method: 'tools/call',
      params: { name: 'pair_create', arguments: { name: 'D', role: 'backend' } },
    });

    expect(createPairingMock).toHaveBeenCalledTimes(1);
    expect(loadState(cwd, TEST_SESSION_ID)?.channelSupported).toBe(false);
    expect(setDeliveryMock).toHaveBeenLastCalledWith('poll');
    created.stop();
  });
});

describe('createServer / state written by the Stop-hook poller', () => {
  test('accept_message finds a question the poll-wake hook saved to the state file after the server started', async () => {
    saveState(cwd, baseState({ mode: 'manual' }), TEST_SESSION_ID);
    const { createServer } = await import('../src/server.js');
    const created = createServer({ cwd });

    // poll-wake.ts is a separate process: it records the gated question in the
    // state file, the server's in-memory copy knows nothing about it.
    const msg = { msg_id: 'M1', from_peer: 'peerB', type: 'question', text: 'draw a rose', seq: 3 };
    saveState(
      cwd,
      baseState({ mode: 'manual', lastSeenSeq: 3, pending: { M1: msg as never } }),
      TEST_SESSION_ID
    );

    const callToolHandler = (created.server as unknown as {
      _requestHandlers: Map<string, (request: unknown) => Promise<{ content: { text: string }[] }>>;
    })._requestHandlers.get('tools/call');
    const res = await callToolHandler!({
      method: 'tools/call',
      params: { name: 'accept_message', arguments: { msg_id: 'M1' } },
    });
    expect(res.content[0].text).toContain('draw a rose');
    expect(loadState(cwd, TEST_SESSION_ID)?.pending).toEqual({});
    created.stop();
  });
});

describe('createServer / explicit channel opt-in (HANDOFF_HUB_CHANNEL=1)', () => {
  test('keeps the channel on and persists channelSupported=true even when the client declares no channel capability', async () => {
    process.env.HANDOFF_HUB_CHANNEL = '1';
    saveState(cwd, baseState(), TEST_SESSION_ID);
    const { createServer } = await import('../src/server.js');
    const created = createServer({ cwd });
    vi.spyOn(created.server, 'getClientCapabilities').mockReturnValue({ experimental: {} });
    created.server.oninitialized?.();
    expect(loadState(cwd, TEST_SESSION_ID)?.channelSupported).toBe(true);
    expect(setDeliveryMock).toHaveBeenLastCalledWith('channel');
    created.stop();
  });
});

describe('createServer / launch-flag detection', () => {
  test('channel mode is switched on when Claude Code was launched with the channel flag, with no env var', async () => {
    launchedWithChannelMock.mockReturnValue(true);
    saveState(cwd, baseState(), TEST_SESSION_ID);
    const { createServer } = await import('../src/server.js');
    const created = createServer({ cwd });
    vi.spyOn(created.server, 'getClientCapabilities').mockReturnValue({ experimental: {} });
    created.server.oninitialized?.();
    expect(loadState(cwd, TEST_SESSION_ID)?.channelSupported).toBe(true);
    expect(setDeliveryMock).toHaveBeenLastCalledWith('channel');
    created.stop();
  });
});

describe('createServer / closed after unpair', () => {
  test('a save from an in-flight handler after cleanupUnpaired does not recreate the state file', async () => {
    saveState(cwd, baseState(), TEST_SESSION_ID);
    const { createServer } = await import('../src/server.js');
    const created = createServer({ cwd });
    const deps = startChannelMock.mock.calls[0]![0] as { save(s: SessionState): void; onUnpaired(): void };
    deps.onUnpaired();
    expect(loadState(cwd, TEST_SESSION_ID)).toBeNull();
    deps.save(baseState({ lastSeenSeq: 9 }));
    expect(loadState(cwd, TEST_SESSION_ID)).toBeNull();
    created.stop();
  });

  test('pair_create after unpair reopens saving', async () => {
    const { createServer } = await import('../src/server.js');
    saveState(cwd, baseState(), TEST_SESSION_ID);
    const created = createServer({ cwd });
    const deps = startChannelMock.mock.calls[0]![0] as { onUnpaired(): void };
    deps.onUnpaired();
    const handler = (created.server as any)._requestHandlers.get('tools/call');
    const res = await handler({ method: 'tools/call', params: { name: 'pair_create', arguments: {} } }, {});
    expect(res.content[0].text).toContain('Room created');
    expect(loadState(cwd, TEST_SESSION_ID)).not.toBeNull();
    created.stop();
  });
});
