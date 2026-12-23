// The idle-notice turn (a Stop-hook feedback message) also fires the
// UserPromptSubmit hook. It must not count as the user coming back, or the
// pause it just set is cleared at once and listening restarts in a loop.
export const IDLE_NOTICE_MARKER = '[handoff-hub idle notice]';
// Even without the marker, a "prompt" this soon after the pause is that turn.
export const IDLE_FEEDBACK_GRACE_MS = 15_000;

export function isIdleFeedback(prompt: unknown, pausedAt: number, now = Date.now()): boolean {
  if (typeof prompt === 'string' && prompt.includes(IDLE_NOTICE_MARKER)) return true;
  return now - pausedAt < IDLE_FEEDBACK_GRACE_MS;
}
