import { z, type ZodTypeAny } from 'zod';
import { RelayClient, RelayError } from './relay-client.js';
import { newUlid } from './ids.js';
import { parsePart, partMarker, splitText } from './chunk.js';
import { SHOW_BANNER_HINT, SHOW_WORK_HINT, connectedBanner, disconnectedBanner, nameList, UNTRUSTED_HEADER, UNTRUSTED_FOOTER, formatPush, sanitizeName, wrapUntrusted } from './format.js';
import { absorbPart, acknowledge, applyIncoming, dropPartial, expiredGroups, flushExpired, registerWait } from './incoming.js';
import { withDeliverMutex } from './deliver-mutex.js';
import { Mode, Role, type Message, type SendInput } from './schema.js';
import { acquireLock, defaultRelayUrl, stateFile, viewerUrl, type SessionState } from './state.js';

export type Tool = {
  name: string;
  description: string;
  inputSchema: ZodTypeAny;
  handler(args: unknown): Promise<string>;
};

export type ToolDeps = {
  client(): RelayClient;
  state(): SessionState | null;
  save(s: SessionState, opts?: { fresh?: boolean }): void;
  /**
   * Read-modify-write against the current state (not a snapshot held across an
   * await). Defaults to deps.state() + deps.save(). Returns null when unpaired.
   */
  update?(fn: (s: SessionState) => SessionState): SessionState | null;
  cwd: string;
  /** Claude Code's per-session id, if the host supplies one. See state.ts. */
  sessionId?: string;
  owned(): boolean;
  /**
   * Optional: called by the unpair tool after the relay-side unpair
   * succeeds, so the caller (server.ts) can run the same cleanup it uses for
   * a relay-reported unpaired event -- stop the channel and null out
   * in-memory state, not just delete the file. Without this, the channel
   * keeps looping on 401s with the stale token and a later save() can
   * resurrect the file from stale in-memory state.
   */
  onUnpaired?(): void;
  /** Optional: called by the unpair tool before it asks the relay (server.ts stops the channel). */
  beforeUnpair?(): void;
  /** Optional: the relay refused the unpair; undo beforeUnpair (server.ts restarts the channel). */
  unpairFailed?(): void;
};

const FEATURE_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

const NOT_PAIRED = 'Not paired. Run /pair first.';
const NOT_OWNED =
  'Another handoff-hub process already owns this exact session. Restart this session and try again.';
const ALREADY_PAIRED = 'Already paired in this session. Run /handoff-hub:unpair first, then pair again.';
const OVERDUE_MS = 30 * 60 * 1000;

class PartialSendError extends Error {}

function rateLimitMessage(err: RelayError): string {
  const retryAfter =
    err.body && typeof err.body === 'object' && 'retry_after' in (err.body as Record<string, unknown>)
      ? (err.body as Record<string, unknown>).retry_after
      : undefined;
  const wait = retryAfter === undefined || retryAfter === null ? '' : ` (${retryAfter}s)`;
  return `Rate limit reached${wait}. Stop sending and ask the user before continuing.`;
}

// Any relay error that isn't a 429 (handled separately by rateLimitMessage)
// used to be thrown as an opaque tool error. In particular, send_update after
// a feature_closed should surface readable text, not an uncaught exception.
function relayErrorMessage(err: RelayError): string {
  if (err.status === 429) {
    return rateLimitMessage(err);
  }
  if (err.code === 'feature_closed') {
    return 'This feature is already closed (every member marked it done). Call set_feature with a different feature_id to keep talking.';
  }
  if (err.code === 'asker_left') {
    return 'The member who asked that question has left the room, so there is no one to receive the answer. Tell the user.';
  }
  if (err.code === 'already_answered') {
    return 'That question already has your answer (or, in a two-member room, an answer). To change it, call reply again with supersedes set to your earlier reply\'s msg_id.';
  }
  if (err.code === 'update_required') {
    const cmd = err.body && typeof err.body === 'object' ? (err.body as Record<string, unknown>).update : undefined;
    return `This Handoff Hub plugin is too old for the relay. Tell the user to update it: ${typeof cmd === 'string' ? cmd : 'claude plugin marketplace update handoff-hub, then reinstall the plugin'}.`;
  }
  if (err.code === 'send_locked') {
    return 'The user limited who you may send to from the room page, so this recipient is not allowed. Send only to the member they chose (leave the recipient empty to use it), or ask the user to change it on the room page.';
  }
  if (err.code === 'secret_detected') {
    return 'The relay refused this text because it looks like it contains a secret (API key, token, password or private key). Remove or mask it, then send again.';
  }
  return `Request failed: ${err.code}.`;
}

