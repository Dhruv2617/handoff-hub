import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Message, Mode, Role } from './schema.js';

export type SessionState = {
  relayUrl: string;
  peerId: string;
  peerToken: string;
  pairingId: string;
  prefix: string;
  partner: { id: string; name: string; role: Role } | null;
  mode: Mode;
  featureId: string;
  lastSeenSeq: number;
  pending: Record<string, Message>;
  waits: { ids: string[]; mode: 'all' | 'any' }[];
  // Auto-detected once per MCP session, from the client's declared
  // capabilities at `initialized` (server.ts's `oninitialized`): whether the
  // connected Claude Code understands `notifications/claude/channel` pushes.
  // Persisted here so poll-wake.ts -- a separate process spawned per Stop
  // event -- can read the same verdict instead of requiring a human to set
  // HANDOFF_HUB_NO_CHANNEL by hand. `undefined` means "not yet determined"
  // (no MCP session has completed its handshake against this state yet).
  channelSupported?: boolean;
};

export function homeDir(): string {
  return process.env.HANDOFF_HUB_HOME ?? path.join(os.homedir(), '.handoff-hub');
}

/**
 * The relay URL to use when nothing more specific (persisted session state)
 * is available. `.mcp.json` passes `${HANDOFF_HUB_RELAY_URL}` through
 * verbatim; some env-expansion implementations produce an empty string
 * rather than leaving the key absent when it's unset, which plain `??`
 * wouldn't catch (and `new URL('')` would throw) -- treat an empty string
 * the same as unset.
 */
export function defaultRelayUrl(): string {
  const fromEnv = process.env.HANDOFF_HUB_RELAY_URL;
  return fromEnv && fromEnv.length > 0 ? fromEnv : 'https://handoff-hub-relay.fly.dev';
}

function sessionsDir(): string {
  return path.join(homeDir(), 'sessions');
}

export function stateFile(cwd: string): string {
  const hash = createHash('sha256').update(cwd).digest('hex').slice(0, 16);
  return path.join(sessionsDir(), `${hash}.json`);
}

export function loadState(cwd: string): SessionState | null {
  const file = stateFile(cwd);
  if (!existsSync(file)) {
    return null;
  }
  // A corrupt or partially-written file (e.g. from a process killed between
  // saveState's write and rename, or an incompatible older schema) must not
  // crash the whole MCP server at startup -- that reads to the client as a
  // bare connection close with no diagnosis. Treat it the same as "no state"
  // instead: the user re-pairs, same as a fresh install.
  try {
    const raw = readFileSync(file, 'utf8');
    return JSON.parse(raw) as SessionState;
  } catch {
    return null;
  }
}

export function saveState(cwd: string, state: SessionState): void {
  const file = stateFile(cwd);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function acquireLock(
  cwd: string,
  kind: string = 'main'
): { owned: boolean; release(): void } {
  const file = stateFile(cwd);
  // 'main' keeps the original filename (`${file}.lock`) so existing callers
  // and state tied to it are unaffected. Any other kind gets its own,
  // separate lock file -- e.g. poll-wake.ts's fallback poller must not be
  // blocked by the main MCP server process's lock, which it holds for its
  // entire lifetime (see I7 in the final-review fix wave).
  const lockFile = kind === 'main' ? `${file}.lock` : `${file}.${kind}.lock`;
  mkdirSync(path.dirname(file), { recursive: true });

  const tryWrite = (): boolean => {
    try {
      writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
      return true;
    } catch {
      return false;
    }
  };

  if (tryWrite()) {
    return { owned: true, release: () => safeUnlink(lockFile) };
  }

  // Lock exists. Check whether its owner is still alive; if not, take over.
  let existingPid: number | null = null;
  try {
    existingPid = parseInt(readFileSync(lockFile, 'utf8').trim(), 10);
  } catch {
    existingPid = null;
  }

  const stale = existingPid === null || Number.isNaN(existingPid) || !isAlive(existingPid);
  if (stale) {
    try {
      unlinkSync(lockFile);
    } catch {
      // Ignore: another process may have removed it concurrently.
    }
    if (tryWrite()) {
      return { owned: true, release: () => safeUnlink(lockFile) };
    }
  }

  return { owned: false, release: () => {} };
}

function safeUnlink(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // Already gone; nothing to do.
  }
}

// Exported for completeness/tests that may want to clear a home dir.
export function clearHome(): void {
  rmSync(homeDir(), { recursive: true, force: true });
}
