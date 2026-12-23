#!/usr/bin/env node
// Stop hook (asyncRewake: true): fallback long-poll used only when the MCP
// channel (Task 8) is unavailable. This is now auto-detected: server.ts
// records `channelSupported` in the persisted session state from the
// client's declared capabilities at MCP `initialized`, and this hook reads
// that same verdict -- no manual env var needed in the common case.
// HANDOFF_HUB_NO_CHANNEL=1 remains as a manual override (forces fallback
// regardless of the auto-detected verdict; useful for testing). Long-
// polls /v1/messages/wait and, when messages are found, writes each
// formatPush(...).content to stderr and exits 2 so Claude Code wakes the
// session immediately with that content as a system reminder. On timeout
// (nothing to report) it exits 0. Any error must fail safe: exit 0, never
// crash or hang the hook process.
import { IDLE_NOTICE_MARKER } from '../../src/idle.js';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { loadState, saveState, acquireLock, homeDir, stateFile, resolveHookSessionId, hostWatcher } from '../../src/state.js';
import { RelayClient, RelayError } from '../../src/relay-client.js';
import { deliverMessages, fitForHook } from '../../src/deliver.js';
import { connectedBanner, disconnectedBanner, nameList, SHOW_BANNER_HINT } from '../../src/format.js';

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

// One line per decision, so "why did my session not wake up" can be answered
// from ~/.handoff-hub/poll-wake.log instead of guessed. Never throws.
function log(sessionId: string | undefined, event: string): void {
  try {
    const dir = homeDir();
    mkdirSync(dir, { recursive: true });
    const who = (sessionId ?? 'nosession').slice(0, 8);
    appendFileSync(path.join(dir, 'poll-wake.log'), `${new Date().toISOString()} pid=${process.pid} s=${who} ${event}\n`);
  } catch {
    // logging is best-effort
  }
}

// Listening window and hard stop, both under the 3700 s hook timeout: the last
// wait chunk can overrun the window by its HTTP margin, delivery must end by
// the hard stop.
const MAX_WINDOW_SECONDS = 3600;
const HARD_LIMIT_SECONDS = 3660;
// How long a session keeps listening after its last turn. An open long-poll
// keeps the relay's room active (billed time on the free plan), so an idle
// session stops listening after this and tells the user; the next prompt
// starts it again.
const IDLE_MINUTES = 60;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// process.exit() right after a write to a pipe drops whatever has not been
// flushed yet (anything past the ~64 KB pipe buffer), which cut long messages
// short. Resolve only once the stream has taken all of it.
function writeAll(stream: NodeJS.WriteStream, text: string): Promise<void> {
  return new Promise((resolve) => stream.write(text, () => resolve()));
}

