#!/usr/bin/env node
// PreToolUse hook for accept_message: in manual mode, ask the user to
// confirm before the pending message is accepted and revealed; in auto
// mode, allow it straight through.
import { loadState, resolveHookSessionId } from '../../src/state.js';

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
    session_id?: string;
    tool_input?: { msg_id?: string };
  };
  const cwd = input.cwd;
  const msgId = input.tool_input?.msg_id;

  const state = cwd ? loadState(cwd, resolveHookSessionId(cwd, input.session_id)) : null;
  const pendingMsg = state && msgId ? state.pending[msgId] : undefined;
  const type = pendingMsg?.type ?? 'message';
  const questionId = pendingMsg?.question_id ?? msgId ?? 'unknown';
  const name = (pendingMsg && state?.peers[pendingMsg.from_peer]?.name) || 'a room member';

  // Fail safe: only allow straight through when state was genuinely found
  // AND its mode is explicitly 'auto'. If loadState found nothing (e.g. a
  // cwd mismatch between this hook's invocation directory and whatever
  // directory the MCP server used when it first loaded state), that must
  // ask, not silently allow -- auto-allowing exactly when the gate can't
  // determine the real mode defeats the point of the gate.
  if (!state) {
    emit('ask', `Handoff Hub state not found for this cwd; confirm manually before accepting ${type} ${questionId}.`);
    return;
  }

  if (state.mode === 'auto') {
    emit('allow', `Auto mode: accepting ${type} ${questionId} from ${name}.`);
    return;
  }

  emit('ask', `Accept ${type} ${questionId} from ${name}?`);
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
    emit('ask', 'Handoff Hub gate hit an error; confirm manually.');
    flushThenExit();
  });
