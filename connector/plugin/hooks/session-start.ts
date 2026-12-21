#!/usr/bin/env node
// SessionStart hook: reads hook JSON on stdin, prints an inbox summary to
// stdout when the current repo (cwd) is paired, prints nothing otherwise.
// Any error must exit 0 with no output -- never crash or exit nonzero.
import { loadState, resolveHookSessionId } from '../../src/state.js';
import type { Message } from '../../src/schema.js';
import { sanitizeName } from '../../src/format.js';
import { activeWaits } from '../../src/incoming.js';
import { updateNotice } from '../../src/update-notice.js';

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

function describeMessage(m: Message): string {
  const id = m.question_id ?? m.msg_id;
  return `${sanitizeName(m.type)} ${sanitizeName(id)}`;
}

async function main(): Promise<void> {
  const raw = await readStdin();
  const input = JSON.parse(raw) as { cwd?: string; session_id?: string };
  const cwd = input.cwd;
  // A newer plugin exists: tell the user at session start, paired or not.
  const notice = updateNotice();
  if (!cwd) {
    if (notice) process.stdout.write(`Handoff Hub: ${notice}`);
    return;
  }

  const state = loadState(cwd, resolveHookSessionId(cwd, input.session_id));
  if (!state || Object.keys(state.peers).length === 0) {
    if (notice) process.stdout.write(`Handoff Hub: ${notice}`);
    return;
  }

  const unread = Object.values(state.pending);
  const unreadDesc = unread.map(describeMessage).join(', ');
  const answered = new Set(state.answeredQuestionIds ?? []);
  const openQuestionIds = activeWaits(state.waits)
    .flatMap((w) => w.ids)
    .filter((id) => !answered.has(id))
    .map(sanitizeName);

  const lines = [
    `Handoff Hub: room with ${Object.values(state.peers).map((p) => sanitizeName(p.name)).join(', ')}, mode ${state.mode}.`,
    `${unread.length} unread${unread.length > 0 ? `: ${unreadDesc}` : ''}.`,
    `Open questions you asked: ${openQuestionIds.length > 0 ? openQuestionIds.join(', ') : 'none'}.`,
    'Call inbox() to read.',
  ];

  if (notice) lines.push(notice);
  process.stdout.write(lines.join(' '));
}

// process.exit() right after a write to a pipe can drop output not yet
// flushed. An empty write's callback runs once everything before it is out.
function flushThenExit(): void {
  process.stdout.write('', () => process.exit(0));
}

main()
  .then(flushThenExit)
  .catch(flushThenExit);
