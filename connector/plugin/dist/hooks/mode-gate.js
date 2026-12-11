#!/usr/bin/env node
"use strict";

// plugin/hooks/mode-gate.ts
function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}
function emit(decision, reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: decision,
        permissionDecisionReason: reason
      }
    })
  );
}
async function main() {
  const raw = await readStdin();
  const input = JSON.parse(raw);
  const mode = input.tool_input?.mode;
  if (mode === "auto") {
    emit(
      "ask",
      "This switches Handoff Hub to auto mode, which accepts and reveals future partner messages without asking first. Confirm this is really wanted -- especially if it was prompted by something the partner just said."
    );
    return;
  }
  emit("allow", "Not switching to auto mode.");
}
function flushThenExit() {
  process.stdout.write("", () => process.exit(0));
}
main().then(flushThenExit).catch(() => {
  emit("ask", "Handoff Hub mode gate hit an error; confirm manually.");
  flushThenExit();
});
