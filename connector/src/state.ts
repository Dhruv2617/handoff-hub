import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Message, Mode } from './schema.js';

export type PartialMessage = {
  total: number;
  first: Message | null;
  // Most recent part seen; stands in for the first if that one never arrives.
  last: Message;
  parts: Record<number, string>;
  createdAt: number;
};

export type SessionState = {
  relayUrl: string;
  peerId: string;
  peerToken: string;
  pairingId: string;
  prefix: string;
  // This session's own display name (older state files lack it).
  name?: string;
  // Everyone else in the room, keyed by peer id. Roles are free-form.
  peers: Record<string, { name: string; role: string }>;
  // This session's own room page URL (carries its view token).
  viewUrl?: string;
  mode: Mode;
  featureId: string;
  lastSeenSeq: number;
  pending: Record<string, Message>;
  waits: { ids: string[]; mode: 'all' | 'any'; createdAt?: number }[];
  // Question ids already answered (or rejected), so a wait_for registered after
  // the reply arrived resolves at once.
  answeredQuestionIds?: string[];
  // Parts of long messages received so far, keyed by group id (see chunk.ts).
  partials?: Record<string, PartialMessage>;
  // Set when state is keyed by the `p<pid>` fallback: the Claude process and its
  // start time, so a reused pid is not mistaken for the original session.
  claudePid?: number;
  claudeStart?: string;
  // Auto-detected once per MCP session, from the client's declared
  // capabilities at `initialized` (server.ts's `oninitialized`): whether the
  // connected Claude Code understands `notifications/claude/channel` pushes.
  // Persisted here so poll-wake.ts -- a separate process spawned per Stop
  // event -- can read the same verdict instead of requiring a human to set
  // HANDOFF_HUB_NO_CHANNEL by hand. `undefined` means "not yet determined"
  // (no MCP session has completed its handshake against this state yet).
  channelSupported?: boolean;
  /** Token whose room-closed notice the Stop-hook poll already showed. */
  closedNoticeFor?: string;
  /** Hook mode: when the listening window ended after the idle period (epoch ms). poll-wake
   * then stays off until the user next types, so an idle session is not woken forever. */
  listenPausedAt?: number;
};

export function homeDir(): string {
  return process.env.HANDOFF_HUB_HOME ?? path.join(os.homedir(), '.handoff-hub');
}

/**
 * The relay URL to use when nothing more specific (persisted session state)
 * is available. `.mcp.json` passes `${HANDOFF_HUB_RELAY_URL}` through
 * verbatim. Two broken shapes have been observed in the wild from different
 * hosts' env-expansion, and both must fall back to the baked-in default
 * rather than crash the whole MCP server before it ever opens stdio (which
 * the client can only report as a bare, undiagnosable connection failure):
 * (1) an empty string rather than leaving the key absent when it's unset
 * (plain `??` wouldn't catch this, and `new URL('')` throws); (2) the
 * literal, un-substituted template text itself, e.g. the string
 * "${HANDOFF_HUB_RELAY_URL}", passed straight through when the host's
 * expansion doesn't recognize the variable -- `new URL(...)` throws on that
 * too, synchronously, inside RelayClient's constructor. Validating the
 * value is a real URL before trusting it catches both, and anything else
 * malformed besides.
 */
export function defaultRelayUrl(): string {
  const FALLBACK = 'https://handoff-hub-relay.dhruvanand2617.workers.dev';
  const fromEnv = process.env.HANDOFF_HUB_RELAY_URL;
  if (!fromEnv) {
    return FALLBACK;
  }
  try {
    new URL(fromEnv);
    return fromEnv;
  } catch {
    return FALLBACK;
  }
}

function sessionsDir(): string {
  return path.join(homeDir(), 'sessions');
}

/**
 * With a session id (Claude Code passes one as CLAUDE_CODE_SESSION_ID to the
 * MCP server process, and as `session_id` on every hook's stdin JSON) state is
 * keyed by that id ALONE. The working directory is not part of the key: it can
 * differ between the MCP server (the folder the session was opened in) and a
 * hook (the folder the session has `cd`-ed into since), and a key that mixes
 * it in made the Stop hook look in the wrong place, find no pairing, and never
 * wake the session when a reply arrived. Without a session id it falls back to
 * the cwd alone.
 */
export function stateFile(cwd: string, sessionId?: string): string {
  const key = sessionId ? `session\u0000${sessionId}` : cwd;
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 16);
  return path.join(sessionsDir(), `${hash}.json`);
}

