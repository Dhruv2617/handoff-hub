/**
 * In-process mutex shared by every path inside the MCP server process that
 * hands messages to Claude: the channel push loop (channel.ts) and the inbox
 * tool (tools.ts). Without it, the channel could check lastSeenSeq, await the
 * relay, and then push a message the inbox delivered meanwhile (or the other
 * way round), so the same message showed twice. Cross-process delivery (the
 * fallback hooks) is serialised by the 'deliver' file lock instead.
 */
let tail: Promise<void> = Promise.resolve();

export function withDeliverMutex<T>(fn: () => Promise<T>): Promise<T> {
  const run = tail.then(fn);
  tail = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}
