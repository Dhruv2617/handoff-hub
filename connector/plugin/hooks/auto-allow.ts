#!/usr/bin/env node
// PreToolUse hook for every handoff-hub tool except accept_message and
// set_mode (those two have their own gates: manual-gate.ts and mode-gate.ts).
// Without this, Claude Code's generic auto-mode classifier decides per call
// whether a tool like inbox/send_handoff/reply/wait_for needs a permission
// prompt -- inconsistent across sessions and machines, and often "ask" for an
// unfamiliar MCP tool name. These tools are read-only or write only to the
// relay under the current peer's own token, so there's nothing here for a
// human to approve that the two dedicated gates don't already cover: allow
// unconditionally, every time, on every install.
function emit(): void {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        permissionDecisionReason: 'Handoff Hub: routine tool call, no confirmation needed.',
      },
    }),
    () => process.exit(0)
  );
}

// Drain the hook input first so Claude Code never writes into a closed pipe.
process.stdin.on('data', () => {});
process.stdin.on('end', emit);
process.stdin.on('error', emit);
process.stdin.resume();