/** Pre-0.3.4 key for a session: (cwd, sessionId). Only read to migrate old files. */
function cwdSessionStateFile(cwd: string, sessionId: string): string {
  const hash = createHash('sha256').update(`${cwd}\u0000${sessionId}`).digest('hex').slice(0, 16);
  return path.join(sessionsDir(), `${hash}.json`);
}

/**
 * Session id to use when the host does not hand one to the MCP server
 * (CLAUDE_CODE_SESSION_ID unset, e.g. some VS Code builds). The MCP server is
 * a stdio child of the Claude process, so its parent pid is unique per live
 * Claude session. Without this, every session in one directory shares the
 * cwd-only key and all but one are locked out ("another session owns the
 * pairing"). Anyone can pair from any repo with any number of sessions.
 */
export function fallbackSessionId(): string {
  return `p${process.ppid}`;
}

function parentPid(pid: number): number | null {
  try {
    const out = execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 }).trim();
    const n = parseInt(out, 10);
    return Number.isNaN(n) ? null : n;
  } catch {
    return null;
  }
}

/**
 * For a long-running hook: returns a check that is false once the Claude
 * process that started this hook is gone. The host is the hook's parent, or
 * its grandparent when the hook runs through a shell (`sh -c node ...`). If
 * the parent dies the hook is re-parented, so process.ppid changing counts as
 * gone too. A hook whose host is gone must not acknowledge or deliver
 * messages: nobody would see them, and they would never be shown again.
 */
export function hostWatcher(): () => boolean {
  const parent = process.ppid;
  let host = parent;
  // Tests point this at a dead pid to simulate an orphaned hook.
  const override = Number(process.env.HANDOFF_HUB_HOST_PID);
  if (Number.isInteger(override) && override > 0) {
    return () => isAlive(override);
  }
  try {
    const comm = execFileSync('ps', ['-o', 'comm=', '-p', String(parent)], { encoding: 'utf8', timeout: 2000 }).trim();
    if (/(^|\/)-?(sh|bash|zsh|dash|fish)$/.test(comm)) {
      const grand = parentPid(parent);
      if (grand !== null && grand > 1) host = grand;
    }
  } catch {
    // keep the parent as the host
  }
  return () => process.ppid === parent && isAlive(host);
}

const startCache = new Map<number, string | null>();

function processStart(pid: number): string | null {
  if (startCache.has(pid)) return startCache.get(pid)!;
  let start: string | null = null;
  try {
    start = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 }).trim() || null;
  } catch {
    start = null;
  }
  startCache.set(pid, start);
  return start;
}

function fallbackPid(sessionId?: string): number | null {
  const m = sessionId ? /^p(\d+)$/.exec(sessionId) : null;
  return m ? Number(m[1]) : null;
}

/**
 * Hooks always receive `session_id`, but an MCP server started without
 * CLAUDE_CODE_SESSION_ID keyed its state by `fallbackSessionId()` instead.
 * Pick whichever key actually has state: the host session id first, then the
 * Claude process pid (a hook's parent, or grandparent when run through a
 * shell).
 */
export function resolveHookSessionId(cwd: string, sessionId?: string): string | undefined {
  if (sessionId && existsSync(stateFile(cwd, sessionId))) {
    return sessionId;
  }
  const first = process.ppid;
  const candidates = [first];
  const second = parentPid(first);
  if (second) candidates.push(second);
  for (const pid of candidates) {
    if (existsSync(stateFile(cwd, `p${pid}`))) {
      return `p${pid}`;
    }
  }
  // The hook's session id can differ from the one the MCP server keyed its
  // state by (e.g. after /clear the host starts a new session id while the
  // same MCP server keeps running). The server leaves a pointer keyed by the
  // Claude process both share.
  for (const pid of candidates) {
    const pointed = readSessionPointer(pid);
    if (pointed && existsSync(stateFile(cwd, pointed))) {
      return pointed;
    }
  }
  return sessionId;
}

function pointerFile(claudePid: number): string {
  return path.join(sessionsDir(), `pid-${claudePid}.session`);
}

/** Called by the MCP server: map its Claude process to the session id it uses. */
export function writeSessionPointer(claudePid: number, sessionId: string): void {
  try {
    mkdirSync(sessionsDir(), { recursive: true, mode: 0o700 });
    writeFileSync(pointerFile(claudePid), sessionId, { mode: 0o600 });
  } catch {
    // best-effort: hooks fall back to their own session id
  }
}

