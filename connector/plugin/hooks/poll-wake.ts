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
import { loadState, saveState, acquireLock } from '../../src/state.js';
import { RelayClient } from '../../src/relay-client.js';
import { formatPush, needsAcceptGate } from '../../src/format.js';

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

async function main(): Promise<void> {
  const raw = await readStdin();
  const input = JSON.parse(raw) as { cwd?: string; session_id?: string };
  const cwd = input.cwd;
  const sessionId = input.session_id;
  if (!cwd) {
    return;
  }

  const state = loadState(cwd, sessionId);
  if (!state || !state.pairingId) {
    return;
  }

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
    return;
  }

  // Guard against overlapping long-polls (e.g. two Stop events firing before
  // the previous poll finished): if another poll already owns the lock for
  // this cwd, skip this invocation rather than race on lastSeenSeq. Uses its
  // own lock kind ('poll-wake'), separate from the main server's lock: the
  // MCP server process holds the main lock for its entire lifetime, so
  // sharing it here would mean this poller could never run at all whenever
  // the server is also up.
  const lock = acquireLock(cwd, 'poll-wake', sessionId);
  if (!lock.owned) {
    return;
  }

  try {
    const timeoutSeconds = Number(process.env.HANDOFF_HUB_POLL_TIMEOUT_SECONDS ?? '600') || 600;
    const client = new RelayClient(state.relayUrl, state.peerToken);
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
    const messages = await client.wait(state.lastSeenSeq, timeoutSeconds);

    if (messages.length === 0) {
      return;
    }

    // Re-read state: it may have moved on (e.g. via the MCP channel, or a
    // concurrent request) while this long-poll was in flight.
    const latest = loadState(cwd, sessionId) ?? state;
    const mode = latest.mode;

    let maxSeq = latest.lastSeenSeq;
    let pending = latest.pending;
    for (const msg of messages) {
      if (msg.seq <= latest.lastSeenSeq) {
        continue;
      }
      if (mode === 'manual' && needsAcceptGate(msg.type)) {
        // Mirror channel.ts's manual-mode path: without this, accept_message
        // later finds nothing in state.pending for a message this poller
        // already reported, and reports "No pending message" even though the
        // poller found it. Only handoff/question are gated this way --
        // reply/update/done/rejected are revealed directly (see
        // needsAcceptGate), so they're never added to pending here either.
        pending = { ...pending, [msg.msg_id]: msg };
      }
      const partnerName = latest.peers[msg.from_peer]?.name ?? 'a room member';
      const formatted = formatPush(msg, { mode, partnerName });
      process.stderr.write(formatted.content + '\n');
      if (msg.seq > maxSeq) {
        maxSeq = msg.seq;
      }
    }

    if (maxSeq > latest.lastSeenSeq) {
      saveState(cwd, { ...latest, pending, lastSeenSeq: maxSeq }, sessionId);
      process.exitCode = 2;
    }
  } finally {
    lock.release();
  }
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch(() => process.exit(0));
