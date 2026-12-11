import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { acquireLock, homeDir, loadState, saveState, type SessionState } from './state.js';
import type { RelayClient } from './relay-client.js';
import type { Message } from './schema.js';
import { formatPush } from './format.js';
import { absorbPart, acknowledge, applyIncoming, flushExpired } from './incoming.js';

export type DeliverResult = {
  /** Highest seq handed to this session (0 if none). */
  lastSeq: number;
  /** Formatted text of each whole message, in order, ready to show Claude. */
  texts: string[];
  /** Set when delivery stopped early; messages not delivered stay unseen. */
  error?: string;
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Hands relay messages newer than the session's lastSeenSeq to this session:
 * joins split parts, marks them on the relay, queues gated types for
 * accept_message, and returns the formatted text of each whole message.
 *
 * Every fallback delivery path (the Stop-hook poll, the prompt hook, the
 * inbox tool) goes through here under one short 'deliver' lock, and state is
 * re-read inside it, so two paths racing on the same message show it once.
 */
export async function deliverMessages(
  cwd: string,
  sessionId: string | undefined,
  client: RelayClient,
  messages: Message[],
  log: (event: string) => void = () => {},
  deadline: number = Infinity,
  /** The token the messages were fetched with: stop if the session re-paired since. */
  expectToken?: string
): Promise<DeliverResult> {
  const result: DeliverResult = { lastSeq: 0, texts: [] };
  const peek = loadState(cwd, sessionId);
  if (messages.length === 0 && flushExpired(peek ?? ({} as SessionState)).messages.length === 0) {
    return result;
  }
  // A hook is killed at its timeout: stop handing out messages well before
  // the caller's deadline, so none is marked seen without being shown. What
  // is left stays unseen and comes with the next delivery.
  const timeLeft = (): number => deadline - Date.now();
  const ack = (state: SessionState, whole: Message): Promise<void> => {
    if (deadline === Infinity) return acknowledge(client, state, whole);
    return Promise.race([
      acknowledge(client, state, whole),
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error('ack_timeout')), Math.max(0, timeLeft())).unref()),
    ]);
  };
  let lock = acquireLock(cwd, 'deliver', sessionId);
  for (let i = 0; !lock.owned && i < 100 && timeLeft() > 0; i++) {
    await sleep(100);
    lock = acquireLock(cwd, 'deliver', sessionId);
  }
  if (!lock.owned) {
    result.error = 'another delivery is still running';
    return result;
  }
  try {
    // Split messages whose missing parts never arrived: show what came,
    // marked incomplete, instead of waiting for a later message.
    const sameRoom = (st: SessionState | null): st is SessionState =>
      Boolean(st && st.pairingId && (expectToken === undefined || st.peerToken === expectToken));
    const start = loadState(cwd, sessionId);
    if (sameRoom(start)) {
      const flushed = flushExpired(start);
      const texts: string[] = [];
      let ok = true;
      for (const whole of flushed.messages) {
        try {
          await ack(start, whole);
        } catch (e) {
          log(`acknowledge failed for incomplete ${whole.msg_id}: ${e instanceof Error ? e.message : String(e)}`);
          ok = false;
          break;
        }
        const partnerName = start.peers[whole.from_peer]?.name ?? 'a room member';
        texts.push(formatPush(whole, { mode: start.mode, partnerName }).content);
      }
      const fresh = loadState(cwd, sessionId);
      if (ok && flushed.messages.length > 0 && sameRoom(fresh) && fresh.pairingId === start.pairingId) {
        saveState(
          cwd,
          flushed.messages.reduce((st, whole) => applyIncoming(st, whole).state, flushExpired(fresh).state),
          sessionId
        );
        result.texts.push(...texts);
      }
    }

    for (const msg of [...messages].sort((a, b) => a.seq - b.seq)) {
      if (timeLeft() <= 0) {
        result.error = 'out of time; the rest stays for the next delivery';
        break;
      }
      const current = loadState(cwd, sessionId);
      if (!sameRoom(current)) {
        result.error = 'session is no longer paired to the room these messages came from';
        break;
      }
      if (msg.seq <= current.lastSeenSeq || msg.from_peer === current.peerId) {
        continue;
      }
      // One clock reading and one mode for this message, so the parts TTL and
      // the manual-mode gate cannot change between deciding and saving.
      const now = Date.now();
      const mode = current.mode;
      const absorbed = absorbPart(current, msg, now);
      if (absorbed.messages.length === 0) {
        // A part of a longer message: keep it until the rest arrives.
        saveState(cwd, absorbed.state, sessionId);
        continue;
      }
      let failed = false;
      const texts: string[] = [];
      // Carry the state through the batch, so each message's "all answers
      // are here" notice sees the answers that came before it.
      let running = { ...absorbed.state, mode };
      for (const whole of absorbed.messages) {
        try {
          await ack(current, whole);
        } catch (e) {
          log(`acknowledge failed for seq ${whole.seq}: ${e instanceof Error ? e.message : String(e)}`);
          failed = true;
          break;
        }
        const partnerName = current.peers[whole.from_peer]?.name ?? 'a room member';
        const applied = applyIncoming(running, whole, now);
        running = applied.state;
        const resumeIds = applied.resumeIds;
        texts.push(formatPush(whole, { mode, partnerName, resumeIds }).content);
      }
      if (failed) {
        result.error = 'the relay did not take the acknowledgement';
        break;
      }
      const fresh = loadState(cwd, sessionId) ?? current;
      if (fresh.pairingId !== current.pairingId || fresh.peerToken !== current.peerToken) {
        result.error = 'the session re-paired during delivery';
        break;
      }
      saveState(
        cwd,
        absorbed.messages.reduce(
          (st, whole) => ({ ...applyIncoming({ ...st, mode }, whole, now).state, mode: st.mode }),
          absorbPart(fresh, msg, now).state
        ),
        sessionId
      );
      result.texts.push(...texts);
      result.lastSeq = msg.seq;
    }
  } finally {
    lock.release();
  }
  return result;
}