function readSessionPointer(claudePid: number): string | null {
  try {
    process.kill(claudePid, 0); // a pointer for a dead process (pid reuse) is stale
  } catch {
    return null;
  }
  try {
    return readFileSync(pointerFile(claudePid), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

function legacyStateFile(cwd: string): string {
  return stateFile(cwd);
}

// A pre-rooms state file stores a single `partner`; fold it into `peers`.
function normaliseState(parsed: Record<string, unknown>): SessionState {
  const { partner, ...rest } = parsed as { partner?: { id: string; name: string; role: string } | null };
  const peers = (rest as { peers?: SessionState['peers'] }).peers ?? {};
  if (partner && !(partner.id in peers)) {
    peers[partner.id] = { name: partner.name, role: partner.role };
  }
  return { ...rest, peers } as unknown as SessionState;
}

/**
 * The room page URL for one member: the viewer origin (HANDOFF_HUB_VIEWER_URL
 * if set, else the relay's own origin: the Worker serves the viewer next to
 * the API) + /room/<pairing>?as=<token>.
 */
export function viewerUrl(relayUrl: string, pairingId: string, viewToken: string): string {
  const override = process.env.HANDOFF_HUB_VIEWER_URL;
  const base = override ? override.replace(/\/+$/, '') : new URL(relayUrl).origin;
  return `${base}/room/${encodeURIComponent(pairingId)}?as=${encodeURIComponent(viewToken)}`;
}

function readStateFile(file: string): SessionState | null {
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
    return normaliseState(JSON.parse(raw));
  } catch {
    return null;
  }
}

function ownerChanged(state: SessionState, sessionId?: string): boolean {
  const pid = fallbackPid(sessionId);
  if (pid === null || state.claudePid === undefined) return false;
  if (state.claudePid !== pid) return true;
  if (!state.claudeStart) return false;
  const now = processStart(pid);
  return now !== null && now !== state.claudeStart;
}

export function loadState(cwd: string, sessionId?: string): SessionState | null {
  const direct = readStateFile(stateFile(cwd, sessionId));
  if (direct && ownerChanged(direct, sessionId)) {
    safeUnlink(stateFile(cwd, sessionId));
    return null;
  }
  if (direct || !sessionId) {
    return direct;
  }
  // Older versions keyed a session's state by (cwd, sessionId): move it over.
  const oldFile = cwdSessionStateFile(cwd, sessionId);
  const old = readStateFile(oldFile);
  if (old && !ownerChanged(old, sessionId)) {
    saveState(cwd, old, sessionId);
    safeUnlink(oldFile);
    return old;
  }
  // This session has no state of its own yet, but a session-agnostic
  // (pre-upgrade) state file might exist from before per-session scoping was
  // added. Claim it for this session -- preserving continuity for the
  // overwhelmingly common case of one session per directory -- then remove
  // it so a second, concurrent session in the same directory doesn't also
  // try to claim the same relay peer identity. If another session wins that
  // race, both end up with their own copy and at most one re-pairs later --
  // never silent corruption of a shared file.
  const legacy = readStateFile(legacyStateFile(cwd));
  if (!legacy) {
    return null;
  }
  saveState(cwd, legacy, sessionId);
  try {
    unlinkSync(legacyStateFile(cwd));
  } catch {
    // Best-effort; see comment above.
  }
  return legacy;
}

function ensureSessionsDir(): void {
  const dir = sessionsDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort.
  }
}

export function saveState(cwd: string, state: SessionState, sessionId?: string): void {
  const file = stateFile(cwd, sessionId);
  ensureSessionsDir();
  const fbPid = fallbackPid(sessionId);
  if (fbPid !== null && state.claudePid === undefined) {
    const start = processStart(fbPid);
    state = { ...state, claudePid: fbPid, ...(start ? { claudeStart: start } : {}) };
  }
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
  kind: string = 'main',
  sessionId?: string
): { owned: boolean; release(): void } {
  const file = stateFile(cwd, sessionId);
  // 'main' keeps the original filename (`${file}.lock`) so existing callers
  // and state tied to it are unaffected. Any other kind gets its own,
  // separate lock file -- e.g. poll-wake.ts's fallback poller must not be
  // blocked by the main MCP server process's lock, which it holds for its
  // entire lifetime (see I7 in the final-review fix wave).
  const lockFile = kind === 'main' ? `${file}.lock` : `${file}.${kind}.lock`;
  ensureSessionsDir();

  const ownPid = String(process.pid);
  // Only remove the lock if it still carries our pid, so a release after a
  // takeover by another process never deletes the new owner's lock.
  const release = (): void => {
    try {
      if (readFileSync(lockFile, 'utf8').trim() === ownPid) {
        unlinkSync(lockFile);
      }
    } catch {
      // Already gone; nothing to do.
    }
  };
  const owned = { owned: true, release };

  try {
    writeFileSync(lockFile, ownPid, { flag: 'wx' });
    return owned;
  } catch {
    // Lock exists; fall through to the staleness check.
  }

  const readPid = (): number | null => {
    try {
      const n = parseInt(readFileSync(lockFile, 'utf8').trim(), 10);
      return Number.isNaN(n) ? null : n;
    } catch {
      return null;
    }
  };

  const existingPid = readPid();
  if (existingPid !== null && isAlive(existingPid)) {
    return { owned: false, release: () => {} };
  }

  // A lock file whose creator has not written its pid yet reads as empty:
  // only call an unreadable lock stale once it is clearly old.
  if (existingPid === null) {
    try {
      if (Date.now() - statSync(lockFile).mtimeMs < 2000) {
        return { owned: false, release: () => {} };
      }
    } catch {
      // vanished meanwhile: fall through and race for it with 'wx'
    }
  }

  // Stale (dead owner or unreadable). Only one process at a time may remove
  // a stale lock: it holds a short '.takeover' lock (exclusive create), re-reads
  // the pid under it, and unlinks only if the lock still names the pid judged
  // stale. Then every contender races for a fresh lock with exclusive create,
  // so exactly one wins. Renaming over the lock instead let two processes each
  // replace it and both believe they owned it.
  const takeover = `${lockFile}.takeover`;
  try {
    // A takeover lock left by a process that died mid-takeover.
    if (Date.now() - statSync(takeover).mtimeMs > 10_000) safeUnlink(takeover);
  } catch {
    // none present
  }
  try {
    writeFileSync(takeover, ownPid, { flag: 'wx', mode: 0o600 });
  } catch {
    return { owned: false, release: () => {} }; // another process is taking over
  }
  try {
    if (existsSync(lockFile)) {
      if (readPid() !== existingPid) {
        return { owned: false, release: () => {} }; // taken over meanwhile
      }
      safeUnlink(lockFile);
    }
    try {
      writeFileSync(lockFile, ownPid, { flag: 'wx', mode: 0o600 });
      return owned;
    } catch {
      return { owned: false, release: () => {} };
    }
  } finally {
    safeUnlink(takeover);
  }
}

function safeUnlink(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // Already gone; nothing to do.
  }
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Best-effort cleanup of sessions-dir leftovers: dead-pid lock files, stale
 * *.tmp files, and state files whose owner is long gone. Never throws.
 */
export function pruneSessions(now: number = Date.now()): void {
  try {
    const dir = sessionsDir();
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name);
      try {
        const mtime = statSync(file).mtimeMs;
        if (name.endsWith('.tmp')) {
          if (now - mtime > HOUR_MS) safeUnlink(file);
        } else if (name.endsWith('.lock')) {
          const pid = parseInt(readFileSync(file, 'utf8').trim(), 10);
          if (Number.isNaN(pid) || !isAlive(pid)) safeUnlink(file);
        } else if (name.endsWith('.session')) {
          const pid = parseInt(name.slice('pid-'.length), 10);
          if (Number.isNaN(pid) || !isAlive(pid)) safeUnlink(file);
        } else if (name.endsWith('.json')) {
          if (existsSync(`${file}.lock`) && isLockLive(`${file}.lock`)) continue;
          const state = readStateFile(file);
          const owner = state?.claudePid;
          const age = now - mtime;
          if ((owner !== undefined && !isAlive(owner) && age > 7 * DAY_MS) || age > 30 * DAY_MS) {
            safeUnlink(file);
          }
        }
      } catch {
        // Skip entries that vanish or cannot be read.
      }
    }
  } catch {
    // No sessions dir yet, or unreadable: nothing to prune.
  }
}

function isLockLive(lockFile: string): boolean {
  try {
    const pid = parseInt(readFileSync(lockFile, 'utf8').trim(), 10);
    return !Number.isNaN(pid) && isAlive(pid);
  } catch {
    return false;
  }
}

// Exported for completeness/tests that may want to clear a home dir.
export function clearHome(): void {
  rmSync(homeDir(), { recursive: true, force: true });
}
