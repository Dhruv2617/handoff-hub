#!/usr/bin/env node
// PreToolUse hook for Read: pre-approve reading a long room message that the
// delivery hooks saved under ~/.handoff-hub/inbox/ (see fitForHook in
// src/deliver.ts), so Claude can open it without a permission prompt.
// Any other path, or anything unexpected: no output, normal permission flow.
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { homeDir } from '../../src/state.js';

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
  const input = JSON.parse(await readStdin()) as { tool_input?: { file_path?: unknown } };
  const target = input.tool_input?.file_path;
  if (typeof target !== 'string' || !target.endsWith('.md')) {
    return;
  }
  // Resolve symlinks and '..' on both sides so only real files directly in
  // the inbox folder qualify.
  const inbox = realpathSync(path.join(homeDir(), 'inbox'));
  const real = realpathSync(target);
  if (path.dirname(real) !== inbox) {
    return;
  }
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        permissionDecisionReason: 'Handoff Hub: reading a saved room message.',
      },
    })
  );
}

// process.exit() right after a write to a pipe can drop output not yet
// flushed. An empty write's callback runs once everything before it is out.
function flushThenExit(): void {
  process.stdout.write('', () => process.exit(0));
}

main()
  .then(flushThenExit)
  .catch(flushThenExit);
