import { RelayError, type RelayClient } from './relay-client.js';
import type { Message } from './schema.js';
import { needsAcceptGate } from './format.js';
import type { SessionState } from './state.js';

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
