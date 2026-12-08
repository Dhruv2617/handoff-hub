import { RelayError, type RelayClient } from './relay-client.js';
import type { Message } from './schema.js';
import type { SessionState } from './state.js';
import { formatPush, needsAcceptGate, type FormattedPush } from './format.js';

export type ChannelDeps = {
  client: RelayClient;
  getState(): SessionState;
  save(s: SessionState): void;
  push(p: FormattedPush): Promise<void>;
  /**
   * Optional: called when the relay reports the partner unpaired, before the
   * "disconnected" notice is pushed. server.ts uses this to delete the
   * persisted state file and stop the channel; not exercised by the
   * streamed-message tests in channel.test.ts.
   */
  onUnpaired?(): void;
};

/**
 * Drives the push loop: subscribes to RelayClient.stream and, for each new
 * message, updates local session state (pending/waits/lastSeenSeq) and pushes
 * a formatted notification to the paired Claude session.
 */
export function startChannel(deps: ChannelDeps): { stop(): void } {
  // Tracks question_ids we've seen answered (via an incoming reply) during
  // this channel's lifetime, so an 'all' wait can be resolved incrementally
  // across multiple streamed messages. Not persisted: a restart loses partial
  // progress on a multi-id wait, which only means it waits for all ids again.
  const answeredQuestionIds = new Set<string>();

  // relay-client.ts's stream() reader loop can call onMessage several times
  // synchronously in the same tick (one chunk holding multiple SSE events),
  // with no await between calls. Chaining each call onto the previous one's
  // completion ensures call N+1 never reads state until call N has finished
  // mutating it (including its deps.save), so concurrent invocations never
  // race on a stale `state` snapshot.
  let queue: Promise<void> = Promise.resolve();

  const onMessage = (msg: Message): void => {
    queue = queue.then(() => handleMessage(msg)).catch((err) => {
      // A failure here (most likely deps.push rejecting) must not become an
      // unhandled rejection, and must not be silently swallowed: the
      // message in question may not have been delivered.
      console.error('[channel] failed to handle incoming message', err);
    });
  };

  const handleMessage = async (msg: Message): Promise<void> => {
    let state = deps.getState();
    if (msg.seq <= state.lastSeenSeq) {
      return;
    }
    // The room page can flip this member between manual and auto, so the relay
    // holds the truth. Best-effort: on failure keep the last known mode.
    try {
      const me = await deps.client.me();
      const relayMode = me.peer?.mode;
      if (relayMode && relayMode !== state.mode) {
        state = { ...state, mode: relayMode };
        deps.save(state);
      }
    } catch {
      // keep local mode
    }

    let pending = state.pending;
    if (state.mode === 'manual' && needsAcceptGate(msg.type)) {
      pending = { ...pending, [msg.msg_id]: msg };
    } else {
      try {
        await deps.client.setStatus(msg.msg_id, 'accepted', undefined);
      } catch (e) {
        // A broadcast can be accepted by several members; the relay answers
        // later ones with already_set. That is not a delivery failure.
        if (!(e instanceof RelayError && e.code === 'already_set')) {
          throw e;
        }
      }
    }

    let resumeIds: string[] | undefined;
    let waits = state.waits;
    // A real `reply` message (see backend/src/hh_relay/schema.py's Message
    // and store.py's reply-construction) always has question_id: null -- the
    // id of the question it answers is carried in in_reply_to instead.
    // question_id is only ever set on the *question* message itself. So the
    // id that resolves a wait_for/ask(wait=true) is in_reply_to for a reply,
    // never msg.question_id.
    const answeredQuestionId = msg.type === 'reply' ? msg.in_reply_to : null;
    if (answeredQuestionId) {
      answeredQuestionIds.add(answeredQuestionId);
      const remaining: SessionState['waits'] = [];
      for (const w of state.waits) {
        if (!w.ids.includes(answeredQuestionId)) {
          remaining.push(w);
          continue;
        }
        const satisfied = w.mode === 'any' || w.ids.every((id) => answeredQuestionIds.has(id));
        if (satisfied) {
          resumeIds = w.ids;
        } else {
          remaining.push(w);
        }
      }
      waits = remaining;
    }

    const partnerName = state.peers[msg.from_peer]?.name ?? 'a room member';
    const formatted = formatPush(msg, { mode: state.mode, partnerName, resumeIds });

    // Push before persisting lastSeenSeq/pending/waits: if push throws, the
    // message must not be marked as seen/delivered, so a retry/redelivery
    // path can still pick it up later.
    await deps.push(formatted);

    deps.save({
      ...state,
      pending,
      waits,
      lastSeenSeq: msg.seq,
    });
  };

  const onUnpaired = (): void => {
    deps.onUnpaired?.();
    void deps.push({ content: 'Your partner disconnected (unpaired).', meta: {} });
  };

  // The relay's SSE stream emits 'paired' for every member that appears after
  // this stream opened and 'left' for every member that goes away; mirror both
  // into the persisted roster so names resolve for pushes, inbox and hooks.
  const onPaired = (peer: { id: string; name: string; role: string }): void => {
    const state = deps.getState();
    const known = state.peers[peer.id];
    if (known && known.name === peer.name && known.role === peer.role) {
      return;
    }
    deps.save({ ...state, peers: { ...state.peers, [peer.id]: { name: peer.name, role: peer.role } } });
  };
  const onLeft = (peerId: string): void => {
    const state = deps.getState();
    if (!(peerId in state.peers)) {
      return;
    }
    const { [peerId]: _gone, ...rest } = state.peers;
    deps.save({ ...state, peers: rest });
  };
  // Every (re)connect: pull the authoritative roster. 'paired'/'left' events
  // only cover changes seen while connected, so after a sleep or reconnect the
  // local roster could otherwise be stale.
  const onOpen = (): void => {
    void deps.client
      .me()
      .then((me) => {
        const peers: SessionState['peers'] = {};
        for (const p of me.peers) {
          peers[p.id] = { name: p.name, role: p.role };
        }
        const current = deps.getState();
        deps.save({ ...current, peers, mode: me.peer?.mode ?? current.mode });
      })
      .catch(() => {
        // Best-effort; the event stream keeps the roster roughly current.
      });
  };
  const handle = deps.client.stream(deps.getState().lastSeenSeq, onMessage, onUnpaired, onPaired, onLeft, onOpen);

  return {
    stop(): void {
      handle.close();
    },
  };
}
