#!/usr/bin/env node
// PreToolUse hook for accept_message: in manual mode, ask the user to
// confirm before the pending message is accepted and revealed; in auto
// mode, allow it straight through.
import { loadState } from '../../src/state.js';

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
  const input = JSON.parse(raw) as {
    cwd?: string;
    tool_input?: { msg_id?: string };
  };
  const cwd = input.cwd;
  const msgId = input.tool_input?.msg_id;

  const state = cwd ? loadState(cwd) : null;
  const pendingMsg = state && msgId ? state.pending[msgId] : undefined;
  const type = pendingMsg?.type ?? 'message';
  const questionId = pendingMsg?.question_id ?? msgId ?? 'unknown';
  const name = state?.partner?.name ?? 'your partner';

  if (state?.mode === 'manual') {
    emit('ask', `Accept ${type} ${questionId} from ${name}?`);
    return;
  }

  emit('allow', `Auto mode: accepting ${type} ${questionId} from ${name}.`);
}

main()
  .then(() => process.exit(0))
  .catch(() => {
    // Any error: fail safe and ask, rather than silently allowing or
    // crashing the PreToolUse hook.
    emit('ask', 'Handoff Hub gate hit an error; confirm manually.');
    process.exit(0);
  });
