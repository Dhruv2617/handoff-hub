#!/usr/bin/env node
// UserPromptSubmit hook: before Claude reads the user's prompt, deliver any
// room message this session has not seen yet.
//
// Without the channel (e.g. the VS Code extension), messages arrive only
// through the Stop-hook poll (poll-wake.ts), which listens for one window
// after each turn. A message sent after that window ended, or while the poll
// was down, used to sit on the relay until someone ran /inbox. This hook
// closes that gap: the next prompt the user types brings it in.
//
// Fail safe: any error exits 0 with no output, so the prompt always goes on.
import { isIdleFeedback } from '../../src/idle.js';
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { loadState, saveState, homeDir, resolveHookSessionId } from '../../src/state.js';
import { RelayClient } from '../../src/relay-client.js';
import { deliverMessages, fetchSince, fitForHook } from '../../src/deliver.js';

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

function log(sessionId: string | undefined, event: string): void {
  try {
    const dir = homeDir();
    mkdirSync(dir, { recursive: true });
    const who = (sessionId ?? 'nosession').slice(0, 8);
    appendFileSync(path.join(dir, 'poll-wake.log'), `${new Date().toISOString()} pid=${process.pid} s=${who} prompt: ${event}\n`);
  } catch {
    // logging is best-effort
  }
}

const FETCH_BUDGET_MS = 4000;
const DELIVER_BUDGET_MS = 12000;

async function main(): Promise<void> {
  const started = Date.now();
  const input = JSON.parse(await readStdin()) as { cwd?: string; session_id?: string; prompt?: string };
  const cwd = input.cwd;
  if (!cwd) {
    return;
  }
  const sessionId = resolveHookSessionId(cwd, input.session_id);
  const state = loadState(cwd, sessionId);
  if (!state || !state.pairingId) {
    return;
  }
  // The user is back: listening (paused after the idle period) starts again with
  // the Stop hook that follows this turn.
  if (state.listenPausedAt) {
    if (isIdleFeedback(input.prompt, state.listenPausedAt)) {
      // The idle notice's own turn, not the user: stay paused.
      log(sessionId, 'idle notice turn; listening stays paused');
    } else {
      const { listenPausedAt: _paused, ...rest } = state;
      saveState(cwd, rest, sessionId);
      log(sessionId, 'listening resumed by the user');
    }
  }
  // With a working channel the MCP server delivers live; adding a second
  // path there would only race it.
  if (process.env.HANDOFF_HUB_NO_CHANNEL !== '1' && state.channelSupported !== false) {
    return;
  }

  const client = new RelayClient(state.relayUrl, state.peerToken);
  // This runs before every prompt: a slow or unreachable relay must not hold
  // the user's prompt up. Give up after a few seconds; the next prompt, the
  // Stop-hook poll or /inbox will catch up.
  const messages = await Promise.race([
    fetchSince(client, state.lastSeenSeq),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), FETCH_BUDGET_MS).unref()),
  ]);
  if (messages === null) {
    log(sessionId, `relay did not answer within ${FETCH_BUDGET_MS} ms; skipped`);
    return;
  }
  // Even with nothing new, deliverMessages shows split messages whose
  // missing parts never came.
  // The hook is killed at 20 s; finish delivering, and printing, well before.
  const result = await deliverMessages(cwd, sessionId, client, messages, (e) => log(sessionId, e), started + DELIVER_BUDGET_MS, state.peerToken);
  if (result.error) {
    log(sessionId, `delivery stopped: ${result.error}`);
  }
  if (result.texts.length === 0) {
    return;
  }
  log(sessionId, `delivered up to seq ${result.lastSeq}`);
  const context =
    `Handoff Hub: ${result.texts.length} room message(s) arrived while this session was not listening. ` +
    'Tell the user in one line what arrived, then handle them as usual, alongside the prompt below.\n\n' +
    fitForHook(result.texts.join('\n\n'));
  // Resolve only once flushed: process.exit() right after a write to a pipe
  // drops whatever is past the ~64 KB pipe buffer.
  const out = JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: context } });
  await new Promise<void>((resolve) => process.stdout.write(out, () => resolve()));
}

main()
  .then(() => process.exit(0))
  .catch(() => process.exit(0));
