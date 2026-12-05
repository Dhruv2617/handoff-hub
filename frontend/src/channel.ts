import type { RelayClient } from './relay-client.js';
import type { Message } from './schema.js';
import type { SessionState } from './state.js';
import { formatPush, type FormattedPush } from './format.js';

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
    const state = deps.getState();
    if (msg.seq <= state.lastSeenSeq) {
      return;
    }

    let pending = state.pending;
    if (state.mode === 'manual') {
      pending = { ...pending, [msg.msg_id]: msg };
    } else {
      await deps.client.setStatus(msg.msg_id, 'accepted', undefined);
    }

    let resumeIds: string[] | undefined;
    let waits = state.waits;
    if (msg.question_id) {
      answeredQuestionIds.add(msg.question_id);
      const remaining: SessionState['waits'] = [];
      for (const w of state.waits) {
        if (!w.ids.includes(msg.question_id)) {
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

    const partnerName = state.partner?.name ?? 'your partner';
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

  const handle = deps.client.stream(deps.getState().lastSeenSeq, onMessage, onUnpaired);

  return {
    stop(): void {
      handle.close();
    },
  };
}
