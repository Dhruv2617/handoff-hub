#!/usr/bin/env node
// Stop hook (asyncRewake: true): fallback long-poll used only when the MCP
// channel (Task 8) is unavailable. This is now auto-detected: server.ts
// records `channelSupported` in the persisted session state from the
// client's declared capabilities at MCP `initialized`, and this hook reads
// that same verdict -- no manual env var needed in the common case.
// HANDOFF_HUB_NO_CHANNEL=1 remains as a manual override (forces fallback
// regardless of the auto-detected verdict; useful for testing). Long-
// polls /v1/messages/wait and, when messages are found, writes each
// formatPush(...).content to stderr and exits 2 so Claude Code wakes the
// session immediately with that content as a system reminder. On timeout
// (nothing to report) it exits 0. Any error must fail safe: exit 0, never
// crash or hang the hook process.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { loadState, saveState, acquireLock, homeDir, stateFile, resolveHookSessionId } from '../../src/state.js';
import { RelayClient, RelayError } from '../../src/relay-client.js';
import { formatPush } from '../../src/format.js';
import { absorbPart, acknowledge, applyIncoming } from '../../src/incoming.js';

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

// One line per decision, so "why did my session not wake up" can be answered
// from ~/.handoff-hub/poll-wake.log instead of guessed. Never throws.
function log(sessionId: string | undefined, event: string): void {
  try {
    const dir = homeDir();
    mkdirSync(dir, { recursive: true });
    const who = (sessionId ?? 'nosession').slice(0, 8);
    appendFileSync(path.join(dir, 'poll-wake.log'), `${new Date().toISOString()} pid=${process.pid} s=${who} ${event}\n`);
  } catch {
    // logging is best-effort
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const raw = await readStdin();
  const input = JSON.parse(raw) as { cwd?: string; session_id?: string; stop_hook_active?: boolean };
  const cwd = input.cwd;
  const hostSessionId = input.session_id;
  const sessionId = cwd ? resolveHookSessionId(cwd, hostSessionId) : hostSessionId;
  log(sessionId, `invoked ppid=${process.ppid}`);
  if (!cwd) {
    return;
  }

  const state = loadState(cwd, sessionId);
  if (!state || !state.pairingId) {
    log(sessionId, 'skip: no pairing state');
    return;
  }
  log(sessionId, `start stop_hook_active=${input.stop_hook_active ?? 'n/a'} afterSeq=${state.lastSeenSeq} mode=${state.mode}`);

  // Primary delivery path is the MCP channel (Task 8). Run this fallback
  // only when it's known NOT to be available: the auto-detected verdict
  // server.ts persisted (`channelSupported === false`), or the manual
  // override. `channelSupported === undefined` (no MCP session has
  // completed its handshake against this state yet) is treated as "channel
  // may still be in use" -- skip, rather than risk racing the main server
  // over lastSeenSeq.
  const forceFallback = process.env.HANDOFF_HUB_NO_CHANNEL === '1';
  const autoFallback = state.channelSupported === false;
  if (!forceFallback && !autoFallback) {
    log(sessionId, `skip: channelSupported=${state.channelSupported}`);
    return;
  }

  // Guard against overlapping long-polls (e.g. two Stop events firing before
  // the previous poll finished): if another poll already owns the lock for
  // this cwd, skip this invocation rather than race on lastSeenSeq. Uses its
  // own lock kind ('poll-wake'), separate from the main server's lock: the
  // MCP server process holds the main lock for its entire lifetime, so
  // sharing it here would mean this poller could never run at all whenever
  // the server is also up.
  // Retry briefly: Claude Code can start the next hook while the previous one
  // (the one that just woke it) is still exiting and releasing its lock.
  let lock = acquireLock(cwd, 'poll-wake', sessionId);
  for (let i = 0; !lock.owned && i < 15; i++) {
    await sleep(1000);
    lock = acquireLock(cwd, 'poll-wake', sessionId);
  }
  if (!lock.owned) {
    let holder = '?';
    try {
      holder = readFileSync(`${stateFile(cwd, sessionId)}.poll-wake.lock`, 'utf8').trim();
    } catch {
      // lock vanished or unreadable
    }
    log(sessionId, `skip: another poll holds the lock (pid ${holder}, still held after 15s)`);
    return;
  }

  log(sessionId, 'lock acquired');
  try {
    const timeoutSeconds = Number(process.env.HANDOFF_HUB_POLL_TIMEOUT_SECONDS ?? '3600') || 3600;
    let client = new RelayClient(state.relayUrl, state.peerToken);
    let token = state.peerToken;
    let relayUrl = state.relayUrl;
    // Refresh the roster first (the fallback path has no event stream to keep
    // it current); a failure just leaves the saved roster as it was.
    try {
      const me = await client.me();
      const fresh = loadState(cwd, sessionId) ?? state;
      const peers: typeof fresh.peers = {};
      for (const p of me.peers) {
        peers[p.id] = { name: p.name, role: p.role };
      }
      saveState(cwd, { ...fresh, peers, mode: me.peer?.mode ?? fresh.mode }, sessionId);
    } catch {
      // keep the saved roster
    }
    // Poll in short chunks until the window ends. One long request can be cut
    // by an HTTP client timeout or a dropped connection, and a failure used to
    // end the hook silently, leaving nothing listening until the next turn.
    const deadline = Date.now() + timeoutSeconds * 1000;
    let messages: Awaited<ReturnType<typeof client.wait>> = [];
    let backoff = 2000;
    while (messages.length === 0 && Date.now() < deadline) {
      // Follow the session's current pairing. An unpair or re-pair while this
      // poll runs must not leave it polling the old room with a dead token:
      // it holds the poll lock, so the poll for the new room would never run.
      const now = loadState(cwd, sessionId);
      if (!now || !now.pairingId) {
        log(sessionId, 'stop: session unpaired');
        return;
      }
      if (now.peerToken !== token || now.relayUrl !== relayUrl) {
        log(sessionId, 'pairing changed: following the new room');
        client = new RelayClient(now.relayUrl, now.peerToken);
        token = now.peerToken;
        relayUrl = now.relayUrl;
        backoff = 2000;
      }
      const chunk = Math.max(1, Math.min(60, Math.ceil((deadline - Date.now()) / 1000)));
      try {
        messages = await client.wait(now.lastSeenSeq, chunk);
        backoff = 2000;
      } catch (e) {
        if (e instanceof RelayError && (e.status === 401 || e.status === 404)) {
          // The relay no longer knows this token. Retrying cannot help; a
          // re-pair saved meanwhile is picked up on the next loop.
          const after = loadState(cwd, sessionId);
          if (!after || !after.pairingId || after.peerToken === token) {
            log(sessionId, `stop: relay rejected the pairing (${e.status})`);
            return;
          }
          continue;
        }
        log(sessionId, `wait failed: ${e instanceof Error ? e.message : String(e)}`);
        await sleep(Math.min(backoff, Math.max(0, deadline - Date.now())));
        backoff = Math.min(backoff * 2, 30000);
      }
    }

    if (messages.length === 0) {
      log(sessionId, 'window ended with no messages');
      return;
    }

    // Same handling as channel.ts, via the shared incoming module: mark
    // accepted/delivered on the relay, queue gated messages, resolve waits.
    // State is re-read per message because it may have moved on (the MCP
    // channel, tools) while the long-poll was in flight.
    let delivered = 0;
    for (const msg of messages) {
      const current = loadState(cwd, sessionId) ?? state;
      if (msg.seq <= current.lastSeenSeq) {
        continue;
      }
      const absorbed = absorbPart(current, msg);
      if (absorbed.messages.length === 0) {
        saveState(cwd, absorbPart(loadState(cwd, sessionId) ?? current, msg).state, sessionId);
        continue;
      }
      let failed = false;
      for (const whole of absorbed.messages) {
        try {
          await acknowledge(client, current, whole);
        } catch (e) {
          log(sessionId, `acknowledge failed for seq ${whole.seq}: ${e instanceof Error ? e.message : String(e)}`);
          failed = true;
          break;
        }
        const partnerName = current.peers[whole.from_peer]?.name ?? 'a room member';
        const { resumeIds } = applyIncoming(current, whole);
        const formatted = formatPush(whole, { mode: current.mode, partnerName, resumeIds });
        process.stderr.write(formatted.content + '\n');
      }
      if (failed) {
        break;
      }
      const fresh = loadState(cwd, sessionId) ?? current;
      saveState(
        cwd,
        absorbed.messages.reduce((st, whole) => applyIncoming(st, whole).state, absorbPart(fresh, msg).state),
        sessionId
      );
      delivered = msg.seq;
    }

    if (delivered > 0) {
      process.exitCode = 2;
      log(sessionId, `wake: delivered up to seq ${delivered}`);
    }
  } finally {
    lock.release();
    log(sessionId, 'lock released');
  }
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch(() => process.exit(0));
