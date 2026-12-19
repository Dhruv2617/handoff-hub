import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fallbackSessionId, resolveHookSessionId, loadState, saveState, stateFile, acquireLock, homeDir, defaultRelayUrl, SessionState } from '../src/state.js';
import { RelayClient } from '../src/relay-client.js';

let hhHome: string;
let cwd: string;

beforeEach(() => {
  hhHome = mkdtempSync(path.join(tmpdir(), 'hh-home-'));
  process.env.HANDOFF_HUB_HOME = hhHome;
  cwd = mkdtempSync(path.join(tmpdir(), 'hh-cwd-'));
});

afterEach(() => {
  delete process.env.HANDOFF_HUB_HOME;
  rmSync(hhHome, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

function sampleState(): SessionState {
  return {
    relayUrl: 'https://relay.example.com',
    peerId: 'peer-1',
    peerToken: 'tok-1',
    pairingId: 'pairing-1',
    prefix: 'D',
    peers: { 'peer-2': { name: 'Manish', role: 'frontend' } },
    mode: 'manual',
    featureId: 'FEAT-recs',
    lastSeenSeq: 0,
    pending: {},
    waits: [],
  };
}

describe('homeDir', () => {
  test('respects HANDOFF_HUB_HOME env var', () => {
    expect(homeDir()).toBe(hhHome);
  });
});

describe('defaultRelayUrl', () => {
  afterEach(() => {
    delete process.env.HANDOFF_HUB_RELAY_URL;
  });

  test('falls back to the baked-in default when unset', () => {
    delete process.env.HANDOFF_HUB_RELAY_URL;
    expect(defaultRelayUrl()).toBe('https://handoff-hub-relay.dhruvanand2617.workers.dev');
  });

  test('falls back when the env var is an empty string', () => {
    process.env.HANDOFF_HUB_RELAY_URL = '';
    expect(defaultRelayUrl()).toBe('https://handoff-hub-relay.dhruvanand2617.workers.dev');
  });

  test('regression: falls back when the host passes the literal, un-substituted "${HANDOFF_HUB_RELAY_URL}" template text through verbatim', () => {
    // Reproduces a real failure: a host whose env-expansion doesn't
    // recognize the variable passes this string as-is instead of leaving
    // the key absent. `new URL(...)` throws on it -- synchronously, inside
    // RelayClient's constructor, before the MCP server ever opens stdio --
    // which the client can only report as a bare connection failure.
    process.env.HANDOFF_HUB_RELAY_URL = '${HANDOFF_HUB_RELAY_URL}';
    expect(defaultRelayUrl()).toBe('https://handoff-hub-relay.dhruvanand2617.workers.dev');
  });

  test('uses a real env value when it is a valid URL', () => {
    process.env.HANDOFF_HUB_RELAY_URL = 'https://relay.example.com';
    expect(defaultRelayUrl()).toBe('https://relay.example.com');
  });
});

describe('state file round trip', () => {
  test('state file is 0600 and round-trips', () => {
    const st = sampleState();
    saveState(cwd, st);
    expect(statSync(stateFile(cwd)).mode & 0o777).toBe(0o600);
    expect(loadState(cwd)).toEqual(st);
  });

  test('loadState returns null when no state exists', () => {
    expect(loadState(cwd)).toBeNull();
  });

  test('loadState returns null instead of throwing on a corrupt state file', () => {
    const file = stateFile(cwd);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '{"not valid json');
    expect(loadState(cwd)).toBeNull();
  });
});

describe('session-scoped state', () => {
  test('two sessions in the same cwd get independent state files', () => {
    const a = { ...sampleState(), peerId: 'peer-a' };
    const b = { ...sampleState(), peerId: 'peer-b' };
    saveState(cwd, a, 'session-a');
    saveState(cwd, b, 'session-b');
    expect(loadState(cwd, 'session-a')?.peerId).toBe('peer-a');
    expect(loadState(cwd, 'session-b')?.peerId).toBe('peer-b');
    expect(stateFile(cwd, 'session-a')).not.toBe(stateFile(cwd, 'session-b'));
  });

  test('the first session to load claims a pre-existing legacy state file and removes it', () => {
    const legacy = sampleState();
    saveState(cwd, legacy); // pre-upgrade write, no sessionId
    const claimed = loadState(cwd, 'session-a');
    expect(claimed).toEqual(legacy);
    expect(loadState(cwd, 'session-a')).toEqual(legacy); // now at its own path
    expect(loadState(cwd)).toBeNull(); // legacy file consumed, not left for a second claimant
  });

  test('a second session finds nothing left to claim once the legacy file is gone', () => {
    saveState(cwd, sampleState());
    loadState(cwd, 'session-a'); // claims it
    expect(loadState(cwd, 'session-b')).toBeNull();
  });

  test('acquireLock scoped by sessionId: two sessions in the same cwd both own their own lock', () => {
    const a = acquireLock(cwd, 'main', 'session-a');
    const b = acquireLock(cwd, 'main', 'session-b');
    expect(a.owned).toBe(true);
    expect(b.owned).toBe(true);
    a.release();
    b.release();
  });
});

describe('acquireLock', () => {
  test('second session in same repo does not own', () => {
    const a = acquireLock(cwd);
    const b = acquireLock(cwd);
    expect(a.owned).toBe(true);
    expect(b.owned).toBe(false);
    a.release();
    expect(acquireLock(cwd).owned).toBe(true);
  });

  test('stale lock is taken over', () => {
    acquireLock(cwd); // creates sessions dir via stateFile path
    writeFileSync(stateFile(cwd) + '.lock', '999999');
    expect(acquireLock(cwd).owned).toBe(true);
  });

  test('a different lock kind for the same cwd is independent of the main lock', () => {
    // I7: poll-wake.ts's fallback poller must not be blocked by the main MCP
    // server process holding its own lock for the cwd's whole lifetime.
    const main = acquireLock(cwd, 'main');
    expect(main.owned).toBe(true);
    const pollWake = acquireLock(cwd, 'poll-wake');
    expect(pollWake.owned).toBe(true);
    // And a second poll-wake invocation still can't double-acquire its own kind.
    expect(acquireLock(cwd, 'poll-wake').owned).toBe(false);
    main.release();
    pollWake.release();
  });
});

describe('RelayClient', () => {
  test('http to remote host refused', () => {
    expect(() => new RelayClient('http://relay.example.com')).toThrow('insecure_url');
  });

  test('http to localhost is allowed', () => {
    expect(() => new RelayClient('http://localhost:8000')).not.toThrow();
  });

  test('http to 127.0.0.1 is allowed', () => {
    expect(() => new RelayClient('http://127.0.0.1:8000')).not.toThrow();
  });

  test('https to remote host is allowed', () => {
    expect(() => new RelayClient('https://relay.example.com')).not.toThrow();
  });
});

describe('sessions without a host session id', () => {
  test('two sessions in one cwd both get a lock when keyed by distinct fallback ids', () => {
    const a = acquireLock(cwd, 'main', 'p111');
    const b = acquireLock(cwd, 'main', 'p222');
    expect(a.owned).toBe(true);
    expect(b.owned).toBe(true);
    a.release();
    b.release();
  });

  test('fallbackSessionId is derived from the parent process', () => {
    expect(fallbackSessionId()).toBe(`p${process.ppid}`);
  });

  test('resolveHookSessionId falls back to the parent-pid key when the host id has no state', () => {
    saveState(cwd, sampleState(), fallbackSessionId());
    expect(resolveHookSessionId(cwd, 'host-session-id')).toBe(fallbackSessionId());
  });

  test('resolveHookSessionId prefers the host id when it has state', () => {
    saveState(cwd, sampleState(), 'host-session-id');
    saveState(cwd, sampleState(), fallbackSessionId());
    expect(resolveHookSessionId(cwd, 'host-session-id')).toBe('host-session-id');
  });
});

describe('state is keyed by session id, not by working directory', () => {
  test('a hook running in a different folder finds the same session state', () => {
    saveState('/repo/backend', sampleState(), 'sess-1');
    expect(loadState('/repo/backend/northflank', 'sess-1')?.pairingId).toBe('pairing-1');
    expect(stateFile('/repo/backend', 'sess-1')).toBe(stateFile('/elsewhere', 'sess-1'));
  });

  test('two sessions in one folder stay separate', () => {
    expect(stateFile('/repo', 'a')).not.toBe(stateFile('/repo', 'b'));
  });

  test('without a session id the folder is still the key', () => {
    expect(stateFile('/repo/a')).not.toBe(stateFile('/repo/b'));
  });

  test('a state file written under the old (cwd, session) key is migrated on load', () => {
    const oldHash = createHash('sha256').update('/repo/backend\u0000sess-9').digest('hex').slice(0, 16);
    const oldFile = path.join(homeDir(), 'sessions', `${oldHash}.json`);
    mkdirSync(path.dirname(oldFile), { recursive: true });
    writeFileSync(oldFile, JSON.stringify(sampleState()));
    // The server (opened in the original folder) migrates it; after that any folder finds it.
    expect(loadState('/repo/backend', 'sess-9')?.pairingId).toBe('pairing-1');
    expect(loadState('/repo/backend/northflank', 'sess-9')?.pairingId).toBe('pairing-1');
  });
});
