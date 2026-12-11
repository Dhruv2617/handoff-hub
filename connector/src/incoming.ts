import { RelayError, type RelayClient } from './relay-client.js';
import type { Message } from './schema.js';
import { needsAcceptGate } from './format.js';
import type { SessionState } from './state.js';
import { parsePart } from './chunk.js';

export const WAIT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ANSWERED = 200;

type Wait = SessionState['waits'][number];

export function activeWaits(waits: Wait[], now: number = Date.now()): Wait[] {
  return waits.filter((w) => w.createdAt === undefined || now - w.createdAt <= WAIT_TTL_MS);
}

/**
 * Registers a wait unless it is already satisfied by answers recorded earlier.
 * For 'all' waits, ids already answered are dropped from the wait.
 */
export function registerWait(
  state: SessionState,
  ids: string[],
  mode: 'all' | 'any',
  now: number = Date.now()
): { state: SessionState; resolved: boolean } {
  const answered = new Set(state.answeredQuestionIds ?? []);
  const waits = activeWaits(state.waits, now);
  const done = mode === 'any' ? ids.some((id) => answered.has(id)) : ids.length > 0 && ids.every((id) => answered.has(id));
  if (done) {
    return { state: { ...state, waits }, resolved: true };
  }
  const remaining = mode === 'all' ? ids.filter((id) => !answered.has(id)) : ids;
  return { state: { ...state, waits: [...waits, { ids: remaining, mode, createdAt: now }] }, resolved: false };
}

/**
 * Pure state transition for one incoming message: gated messages go to
 * pending, replies and rejections resolve waits, lastSeenSeq advances.
 */
export function applyIncoming(
  state: SessionState,
  msg: Message,
  now: number = Date.now()
): { state: SessionState; resumeIds?: string[] } {
  let pending = state.pending;
  if (state.mode === 'manual' && needsAcceptGate(msg.type)) {
    pending = { ...pending, [msg.msg_id]: msg };
  }

  const answered = new Set(state.answeredQuestionIds ?? []);
  let waits = activeWaits(state.waits, now);
  let resumeIds: string[] | undefined;
  // A reply carries the id it answers in in_reply_to (its own question_id is
  // null); a relay-made 'rejected' message points at the question via ref_msg_id.
  const resolved =
    msg.type === 'reply' ? [msg.in_reply_to] : msg.type === 'rejected' ? [msg.ref_msg_id, msg.in_reply_to] : [];
  const ids = resolved.filter((id): id is string => Boolean(id));
  if (ids.length > 0) {
    for (const id of ids) answered.add(id);
    const remaining: Wait[] = [];
    for (const w of waits) {
      if (!w.ids.some((id) => ids.includes(id))) {
        remaining.push(w);
        continue;
      }
      if (w.mode === 'any' || w.ids.every((id) => answered.has(id))) {
        resumeIds = w.ids;
      } else {
        remaining.push(w);
      }
    }
    waits = remaining;
  }

  return {
    state: {
      ...state,
      pending,
      waits,
      answeredQuestionIds: [...answered].slice(-MAX_ANSWERED),
      lastSeenSeq: Math.max(state.lastSeenSeq, msg.seq),
    },
    resumeIds,
  };
}

/** Marks a non-gated message accepted on the relay; a gated one waits for accept_message. */
export async function acknowledge(client: Pick<RelayClient, 'setStatus'>, state: SessionState, msg: Message): Promise<void> {
  if (state.mode === 'manual' && needsAcceptGate(msg.type)) {
    return;
  }
  try {
    await client.setStatus(msg.msg_id, 'accepted', undefined);
  } catch (e) {
    // A broadcast can be accepted by several members; later ones get already_set.
    if (!(e instanceof RelayError && e.code === 'already_set')) {
      throw e;
    }
  }
}

const PARTIAL_TTL_MS = 30 * 60 * 1000;