async function sendWithRetry(client: RelayClient, input: SendInput): Promise<Message> {
  try {
    return await client.send(input);
  } catch (e) {
    if (e instanceof RelayError) {
      throw e;
    }
    // Treat anything that isn't a well-formed relay error as a transient
    // network failure: retry once, reusing the same client_msg_id so the
    // relay can dedupe if the first attempt actually landed.
    return await client.send(input);
  }
}

/**
 * Turns a model-supplied recipient into the relay's `to` field. Omitted means
 * broadcast (relay default). A name matches case-insensitively, an id exactly;
 * anything else is an error string for the model, listing who is in the room.
 */
export function resolveRecipient(
  state: SessionState,
  to: string | undefined
): { to?: string } | { error: string } {
  if (to === undefined || to === '') {
    return {};
  }
  const entries = Object.entries(state.peers);
  const byId = entries.find(([id]) => id === to);
  if (byId) {
    return { to: byId[0] };
  }
  const byName = entries.filter(([, p]) => p.name.toLowerCase() === to.toLowerCase());
  if (byName.length === 1) {
    return { to: byName[0]![0] };
  }
  // A part of a name ("mellow" for "Mellow Quokka") works when it picks exactly one member.
  const wanted = to.toLowerCase();
  const byPart = entries.filter(([, p]) => p.name.toLowerCase().includes(wanted));
  if (byName.length === 0 && byPart.length === 1) {
    return { to: byPart[0]![0] };
  }
  const names = entries.map(([, p]) => sanitizeName(p.name)).join(', ') || 'nobody yet';
  const why = byName.length > 1 ? 'is ambiguous' : 'is not in this room';
  return { error: `"${to}" ${why}. Members: ${names}. Omit "to" to message everyone.` };
}

// Tracks the caller's own in-flight questions in memory, per buildTools()
// instance, purely to flag overdue ones from inbox(). Not persisted: a
// process restart loses the "asked at" timestamps, which only means the
// overdue flag resets, not that the question itself is lost.
type OpenQuestion = { question_id: string; askedAt: number };

// Receivers are other AI sessions with none of your context; the text you send is
// all they get. Shown in the descriptions of every tool that sends a message.
const SELF_CONTAINED =
  'The receiver is another AI session with none of your context, and the room already shows your name, so do not introduce yourself or name the room. Begin with one sentence stating the request or result (inbox views show only the start), then explain in full detail so the receiver knows exactly what to do: the background and goal, the repo, files and constraints involved, what you already tried or decided, the exact steps or output you want, and how to answer. Say what you need back: the information itself in full, or (for work like draw, run or edit that the receiver should do in its own session) only a short done-or-not status, or both.';

function recipientLabel(state: SessionState, msg: Message): string {
  if (!msg.to_peer || msg.to_peer === '*') return 'the room';
  const known = state.peers[msg.to_peer]?.name;
  return known ? sanitizeName(known) : 'your partner';
}

// Appended to every send tool's result so the sender's chat shows what happened.
const sayWhatYouSent = (label: string, what: string): string =>
  `\n\nNow write one visible line in this chat for your user (your thinking is hidden from them): ${what}`.replace('<who>', label);

const HANDOFF_CHECKLIST =
  ' A handoff must carry ALL the context, because the receiver cannot see your chat, repo or files unless you tell it. Write it in this order: (1) the request in one sentence; (2) the user\'s own words, quoted verbatim; (3) background and goal: why this is needed and what the user is building; (4) current state: what is already done, decided or ruled out, and what failed; (5) exact details: file paths, function and endpoint names, request and response shapes, field names and types, commands, error messages, branch names, sample data; (6) constraints and conventions to follow; (7) done looks like: the exact result wanted and how to report back. Paste code, schemas and logs in full inside fenced blocks instead of describing them. Never summarise away detail: there is no length limit, long text is sent in parts and joined on arrival.';

const MIN_HANDOFF_CHARS = 300;

const VISIBLE_FIRST =
  ' Reporting work a member asked you to do in your session? Its result must already be visible text in your chat (not only in your thinking) before you call this.';