async function main(): Promise<void> {
  // Claude Code kills this hook at its 3630 s timeout (hooks.json); every
  // deadline below counts from here so the whole run fits inside it.
  const started = Date.now();
  // Captured first, while the parent link is still the Claude session's.
  const hostAlive = hostWatcher();
  const raw = await readStdin();
  const input = JSON.parse(raw) as { cwd?: string; session_id?: string; stop_hook_active?: boolean };
  const cwd = input.cwd;
  const hostSessionId = input.session_id;
  const sessionId = cwd ? resolveHookSessionId(cwd, hostSessionId) : hostSessionId;
  log(sessionId, `invoked ppid=${process.ppid}`);
  if (!cwd) {
    return;
  }

  const state = loadState(cwd, sessionId);
  if (!state || !state.pairingId) {
    log(sessionId, 'skip: no pairing state');
    return;
  }
  // The previous window ended after the idle period and told the user so: stay off
  // until they type again (prompt-deliver clears this), instead of waking
  // Claude every hour for a session nobody is watching.
  if (state.listenPausedAt) {
    log(sessionId, 'skip: listening paused after the idle period (waits for the next prompt)');
    return;
  }
  log(sessionId, `start stop_hook_active=${input.stop_hook_active ?? 'n/a'} afterSeq=${state.lastSeenSeq} mode=${state.mode}`);

  // Primary delivery path is the MCP channel (Task 8). Run this fallback
  // only when it's known NOT to be available: the auto-detected verdict
  // server.ts persisted (`channelSupported === false`), or the manual
  // override. `channelSupported === undefined` (no MCP session has
  // completed its handshake against this state yet) is treated as "channel
  // may still be in use" -- skip, rather than risk racing the main server
  // over lastSeenSeq.
  const forceFallback = process.env.HANDOFF_HUB_NO_CHANNEL === '1';
  const autoFallback = state.channelSupported === false;
  if (!forceFallback && !autoFallback) {
    log(sessionId, `skip: channelSupported=${state.channelSupported}`);
    return;
  }

  // Guard against overlapping long-polls (e.g. two Stop events firing before
  // the previous poll finished): if another poll already owns the lock for
  // this cwd, skip this invocation rather than race on lastSeenSeq. Uses its
  // own lock kind ('poll-wake'), separate from the main server's lock: the
  // MCP server process holds the main lock for its entire lifetime, so
  // sharing it here would mean this poller could never run at all whenever
  // the server is also up.
  // Retry briefly: Claude Code can start the next hook while the previous one
  // (the one that just woke it) is still exiting and releasing its lock.
  let lock = acquireLock(cwd, 'poll-wake', sessionId);
  for (let i = 0; !lock.owned && i < 15; i++) {
    await sleep(1000);
    lock = acquireLock(cwd, 'poll-wake', sessionId);
  }
  if (!lock.owned) {
    let holder = '?';
    try {
      holder = readFileSync(`${stateFile(cwd, sessionId)}.poll-wake.lock`, 'utf8').trim();
    } catch {
      // lock vanished or unreadable
    }
    log(sessionId, `skip: another poll holds the lock (pid ${holder}, still held after 15s)`);
    return;
  }

  log(sessionId, 'lock acquired');
  try {
    const timeoutSeconds = Math.min(Number(process.env.HANDOFF_HUB_POLL_TIMEOUT_SECONDS ?? String(IDLE_MINUTES * 60)) || IDLE_MINUTES * 60, MAX_WINDOW_SECONDS);
    let client = new RelayClient(state.relayUrl, state.peerToken);
    let token = state.peerToken;
    let relayUrl = state.relayUrl;
    // Refresh the roster (the fallback path has no event stream to keep it
    // current); a failure just leaves the saved roster as it was. Returns the
    // "connected" picture when someone new joined since the last refresh.
    const refreshRoster = async (c: RelayClient): Promise<string | null> => {
      try {
        const me = await c.me();
        const fresh = loadState(cwd, sessionId) ?? state;
        if (fresh.peerToken !== token) return null; // re-paired meanwhile
        const peers: typeof fresh.peers = {};
        for (const p of me.peers) {
          peers[p.id] = { name: p.name, role: p.role };
        }
        const joined = me.peers.filter((p) => !(p.id in fresh.peers));
        const left = Object.entries(fresh.peers)
          .filter(([id]) => !(id in peers))
          .map(([, p]) => p.name);
        saveState(cwd, { ...fresh, peers, mode: me.peer?.mode ?? fresh.mode }, sessionId);
        const myName = fresh.name ?? fresh.prefix;
        const parts: string[] = [];
        if (left.length > 0) {
          parts.push(disconnectedBanner(myName, left, `Disconnected from ${nameList(left)}. The room is still open.`));
        }
        if (joined.length > 0) {
          parts.push(connectedBanner(myName, me.peers.map((p) => p.name), joined.map((p) => p.name).join(', ')));
        }
        if (parts.length === 0) return null;
        return `Handoff Hub: ${SHOW_BANNER_HINT}\n${parts.join('\n')}`;
      } catch {
        return null; // keep the saved roster
      }
    };
    const showJoined = async (banner: string | null): Promise<boolean> => {
      if (!banner || !hostAlive()) return false;
      await writeAll(process.stderr, banner + '\n');
      process.exitCode = 2;
      log(sessionId, 'wake: new room member');
      return true;
    };
    if (await showJoined(await refreshRoster(client))) return;
    // Poll in short chunks until the window ends. One long request can be cut
    // by an HTTP client timeout or a dropped connection, and a failure used to
    // end the hook silently, leaving nothing listening until the next turn.
    const deadline = started + timeoutSeconds * 1000;
    const deliverDeadline = started + HARD_LIMIT_SECONDS * 1000;
    let messages: Awaited<ReturnType<typeof client.wait>> = [];
    let backoff = 2000;
    let shown = false;
    while (!shown && Date.now() < deadline) {
      // Orphaned (the Claude session exited): stop without touching anything,
      // so the messages stay unseen for the next session to show.
      if (!hostAlive()) {
        log(sessionId, 'stop: the Claude session that started this hook is gone');
        return;
      }
      // Follow the session's current pairing. An unpair or re-pair while this
      // poll runs must not leave it polling the old room with a dead token:
      // it holds the poll lock, so the poll for the new room would never run.
      const now = loadState(cwd, sessionId);
      if (!now || !now.pairingId) {
        log(sessionId, 'stop: session unpaired');
        return;
      }
      if (now.peerToken !== token || now.relayUrl !== relayUrl) {
        log(sessionId, 'pairing changed: following the new room');
        client = new RelayClient(now.relayUrl, now.peerToken);
        token = now.peerToken;
        relayUrl = now.relayUrl;
        backoff = 2000;
      }
      // The relay ends a wait early, empty, when someone joins or leaves; the
      // roster re-read below then shows the "connected" picture at once.
      // Over a WebSocket the relay can sleep while this waits, so wait the whole
      // remaining window in one go; plain HTTP long-polls in 60 s chunks.
      const remaining = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
      const chunk = client.socketUsable() ? remaining : Math.min(60, remaining);
      // A socket wait is long, so end it early if the Claude session is gone or
      // the pairing was replaced or removed (what the loop head checks).
      const interrupted = (): boolean => {
        if (!hostAlive()) return true;
        const cur = loadState(cwd, sessionId);
        return !cur || !cur.pairingId || cur.peerToken !== token || cur.relayUrl !== relayUrl;
      };
      try {
        messages = await client.wait(now.lastSeenSeq, chunk, interrupted);
        backoff = 2000;
        // Nothing new, and no half-arrived long message to flush: keep waiting.
        if (messages.length === 0 && !loadState(cwd, sessionId)?.partials) {
          // Quiet chunk: did someone join? (Joins are not messages.)
          if (await showJoined(await refreshRoster(client))) return;
          continue;
        }
        // Same handling as channel.ts, via the shared delivery module: mark
        // accepted/delivered on the relay, queue gated messages, resolve waits.
        // Only parts of a longer message so far? Keep polling for the rest.
        if (!hostAlive()) {
          log(sessionId, 'stop: the Claude session that started this hook is gone');
          return;
        }
        const result = await deliverMessages(cwd, sessionId, client, messages, (e) => log(sessionId, e), deliverDeadline, token);
        if (result.error) {
          log(sessionId, `delivery stopped: ${result.error}`);
        }
        if (result.texts.length > 0) {
          await writeAll(process.stderr, fitForHook(result.texts.join('\n\n')) + '\n');
          process.exitCode = 2;
          log(sessionId, `wake: delivered up to seq ${result.lastSeq}`);
          shown = true;
        } else if (result.error) {
          await sleep(Math.min(backoff, Math.max(0, deadline - Date.now())));
          backoff = Math.min(backoff * 2, 30000);
        }
      } catch (e) {
        if (e instanceof RelayError && (e.status === 401 || e.status === 404)) {
          // The relay no longer knows this token. Retrying cannot help; a
          // re-pair saved meanwhile is picked up on the next loop. The relay
          // answers an unpair at once, often before this session's unpair or
          // pair tool has written its local state: let that land first.
          await sleep(1500);
          const after = loadState(cwd, sessionId);
          if (!hostAlive()) {
            log(sessionId, 'stop: the Claude session that started this hook is gone');
            return;
          }
          if (!after || !after.pairingId || after.peerToken === token) {
            log(sessionId, `stop: relay rejected the pairing (${e.status})`);
            // Still paired locally: the room was closed from the other side
            // (the last other member left, or it was deleted). Tell the user
            // once, not on every later turn.
            if (after && after.pairingId && after.closedNoticeFor !== token) {
              saveState(cwd, { ...after, closedNoticeFor: token }, sessionId);
              const gone = Object.values(after.peers).map((p) => p.name);
              const title = gone.length > 0 ? `Disconnected from ${nameList(gone)}. The room is closed.` : 'Disconnected. The room is closed.';
              await writeAll(
                process.stderr,
                `Handoff Hub: ${SHOW_BANNER_HINT}\n${disconnectedBanner(after.name ?? after.prefix, gone, title)}\n\n` +
                  'This room is closed (the other member unpaired, or the room was deleted), so no more messages can arrive in it. ' +
                  'To talk again: run /handoff-hub:unpair, then /handoff-hub:pair.\n'
              );
              process.exitCode = 2;
            }
            return;
          }
          continue;
        }
        log(sessionId, `wait failed: ${e instanceof Error ? e.message : String(e)}`);
        await sleep(Math.min(backoff, Math.max(0, deadline - Date.now())));
        backoff = Math.min(backoff * 2, 30000);
      }
    }

    if (!shown) {
      log(sessionId, 'window ended with no messages');
      // Still paired to the same room, and the Claude session is still there:
      // tell the user, in the session, that live listening is stopping.
      const last = loadState(cwd, sessionId);
      if (hostAlive() && last && last.pairingId && last.peerToken === token) {
        saveState(cwd, { ...last, listenPausedAt: Date.now() }, sessionId);
        await writeAll(
          process.stderr,
          `${IDLE_NOTICE_MARKER} Handoff Hub: this session has been idle for about ${IDLE_MINUTES} minutes, so it has stopped listening for room messages. ` +
            'It is still in the room, and anything sent meanwhile waits and is delivered when the user next types. ' +
            `Tell the user in one short line, in these words: "Handoff Hub: I stopped listening after ${IDLE_MINUTES} minutes idle. ` +
            'Say hi (or anything) to start listening again." Do nothing else.\n'
        );
        process.exitCode = 2;
        log(sessionId, 'wake: idle notice, listening paused');
      }
    }
  } finally {
    lock.release();
    log(sessionId, 'lock released');
  }
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch(() => process.exit(0));
