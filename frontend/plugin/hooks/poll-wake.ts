#!/usr/bin/env node
// Stop hook (asyncRewake: true): fallback long-poll used only when the MCP
// channel (Task 8) is unavailable, gated by HANDOFF_HUB_NO_CHANNEL=1. Long-
// polls /v1/messages/wait and, when messages are found, writes each
// formatPush(...).content to stderr and exits 2 so Claude Code wakes the
// session immediately with that content as a system reminder. On timeout
// (nothing to report) it exits 0. Any error must fail safe: exit 0, never
// crash or hang the hook process.
import { loadState, saveState, acquireLock } from '../../src/state.js';
import { RelayClient } from '../../src/relay-client.js';
import { formatPush } from '../../src/format.js';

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
  // Primary delivery path is the MCP channel (Task 8); this fallback only
  // runs when explicitly opted into.
  if (process.env.HANDOFF_HUB_NO_CHANNEL !== '1') {
    return;
  }

  const raw = await readStdin();
  const input = JSON.parse(raw) as { cwd?: string };
  const cwd = input.cwd;
  if (!cwd) {
    return;
  }

  const state = loadState(cwd);
  if (!state || !state.partner) {
    return;
  }

  // Guard against overlapping long-polls (e.g. two Stop events firing before
  // the previous poll finished): if another poll already owns the lock for
  // this cwd, skip this invocation rather than race on lastSeenSeq.
  const lock = acquireLock(cwd);
  if (!lock.owned) {
    return;
  }

  try {
    const timeoutSeconds = Number(process.env.HANDOFF_HUB_POLL_TIMEOUT_SECONDS ?? '600') || 600;
    const client = new RelayClient(state.relayUrl, state.peerToken);
    const messages = await client.wait(state.lastSeenSeq, timeoutSeconds);

    if (messages.length === 0) {
      return;
    }

    // Re-read state: it may have moved on (e.g. via the MCP channel, or a
    // concurrent request) while this long-poll was in flight.
    const latest = loadState(cwd) ?? state;
    const partnerName = latest.partner?.name ?? 'your partner';
    const mode = latest.mode;

    let maxSeq = latest.lastSeenSeq;
    for (const msg of messages) {
      if (msg.seq <= latest.lastSeenSeq) {
        continue;
      }
      const formatted = formatPush(msg, { mode, partnerName });
      process.stderr.write(formatted.content + '\n');
      if (msg.seq > maxSeq) {
        maxSeq = msg.seq;
      }
    }

    if (maxSeq > latest.lastSeenSeq) {
      saveState(cwd, { ...latest, lastSeenSeq: maxSeq });
      process.exitCode = 2;
    }
  } finally {
    lock.release();
  }
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch(() => process.exit(0));