function join(p: NonNullable<SessionState['partials']>[string]): Message {
  // The part carrying the real type: part 1 normally, the last part for a
  // 'done' (sent last so it cannot close the feature before the rest).
  const base = p.first && p.first.type !== 'update' ? p.first : p.last.type !== 'update' ? p.last : (p.first ?? p.last);
  const missing: number[] = [];
  const bodies: string[] = [];
  for (let i = 1; i <= p.total; i++) {
    const body = p.parts[i];
    if (body === undefined) missing.push(i);
    else bodies.push(body);
  }
  let text = bodies.join('');
  if (missing.length > 0) {
    text += `\n\n[INCOMPLETE: part${missing.length > 1 ? 's' : ''} ${missing.join(', ')} of ${p.total} did not arrive. Ask the sender to resend.]`;
  }
  return { ...base, text, seq: Math.max(base.seq, p.last.seq) };
}

/**
 * Reassembles long messages that were sent in parts (see chunk.ts). A message
 * that is not a part passes through unchanged. A part is stored; once all
 * parts of a group are in, they come out as ONE message (type, ids and gating
 * of the first part, text of all parts joined). Groups that stay incomplete
 * for 30 minutes are delivered with an explicit [INCOMPLETE] note, never
 * dropped. Pure: callers persist the returned state.
 */
export function absorbPart(
  state: SessionState,
  msg: Message,
  now: number = Date.now()
): { state: SessionState; messages: Message[] } {
  const partials = { ...(state.partials ?? {}) };
  const out: Message[] = [];

  for (const [gid, p] of Object.entries(partials)) {
    if (now - p.createdAt > PARTIAL_TTL_MS) {
      out.push(join(p));
      delete partials[gid];
    }
  }

  const part = parsePart(msg.text);
  if (!part) {
    const next = Object.keys(partials).length > 0 ? { ...state, partials } : { ...state, partials: undefined };
    return { state: next, messages: [...out, msg] };
  }

  const key = `${msg.from_peer}:${part.groupId}`;
  const existing = partials[key] ?? { total: part.total, first: null, last: msg, parts: {}, createdAt: now };
  const updated = {
    ...existing,
    first: part.index === 1 ? msg : existing.first,
    parts: { ...existing.parts, [part.index]: part.body },
    last: msg.seq >= existing.last.seq ? msg : existing.last,
  };
  if (Object.keys(updated.parts).length >= updated.total) {
    delete partials[key];
    out.push(join(updated));
  } else {
    partials[key] = updated;
  }
  const next = Object.keys(partials).length > 0 ? { ...state, partials } : { ...state, partials: undefined };
  return { state: { ...next, lastSeenSeq: Math.max(state.lastSeenSeq, msg.seq) }, messages: out };
}

/**
 * Like flushExpired, but one entry per expired group with the key it is
 * stored under, so a caller can hand them out one at a time and persist
 * after each (dropPartial), re-checking the group is still there first.
 */
export function expiredGroups(state: SessionState, now: number = Date.now()): Array<{ key: string; message: Message }> {
  const out: Array<{ key: string; message: Message }> = [];
  for (const [key, p] of Object.entries(state.partials ?? {})) {
    if (now - p.createdAt > PARTIAL_TTL_MS) {
      out.push({ key, message: join(p) });
    }
  }
  return out;
}

/** The state without one stored split-message group. */
export function dropPartial(state: SessionState, key: string): SessionState {
  const partials = { ...(state.partials ?? {}) };
  delete partials[key];
  return Object.keys(partials).length > 0 ? { ...state, partials } : { ...state, partials: undefined };
}

/**
 * Show split-message groups whose missing parts never came (older than the
 * part TTL) even when no new message arrives to trigger absorbPart: returns
 * them joined, with the [INCOMPLETE] note, and the state without them.
 */
export function flushExpired(state: SessionState, now: number = Date.now()): { state: SessionState; messages: Message[] } {
  const partials = { ...(state.partials ?? {}) };
  const out: Message[] = [];
  for (const [gid, p] of Object.entries(partials)) {
    if (now - p.createdAt > PARTIAL_TTL_MS) {
      out.push(join(p));
      delete partials[gid];
    }
  }
  if (out.length === 0) {
    return { state, messages: [] };
  }
  const next = Object.keys(partials).length > 0 ? { ...state, partials } : { ...state, partials: undefined };
  return { state: next, messages: out };
}
