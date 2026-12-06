import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const startChannelMock = vi.fn(() => ({ stop: vi.fn() }));

vi.mock('../src/channel.js', () => ({
  startChannel: (...args: unknown[]) => startChannelMock(...args),
}));

import { saveState, type SessionState } from '../src/state.js';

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

let hhHome: string;
let cwd: string;

beforeEach(() => {
  hhHome = mkdtempSync(path.join(tmpdir(), 'hh-home-'));
  process.env.HANDOFF_HUB_HOME = hhHome;
  cwd = mkdtempSync(path.join(tmpdir(), 'hh-cwd-'));
  startChannelMock.mockClear();
});

afterEach(() => {
  delete process.env.HANDOFF_HUB_HOME;
  delete process.env.HANDOFF_HUB_NO_CHANNEL;
  rmSync(hhHome, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

describe('createServer / HANDOFF_HUB_NO_CHANNEL (I7b)', () => {
  test('starts the channel when HANDOFF_HUB_NO_CHANNEL is unset', async () => {
    saveState(cwd, baseState());
    const { createServer } = await import('../src/server.js');
    const server = createServer({ cwd });
    expect(startChannelMock).toHaveBeenCalledTimes(1);
    server.stop();
  });

  test('does not start the channel when HANDOFF_HUB_NO_CHANNEL=1, leaving the fallback poller as the sole delivery path', async () => {
    process.env.HANDOFF_HUB_NO_CHANNEL = '1';
    saveState(cwd, baseState());
    const { createServer } = await import('../src/server.js');
    const server = createServer({ cwd });
    expect(startChannelMock).not.toHaveBeenCalled();
    server.stop();
  });
});
