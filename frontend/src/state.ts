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
};

export function homeDir(): string {
  return process.env.HANDOFF_HUB_HOME ?? path.join(os.homedir(), '.handoff-hub');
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
  const raw = readFileSync(file, 'utf8');
  return JSON.parse(raw) as SessionState;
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

export function acquireLock(cwd: string): { owned: boolean; release(): void } {
  const file = stateFile(cwd);
  const lockFile = `${file}.lock`;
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
