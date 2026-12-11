#!/usr/bin/env node
// PreToolUse hook for set_mode: I4 -- set_mode itself had no permission gate,
// so an accepted untrusted message from the partner could instruct Claude to
// call set_mode({mode: 'auto'}), silently disabling manual-gate.ts's
// accept-gate for every future message, with only Claude Code's generic
// (often auto-allowed) MCP tool permission as a backstop.
//
// Switching *to* 'auto' always asks for explicit confirmation, regardless of
// the current mode -- it's the one direction that removes a safety boundary.
// Switching to 'manual' (restoring the safety boundary) is always allowed
// straight through: there's nothing unsafe about tightening the gate.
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

function emit(decision: 'allow' | 'ask' | 'deny', reason: string): void {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: decision,
        permissionDecisionReason: reason,
      },
    })
  );
}

async function main(): Promise<void> {
  const raw = await readStdin();
  const input = JSON.parse(raw) as { tool_input?: { mode?: string } };
  const mode = input.tool_input?.mode;

  if (mode === 'auto') {
    emit(
      'ask',
      'This switches Handoff Hub to auto mode, which accepts and reveals future partner ' +
        'messages without asking first. Confirm this is really wanted -- especially if it was ' +
        'prompted by something the partner just said.'
    );
    return;
  }

  emit('allow', 'Not switching to auto mode.');
}

// process.exit() right after a write to a pipe can drop output not yet
// flushed. An empty write's callback runs once everything before it is out.
function flushThenExit(): void {
  process.stdout.write('', () => process.exit(0));
}

main()
  .then(flushThenExit)
  .catch(() => {
    // Any error: fail safe and ask, rather than silently allowing or
    // crashing the PreToolUse hook.
    emit('ask', 'Handoff Hub mode gate hit an error; confirm manually.');
    flushThenExit();
  });