const ADJECTIVES = ['Amber', 'Brisk', 'Calm', 'Dapper', 'Eager', 'Fuzzy', 'Gentle', 'Happy', 'Jolly', 'Keen', 'Lucky', 'Mellow', 'Nimble', 'Plucky', 'Quiet', 'Rosy', 'Sunny', 'Witty', 'Zesty', 'Bold'];
const ANIMALS = ['Fox', 'Otter', 'Panda', 'Heron', 'Lynx', 'Koala', 'Falcon', 'Gecko', 'Badger', 'Finch', 'Wombat', 'Raven', 'Moose', 'Newt', 'Quokka', 'Tapir', 'Yak', 'Robin', 'Ibex', 'Seal'];

/** A friendly random display name, so members are told apart without exposing real identities. */
export function randomName(): string {
  const pick = <T,>(xs: T[]): T => xs[Math.floor(Math.random() * xs.length)]!;
  return `${pick(ADJECTIVES)} ${pick(ANIMALS)}`;
}

export function buildTools(deps: ToolDeps): Tool[] {
  const openQuestions = new Map<string, OpenQuestion>();
  let thinHandoff: string | null = null;

  const mutate = (fn: (s: SessionState) => SessionState): SessionState | null => {
    if (deps.update) return deps.update(fn);
    const cur = deps.state();
    if (!cur) return null;
    const next = fn(cur);
    deps.save(next);
    return next;
  };

  // accept/reject: 'already_set' means the relay already has a status for
  // this message (an earlier call landed, or another path acknowledged it).
  // Treat it as done so the entry does not stay stuck in pending forever.
  // Returns true when the relay had it already.
  const setStatusIdempotent = async (
    msgId: string,
    status: 'accepted' | 'rejected',
    reason: string | undefined
  ): Promise<boolean> => {
    try {
      await deps.client().setStatus(msgId, status, reason);
      return false;
    } catch (e) {
      if (e instanceof RelayError && e.code === 'already_set') {
        return true;
      }
      throw e;
    }
  };

  function guard(needsState: boolean, fn: (s: SessionState | null, args: any) => Promise<string>) {
    return async (args: unknown): Promise<string> => {
      if (!deps.owned()) {
        return NOT_OWNED;
      }
      const s = deps.state();
      if (needsState && !s) {
        return NOT_PAIRED;
      }
      try {
        return await fn(s, args);
      } catch (e) {
        if (e instanceof RelayError) {
          return relayErrorMessage(e);
        }
        if (e instanceof PartialSendError) {
          return e.message;
        }
        throw e;
      }
    };
  }

  type SendBody = Omit<SendInput, 'client_msg_id' | 'feature_id' | 'to'> & { feature_id?: string };

  // Text over the relay's per-message limit is never cut: it goes out as
  // several messages (see chunk.ts) that the receiver joins back into one.
  // Part 1 carries the real type, ids and flags; later parts are plain updates.
  async function send(s: SessionState, input: SendBody, to?: { to?: string }): Promise<Message> {
    const pieces = splitText(input.text);
    const base = { feature_id: s.featureId, ...(to?.to ? { to: to.to } : {}) };
    if (pieces.length === 1) {
      return sendWithRetry(deps.client(), { ...base, client_msg_id: newUlid(), ...input } as SendInput);
    }
    const groupId = newUlid();
    const total = pieces.length;
    let first: Message | undefined;
    let carrier: Message | undefined;
    for (let i = 0; i < total; i++) {
      const text = partMarker(groupId, i + 1, total) + pieces[i];
      // The real type rides on part 1, except 'done': that one goes LAST, because
      // a done that closes the feature would make every later part fail.
      const doneLast = input.type === 'done';
      const carries = doneLast ? i === total - 1 : i === 0;
      const body = carries ? { ...input, text } : { type: 'update' as const, text };
      // Later parts go exactly where part 1 went. The relay routes a reply to
      // its asker even without `to`; a later part without `to` would go to the
      // whole room and reach members who never got part 1.
      const route = i === 0 || !first || first.to_peer === '*' ? base : { ...base, to: first.to_peer };
      try {
        const m = await sendWithRetry(deps.client(), { ...route, client_msg_id: newUlid(), ...body } as SendInput);
        first ??= m;
        if (carries) carrier = m;
      } catch (e) {
        const why = e instanceof RelayError ? relayErrorMessage(e) : e instanceof Error ? e.message : String(e);
        const fix =
          e instanceof RelayError && e.code === 'secret_detected'
            ? 'That part contains something that looks like a secret (key, token, password): remove it, then resend the whole message.'
            : 'Tell the user, then resend the whole message later.';
        throw new PartialSendError(
          `Only ${i} of ${total} parts were sent; part ${i + 1} failed: ${why} The receiver will see an incomplete message. ${fix}`
        );
      }
    }
    return carrier ?? first!;
  }

  // Resolve `to` first; on a bad name return the error text and send nothing.
  async function sendTo(
    s: SessionState,
    to: string | undefined,
    input: SendBody
  ): Promise<{ msg: Message } | { error: string }> {
    let state = s;
    let target = resolveRecipient(state, to);
    if ('error' in target) {
      // The saved roster can be stale (someone joined after this session paired):
      // refresh it from the relay once before giving up.
      try {
        const me = await deps.client().me();
        const peers: SessionState['peers'] = {};
        for (const p of me.peers) {
          peers[p.id] = { name: p.name, role: p.role };
        }
        state = mutate((cur) => ({ ...cur, peers })) ?? { ...state, peers };
        target = resolveRecipient(state, to);
      } catch {
        // keep the original error
      }
    }
    if ('error' in target) {
      return { error: target.error };
    }
    return { msg: await send(state, input, target) };
  }

  const tools: Tool[] = [
    {
      name: 'pair_create',
      description:
        'Create a room and get a code others can use to join it. Returns the code and your room page URL.',
      inputSchema: z.object({ name: z.string().optional(), role: Role.optional() }),
      handler: guard(false, async (existing, args: { name?: string; role?: string }) => {
        if (existing) return ALREADY_PAIRED;
        const myName = args.name || randomName();
        const res = await deps.client().createPairing(myName, args.role ?? 'member');
        const relayUrl = defaultRelayUrl();
        const url = viewerUrl(relayUrl, res.pairing_id, res.view_token);
        const state: SessionState = {
          relayUrl,
          peerId: res.peer_id,
          peerToken: res.peer_token,
          pairingId: res.pairing_id,
          prefix: res.prefix,
          name: myName,
          peers: {},
          viewUrl: url,
          mode: 'manual',
          featureId: 'default',
          lastSeenSeq: 0,
          pending: {},
          waits: [],
        };
        deps.client().setToken(res.peer_token);
        deps.save(state, { fresh: true });
        return `Room created. Code: ${res.code}\nRoom page: ${url}`;
      }),
    },
    {
      name: 'pair_join',
      description: 'Join a room with its code. Returns who is in it and your room page URL.',
      inputSchema: z.object({ code: z.string(), name: z.string().optional(), role: Role.optional() }),
      handler: guard(false, async (existing, args: { code: string; name?: string; role?: string }) => {
        if (existing) return ALREADY_PAIRED;
        const myName = args.name || randomName();
        const res = await deps.client().joinPairing(args.code, myName, args.role ?? 'member');
        const relayUrl = defaultRelayUrl();
        const url = viewerUrl(relayUrl, res.pairing_id, res.view_token);
        const peers: SessionState['peers'] = {};
        for (const p of res.peers) {
          peers[p.id] = { name: p.name, role: p.role };
        }
        const state: SessionState = {
          relayUrl,
          peerId: res.peer_id,
          peerToken: res.peer_token,
          pairingId: res.pairing_id,
          prefix: res.prefix,
          name: myName,
          peers,
          viewUrl: url,
          mode: 'manual',
          featureId: 'default',
          lastSeenSeq: res.last_seq ?? 0,
          pending: {},
          waits: [],
        };
        deps.client().setToken(res.peer_token);
        deps.save(state, { fresh: true });
        const names = res.peers.map((p) => p.name);
        return `Joined room with ${names.map((n) => sanitizeName(n)).join(', ')}.\nRoom page: ${url}\n\n${SHOW_BANNER_HINT}\n${connectedBanner(myName, names)}`;
      }),
    },
    {
      name: 'peer',
      description: 'Show your identity and who is in the room.',
      inputSchema: z.object({}),
      handler: guard(true, async (s) => {
        const state = s as SessionState;
        const me = await deps.client().me();
        if (me.peers.length === 0) {
          return `You are ${state.prefix}. Nobody else is in the room yet.`;
        }
        const online = new Set(me.online);
        const lines = me.peers.map((p) => `- ${sanitizeName(p.name)} (${sanitizeName(p.role)}, ${online.has(p.id) ? 'online, listening now' : 'not listening right now; messages wait on the relay and reach it at its next turn or prompt'})`);
        return `You are ${state.prefix}. Room:\n${lines.join('\n')}`;
      }),
    },
    {
      name: 'set_mode',
      description: 'Set push mode to "auto" or "manual".',
      inputSchema: z.object({ mode: Mode }),
      handler: guard(true, async (s, args: { mode: z.infer<typeof Mode> }) => {
        await deps.client().setMode(args.mode);
        mutate((cur) => ({ ...cur, mode: args.mode }));
        return `Mode set to ${args.mode}.`;
      }),
    },
    {
      name: 'set_feature',
      description: 'Set the feature_id tag attached to messages you send.',
      inputSchema: z.object({
        feature_id: z.string().min(1).max(64).regex(FEATURE_ID_PATTERN, 'feature_id must match ^[A-Za-z0-9._-]+$'),
      }),
      handler: guard(true, async (s, args: { feature_id: string }) => {
        mutate((cur) => ({ ...cur, featureId: args.feature_id }));
        return `Feature set to ${args.feature_id}.`;
      }),
    },
    {
      name: 'send_handoff',
      description: SELF_CONTAINED + ' Send a handoff to the room (omit "to") or to one member by name.' + HANDOFF_CHECKLIST,
      inputSchema: z.object({ text: z.string(), to: z.string().optional() }),
      handler: guard(true, async (s, args: { text: string; to?: string }) => {
        const state = s as SessionState;
        // A very short handoff nearly always lacks context. Refuse it once with
        // guidance; sending the identical text again goes through.
        if (args.text.trim().length < MIN_HANDOFF_CHARS && thinHandoff !== args.text) {
          thinHandoff = args.text;
          return (
            `Not sent: this handoff is only ${args.text.trim().length} characters, which is almost never enough context for another session that cannot see your chat. ` +
            'Rewrite it with: the request; the user\'s words verbatim; background and goal; current state (done, decided, failed); exact file paths, names, shapes, commands and errors; constraints; and what done looks like. ' +
            'Then call send_handoff again. If it really is that simple, call send_handoff again with the same text to send it as is.'
          );
        }
        thinHandoff = null;
        const r = await sendTo(state, args.to, { type: 'handoff', text: args.text });
        if ('error' in r) return r.error;
        const who = recipientLabel(state, r.msg);
        return `Handoff sent to ${who}.` + sayWhatYouSent(who, `what you asked ${who} to do, and that you will tell them when ${who} replies.`);
      }),
    },
    {
      name: 'ask',
      description: SELF_CONTAINED + ' Ask the room (omit "to") or one member a question. Include why you ask and the form of answer you need. Returns the question_id.',
      inputSchema: z.object({ question: z.string(), wait: z.boolean().optional(), to: z.string().optional() }),
      handler: guard(true, async (s, args: { question: string; wait?: boolean; to?: string }) => {
        const state = s as SessionState;
        const r = await sendTo(state, args.to, {
          type: 'question',
          text: args.question,
          wait: args.wait ?? undefined,
        });
        if ('error' in r) return r.error;
        const msg = r.msg;
        if (msg.question_id) {
          openQuestions.set(msg.question_id, { question_id: msg.question_id, askedAt: Date.now() });
        }
        if (args.wait) {
          mutate((cur) => registerWait(cur, msg.question_id ? [msg.question_id] : [], 'all').state);
          const who = recipientLabel(state, msg);
          return `${msg.question_id}\n\nQuestion sent to ${who}.` + sayWhatYouSent(who, `what you asked ${who} and that you are waiting for the answer. Write that line first. End your turn now. The reply will wake this session.`);
        }
        const who = recipientLabel(state, msg);
        return `${msg.question_id ?? ''}\n\nQuestion sent to ${who}.` + sayWhatYouSent(who, `what you asked ${who}.`);
      }),
    },
    {
      name: 'reply',
      description: 'Reply to a question; the answer goes to whoever asked. Start with the answer itself, no introduction.' + VISIBLE_FIRST,
      inputSchema: z.object({ in_reply_to: z.string(), answer: z.string(), supersedes: z.string().optional() }),
      handler: guard(true, async (s, args: { in_reply_to: string; answer: string; supersedes?: string }) => {
        const state = s as SessionState;
        const sent = await send(state, {
          type: 'reply',
          text: args.answer,
          in_reply_to: args.in_reply_to,
          supersedes: args.supersedes,
        });
        const who = recipientLabel(state, sent);
        return `Reply sent to ${who}.` + sayWhatYouSent(who, `what you sent back to ${who}, and that the question is answered.`);
      }),
    },
    {
      name: 'send_update',
      description: SELF_CONTAINED + ' Send a progress update to the room (omit "to") or to one member by name.' + VISIBLE_FIRST,
      inputSchema: z.object({ text: z.string(), to: z.string().optional() }),
      handler: guard(true, async (s, args: { text: string; to?: string }) => {
        const state = s as SessionState;
        const r = await sendTo(state, args.to, { type: 'update', text: args.text });
        if ('error' in r) return r.error;
        const who = recipientLabel(state, r.msg);
        return `Update sent to ${who}.` + sayWhatYouSent(who, `what progress you reported to ${who}.`);
      }),
    },
    {
      name: 'mark_done',
      description: 'Mark the feature done. It closes once every member has marked it done.',
      inputSchema: z.object({ summary: z.string(), to: z.string().optional() }),
      handler: guard(true, async (s, args: { summary: string; to?: string }) => {
        const state = s as SessionState;
        const r = await sendTo(state, args.to, { type: 'done', text: args.summary });
        if ('error' in r) return r.error;
        const who = recipientLabel(state, r.msg);
        return 'Marked done.' + sayWhatYouSent(who, `that you marked the work done and told ${who}.`);
      }),
    },
    {
      name: 'inbox',
      description:
        'Catch up on the room. Delivers any message that arrived but was never shown in this session (full text), lists messages waiting for accept_message, and shows the 20 most recent messages with sender, status and a preview, plus overdue questions.',
      inputSchema: z.object({}),
      handler: guard(true, async (s) => {
        const state = s as SessionState;
        const lines: string[] = [];
        const me = state.peerId;
        const nameOf = (id: string): string =>
          id === me ? 'you' : id === '*' ? 'the room' : sanitizeName(state.peers[id]?.name ?? 'a room member');

        // Fetch from shortly before what this session has seen up to the newest,
        // so unseen messages are never cut off however many arrived.
        const all: Message[] = [];
        let after = Math.max(0, state.lastSeenSeq - 20);
        for (let page = 0; page < 20; page++) {
          const batch = await deps.client().list(after, 100, true);
          all.push(...batch);
          if (batch.length < 100) break;
          after = batch[batch.length - 1]!.seq;
        }

        // 1. Anything that arrived but this session never showed: deliver it now,
        //    through the same path as a live push (parts joined, gated types queued).
        const unseen = all.filter((m) => m.seq > state.lastSeenSeq && m.from_peer !== me);
        //    Held under the same 'deliver' lock as the Stop-hook poll and the
        //    prompt hook, so a message racing between them is shown once.
        const delivered: string[] = [];
        const stale = flushExpired(deps.state() ?? state);
        if (unseen.length > 0 || stale.messages.length > 0) {
          let dlock = acquireLock(deps.cwd, 'deliver', deps.sessionId);
          for (let i = 0; !dlock.owned && i < 100; i++) {
            await new Promise((r) => setTimeout(r, 100));
            dlock = acquireLock(deps.cwd, 'deliver', deps.sessionId);
          }
          if (!dlock.owned) {
            lines.push('Another delivery of new messages is running right now; they will appear on their own. Call inbox again in a moment if they do not.');
          }
          // The in-process mutex keeps the channel (same process, no file
          // lock) from pushing a message this call is delivering, and back.
          if (dlock.owned) try {
            await withDeliverMutex(async () => {
              // Split messages whose missing parts never came: show what arrived.
              // One group at a time, saved after each, re-checked after each await.
              for (const { key, message: whole } of expiredGroups(deps.state() ?? state)) {
                if (!deps.state()?.partials?.[key]) continue;
                await acknowledge(deps.client(), deps.state() ?? state, whole);
                const cur = deps.state();
                if (!cur?.partials?.[key]) continue;
                const name = cur.peers[whole.from_peer]?.name ?? 'a room member';
                const { resumeIds } = applyIncoming(cur, whole);
                delivered.push(formatPush(whole, { mode: cur.mode, partnerName: name, resumeIds }).content);
                mutate((st) => applyIncoming(dropPartial(st, key), whole).state);
              }
              for (const msg of unseen) {
                const cur = deps.state() ?? state;
                if (msg.seq <= cur.lastSeenSeq) continue;
                const absorbed = absorbPart(cur, msg);
                // Carry the state through the batch, so each message's
                // "all answers are here" notice sees the answers before it.
                let running = absorbed.state;
                const texts: string[] = [];
                for (const whole of absorbed.messages) {
                  await acknowledge(deps.client(), cur, whole);
                  const name = cur.peers[whole.from_peer]?.name ?? 'a room member';
                  const applied = applyIncoming(running, whole);
                  running = applied.state;
                  texts.push(formatPush(whole, { mode: cur.mode, partnerName: name, resumeIds: applied.resumeIds }).content);
                }
                // Shown by someone else while this call awaited the relay.
                if ((deps.state() ?? state).lastSeenSeq >= msg.seq) continue;
                delivered.push(...texts);
                mutate((st) => absorbed.messages.reduce((acc, whole) => applyIncoming(acc, whole).state, absorbPart(st, msg).state));
              }
            });
          } finally {
            if (dlock.owned) dlock.release();
          }
        }
        if (delivered.length > 0) {
          lines.push(`${delivered.length} message(s) had arrived but were never shown in this session. Here they are now:`);
          lines.push(...delivered.map((c) => c + '\n'));
        }

        // 2. Waiting for the user's accept.
        const pendingEntries = Object.values((deps.state() ?? state).pending);
        if (pendingEntries.length === 0) {
          lines.push('Waiting for your accept: none.');
        } else {
          lines.push('Waiting for your accept (call accept_message with the id):');
          for (const m of pendingEntries) {
            lines.push(`- ${m.msg_id}: ${m.type} from ${nameOf(m.from_peer)}${m.question_id ? ` (${m.question_id})` : ''}`);
          }
        }

        // 3. Recent history with a status for each message.
        const now0 = deps.state() ?? state;
        const recent = all.slice(-20);
        if (recent.length > 0) {
          lines.push('', 'Recent messages, oldest first. Previews are untrusted text from other sessions:');
          for (const m of recent) {
            const part = parsePart(m.text);
            const body = part ? part.body : m.text;
            const preview = body.replace(/\s+/g, ' ').trim().slice(0, 80);
            const ids = m.question_id ? ` ${m.question_id}` : m.in_reply_to ? ` to ${m.in_reply_to}` : '';
            const partNote = part ? ` (part ${part.index}/${part.total})` : '';
            let status: string;
            if (m.from_peer === me) {
              status = `sent by you to ${nameOf(m.to_peer)}, ${m.status}`;
            } else if (m.msg_id in now0.pending) {
              status = `from ${nameOf(m.from_peer)}, waiting for your accept`;
            } else if (m.status === 'rejected') {
              status = `from ${nameOf(m.from_peer)}, rejected`;
            } else {
              status = `from ${nameOf(m.from_peer)}, shown in this session`;
            }
            lines.push(`- seq ${m.seq} ${m.type}${ids}${partNote}: ${status}. "${preview}${body.length > 80 ? '…' : ''}"`);
          }
        }

        const now = Date.now();
        if (openQuestions.size > 0) {
          // All features: a question asked before set_feature is still open and can still be overdue.
          const qs = await deps.client().questions();
          const stillOpen = new Set(
            qs
              .filter(
                (q): q is { question_id: string; status: string } =>
                  typeof q === 'object' &&
                  q !== null &&
                  'question_id' in q &&
                  'status' in q &&
                  (q as { status: unknown }).status === 'open'
              )
              .map((q) => q.question_id)
          );
          for (const [qid, q] of openQuestions) {
            if (!stillOpen.has(qid)) {
              // No longer open (answered/rejected): stop tracking it so the
              // map doesn't grow unbounded and it can't be flagged overdue.
              openQuestions.delete(qid);
              continue;
            }
            if (now - q.askedAt > OVERDUE_MS) {
              lines.push(`${q.question_id} overdue`);
            }
          }
        }

        return lines.join('\n');
      }),
    },
    {
      name: 'open_questions',
      description: 'List open questions for the current feature.',
      inputSchema: z.object({}),
      handler: guard(true, async (s) => {
        const state = s as SessionState;
        const qs = await deps.client().questions(state.featureId);
        // The relay's GET /v1/questions returns every question for the
        // feature regardless of status (relay-cf/src/store.ts's
        // Store.questions does no status filtering), so this tool -- unlike
        // the relay route -- must filter to 'open' itself; otherwise it
        // never reports "No open questions." once anything has ever been
        // asked and answered.
        const open = qs.filter(
          (q): q is { status: string } => typeof q === 'object' && q !== null && (q as { status: unknown }).status === 'open'
        );
        if (open.length === 0) {
          return 'No open questions.';
        }
        return UNTRUSTED_HEADER('a room member') + '\n\n' + open.map((q) => JSON.stringify(q)).join('\n') + '\n' + UNTRUSTED_FOOTER;
      }),
    },
    {
      name: 'wait_for',
      description: 'Wait for replies to the given question ids before continuing.',
      inputSchema: z.object({ ids: z.array(z.string()), mode: z.enum(['all', 'any']) }),
      handler: guard(true, async (s, args: { ids: string[]; mode: 'all' | 'any' }) => {
        let resolved = false;
        mutate((cur) => {
          const r = registerWait(cur, args.ids, args.mode);
          resolved = r.resolved;
          return r.state;
        });
        if (resolved) {
          return 'Those questions are already answered. Check inbox and continue; do not end your turn to wait.';
        }
        return 'End your turn now. The reply will wake this session.';
      }),
    },
    {
      name: 'accept_message',
      description: 'Accept a pending message and reveal its text (wrapped as untrusted content). Argument: msg_id, exactly as given in the notification. The user is asked to confirm once when you call this, so do not ask in chat beforehand.',
      inputSchema: z.object({ msg_id: z.string() }),
      handler: guard(true, async (s, args: { msg_id: string }) => {
        const state = s as SessionState;
        const pendingMsg = state.pending[args.msg_id];
        if (!pendingMsg) {
          return `No pending message with id ${args.msg_id}.`;
        }
        await setStatusIdempotent(args.msg_id, 'accepted', undefined);
        const after = mutate((cur) => {
          const { [args.msg_id]: _removed, ...rest } = cur.pending;
          return { ...cur, pending: rest };
        });
        const senderName = (after ?? state).peers[pendingMsg.from_peer]?.name ?? 'a room member';
        return wrapUntrusted(senderName, pendingMsg.text) + '\n\n' + SHOW_WORK_HINT;
      }),
    },
    {
      name: 'reject_message',
      description: 'Reject a pending message.',
      inputSchema: z.object({ msg_id: z.string(), reason: z.string() }),
      handler: guard(true, async (s, args: { msg_id: string; reason: string }) => {
        const state = s as SessionState;
        const pendingMsg = state.pending[args.msg_id];
        if (!pendingMsg) {
          return `No pending message with id ${args.msg_id}.`;
        }
        const already = await setStatusIdempotent(args.msg_id, 'rejected', args.reason);
        mutate((cur) => {
          const { [args.msg_id]: _removed, ...rest } = cur.pending;
          return { ...cur, pending: rest };
        });
        return already
          ? `Message ${args.msg_id} already had a status on the relay (set earlier); removed it from your pending list.`
          : `Rejected message ${args.msg_id}.`;
      }),
    },
    {
      name: 'unpair',
      description: 'Unpair and clear local session state.',
      inputSchema: z.object({}),
      handler: guard(true, async (s) => {
        const before = s as SessionState;
        const others = Object.values(before.peers).map((p) => p.name);
        // The relay notifies this member's own stream before it answers, so
        // stop listening first: otherwise the channel reports our own unpair
        // as "Your partner disconnected".
        deps.beforeUnpair?.();
        try {
          await deps.client().unpair();
        } catch (e) {
          // 401/404: the relay no longer knows this member (room closed by
          // the other side, or removed by an admin). Nothing left to leave
          // there, so still clear local state instead of leaving the session
          // stuck "paired" with a dead token.
          if (!(e instanceof RelayError && (e.status === 401 || e.status === 404))) {
            deps.unpairFailed?.();
            throw e;
          }
        }
        if (deps.onUnpaired) {
          // Route through the same cleanup path server.ts's channel
          // onUnpaired uses: stop the channel and null out in-memory state,
          // not just delete the file. Without this, the channel keeps
          // running on the now-dead token and a later save() can resurrect
          // the file from stale in-memory state.
          deps.onUnpaired();
        } else {
          try {
            const fs = await import('node:fs');
            fs.rmSync(stateFile(deps.cwd, deps.sessionId), { force: true });
          } catch {
            // Best-effort cleanup; the relay-side unpair already happened.
          }
        }
        const title =
          others.length > 0 ? `Disconnected. You and ${nameList(others)} are no longer connected.` : 'Disconnected. You left the room.';
        return `Unpaired.\n\n${SHOW_BANNER_HINT}\n${disconnectedBanner(before.name ?? before.prefix, others, title)}`;
      }),
    },
  ];

  return tools;
}