/** Every message newer than afterSeq, paging through the relay's list. */
export async function fetchSince(client: RelayClient, afterSeq: number): Promise<Message[]> {
  const all: Message[] = [];
  let after = afterSeq;
  for (let page = 0; page < 20; page++) {
    const batch = await client.list(after, 100);
    all.push(...batch);
    if (batch.length < 100) break;
    after = batch[batch.length - 1]!.seq;
  }
  return all;
}

/**
 * Claude Code caps a hook's output at 10,000 characters; anything longer is
 * swapped for a file path and a 2,000-character preview that Claude is not
 * told to open. So hook output stays under this budget, and longer text goes
 * to a private file that Claude is told to read in full first.
 */
export const HOOK_CHAR_BUDGET = 8000;
const PREVIEW_CHARS = 1500;
const INBOX_KEEP_MS = 7 * 24 * 3600 * 1000;

export function fitForHook(text: string): string {
  if (text.length <= HOOK_CHAR_BUDGET) {
    return text;
  }
  const dir = path.join(homeDir(), 'inbox');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  pruneInbox(dir);
  const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}.md`);
  writeFileSync(file, text, { mode: 0o600 });
  return (
    `Handoff Hub: the room message(s) below are ${text.length} characters, too long to show here in full. ` +
    `The complete text is saved in ${file}. Read that whole file with the Read tool now (every part, if it is long), ` +
    'before you act on it or reply. Do not work from this preview alone.\n\n' +
    `Preview:\n${text.slice(0, PREVIEW_CHARS)}\n[preview ends here; the rest is in the file]`
  );
}

function pruneInbox(dir: string): void {
  try {
    const now = Date.now();
    for (const name of readdirSync(dir)) {
      const f = path.join(dir, name);
      if (now - statSync(f).mtimeMs > INBOX_KEEP_MS) {
        rmSync(f, { force: true });
      }
    }
  } catch {
    // best-effort cleanup
  }
}
