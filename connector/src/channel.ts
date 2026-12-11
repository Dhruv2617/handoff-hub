import type { RelayClient } from './relay-client.js';
import type { Message } from './schema.js';
import type { SessionState } from './state.js';
import { formatPush, type FormattedPush } from './format.js';
import { absorbPart, acknowledge, applyIncoming, flushExpired } from './incoming.js';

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
  // Read-modify-write against the current state, never a snapshot held across
  // an await: other writers (tools, the hook poller) may have saved meanwhile.
  const update = (fn: (s: SessionState) => SessionState): SessionState => {
    const next = fn(deps.getState());
    deps.save(next);
    return next;
  };

  // relay-client.ts's stream() reader loop awaits each onMessage, but
  // backfill and the stream can overlap, so calls are chained: call N+1 never
  // reads state until call N has finished mutating it.
  let queue: Promise<void> = Promise.resolve();
  let stopped = false;

  // Resolves once the message is handled and rejects if handling failed, so
  // the stream keeps its resume point and redelivers it after a reconnect.
  const onMessage = (msg: Message): Promise<void> => {
    const run = queue.then(() => handleMessage(msg));
    queue = run.catch((err) => {
      console.error('[channel] failed to handle incoming message', err);
    });
    return run;
  };

  const handleMessage = async (msg: Message): Promise<void> => {
    if (stopped) return; // a stopped channel's queued work must not push or save
    const pairingId = deps.getState().pairingId;
    if (msg.seq <= deps.getState().lastSeenSeq) {
      return;
    }
    // The room page can flip this member between manual and auto, so the relay
    // holds the truth. Best-effort: on failure keep the last known mode.
    try {
      const me = await deps.client.me();
      const relayMode = me.peer?.mode;
      if (relayMode && relayMode !== deps.getState().mode && deps.getState().pairingId === pairingId) {
        update((s) => ({ ...s, mode: relayMode }));
      }
    } catch {
      // keep local mode
    }

    // One clock reading and one mode per message: the parts TTL and the
    // manual-mode gate must not change between deciding and saving.
    const now = Date.now();
    const mode = deps.getState().mode;
    // After an unpair/re-pair, a handler still in flight from the old room
    // must not touch the new room's state (seq numbers are per room).
    const sameRoom = (): boolean => deps.getState().pairingId === pairingId;
    const withMode = (s: SessionState, whole: Message): SessionState => ({
      ...applyIncoming({ ...s, mode }, whole, now).state,
      mode: s.mode,
    });

    // Long messages arrive as parts; show them to Claude as ONE message once complete.
    const absorbed = absorbPart(deps.getState(), msg, now);
    if (absorbed.messages.length === 0) {
      update((s) => (s.pairingId === pairingId ? absorbPart(s, msg, now).state : s));
      return;
    }
    for (const whole of absorbed.messages) {
      if (!sameRoom()) return;
      await acknowledge(deps.client, { ...deps.getState(), mode }, whole);

      const before = deps.getState();
      if (before.pairingId !== pairingId) return;
      const partnerName = before.peers[whole.from_peer]?.name ?? 'a room member';
      const { resumeIds } = applyIncoming({ ...before, mode }, whole, now);
      const formatted = formatPush(whole, { mode, partnerName, resumeIds });

      // Push before persisting lastSeenSeq/pending/waits: if push throws, the
      // message must not be marked as seen/delivered, so redelivery can pick it up.
      await deps.push(formatted);
    }

    update((s) =>
      s.pairingId === pairingId
        ? absorbed.messages.reduce((st, whole) => withMode(st, whole), absorbPart(s, msg, now).state)
        : s
    );
  };

  // Split messages whose missing parts never arrived: show what came, marked
  // incomplete, instead of waiting for some later message to trigger it.
  const flushStale = async (): Promise<void> => {
    if (stopped) return;
    const pairingId = deps.getState().pairingId;
    const flushed = flushExpired(deps.getState());
    for (const whole of flushed.messages) {
      const st = deps.getState();
      if (st.pairingId !== pairingId) return;
      await acknowledge(deps.client, st, whole);
      const partnerName = st.peers[whole.from_peer]?.name ?? 'a room member';
      await deps.push(formatPush(whole, { mode: st.mode, partnerName }));
    }
    if (flushed.messages.length > 0) {
      update((s) =>
        s.pairingId === pairingId
          ? flushed.messages.reduce((st, whole) => applyIncoming(st, whole).state, flushExpired(s).state)
          : s
      );
    }
  };

  // After any (re)connect, fetch what the stream may have missed (e.g. while
  // the process slept); handleMessage drops anything already seen by seq.
  const backfill = async (): Promise<void> => {
    try {
      let after = deps.getState().lastSeenSeq;
      for (let page = 0; page < 10; page++) {
        const msgs = await deps.client.list(after, 100);
        const ownId = deps.getState().peerId;
        for (const m of msgs) {
          if (m.from_peer !== ownId) {
            await onMessage(m);
          }
          after = Math.max(after, m.seq);
        }
        if (msgs.length < 100) break;
      }
    } catch {
      // Best-effort; the stream's Last-Event-ID resume still applies.
    }
  };

  const onUnpaired = (): void => {
    deps.onUnpaired?.();
    void deps.push({ content: 'Your partner disconnected (unpaired).', meta: {} });
  };

  // The relay's SSE stream emits 'paired' for every member that appears after
  // this stream opened and 'left' for every member that goes away; mirror both
  // into the persisted roster so names resolve for pushes, inbox and hooks.
  const onPaired = (peer: { id: string; name: string; role: string }): void => {
    const known = deps.getState().peers[peer.id];
    if (known && known.name === peer.name && known.role === peer.role) {
      return;
    }
    update((s) => ({ ...s, peers: { ...s.peers, [peer.id]: { name: peer.name, role: peer.role } } }));
  };
  const onLeft = (peerId: string): void => {
    if (!(peerId in deps.getState().peers)) {
      return;
    }
    update((s) => {
      const { [peerId]: _gone, ...rest } = s.peers;
      return { ...s, peers: rest };
    });
  };
  // Every (re)connect: pull the authoritative roster. 'paired'/'left' events
  // only cover changes seen while connected, so after a sleep or reconnect the
  // local roster could otherwise be stale.
  // Queue a stale-parts flush behind any message handling in flight.
  const scheduleFlush = (): void => {
    queue = queue.then(flushStale).catch((err) => {
      console.error('[channel] failed to flush incomplete messages', err);
    });
  };
  const flushTimer = setInterval(scheduleFlush, 5 * 60 * 1000);
  flushTimer.unref?.();

  const onOpen = (): void => {
    const pairingId = deps.getState().pairingId;
    void deps.client
      .me()
      .then((me) => {
        const peers: SessionState['peers'] = {};
        for (const p of me.peers) {
          peers[p.id] = { name: p.name, role: p.role };
        }
        update((current) =>
          current.pairingId === pairingId ? { ...current, peers, mode: me.peer?.mode ?? current.mode } : current
        );
      })
      .catch(() => {
        // Best-effort; the event stream keeps the roster roughly current.
      })
      .finally(() => {
        void backfill().then(scheduleFlush);
      });
  };
  const handle = deps.client.stream(deps.getState().lastSeenSeq, onMessage, onUnpaired, onPaired, onLeft, onOpen);

  return {
    stop(): void {
      stopped = true;
      clearInterval(flushTimer);
      handle.close();
    },
  };
}
