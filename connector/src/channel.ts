import type { RelayClient } from './relay-client.js';
import type { Message } from './schema.js';
import type { SessionState } from './state.js';
import { connectedBanner, disconnectedBanner, formatPush, nameList, SHOW_BANNER_HINT, type FormattedPush } from './format.js';
import { absorbPart, acknowledge, applyIncoming, dropPartial, expiredGroups } from './incoming.js';
import { withDeliverMutex } from './deliver-mutex.js';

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

  // The room this channel was started for. Anything arriving after the
  // session unpaired or re-paired (a buffered event from the old stream, a
  // handler still in flight) must not touch the new room's state.
  const startPairing = deps.getState().pairingId;
  const currentPairing = (): string | undefined => {
    try {
      return deps.getState().pairingId;
    } catch {
      return undefined; // state gone (unpaired)
    }
  };
  const live = (): boolean => !stopped && currentPairing() === startPairing;

  // Resolves once the message is handled and rejects if handling failed, so
  // the stream keeps its resume point and redelivers it after a reconnect.
  const onMessage = (msg: Message): Promise<void> => {
    const run = queue.then(() => handleMessage(msg));
    queue = run.catch((err) => {
      console.error('[channel] failed to handle incoming message', err);
    });
    return run;
  };

  // Hands out split-message groups whose missing parts never came, one at a
  // time, saving after each so a failed push never re-pushes an earlier one.
  // Each group is re-checked after every await: the inbox tool may have
  // delivered it meanwhile. Caller holds the deliver mutex.
  const deliverExpired = async (now: number, mode: SessionState['mode']): Promise<void> => {
    for (const { key, message: whole } of expiredGroups(deps.getState(), now)) {
      const stillThere = (): boolean => live() && Boolean(deps.getState().partials?.[key]);
      if (!stillThere()) continue;
      await acknowledge(deps.client, { ...deps.getState(), mode }, whole);
      if (!stillThere()) continue;
      const cur = deps.getState();
      const partnerName = cur.peers[whole.from_peer]?.name ?? 'a room member';
      const { resumeIds } = applyIncoming({ ...cur, mode }, whole, now);
      await deps.push(formatPush(whole, { mode, partnerName, resumeIds }));
      update((s) =>
        s.pairingId === startPairing ? { ...applyIncoming({ ...dropPartial(s, key), mode }, whole, now).state, mode: s.mode } : s
      );
    }
  };

  const handleMessage = async (msg: Message): Promise<void> => {
    // A stopped channel's queued work must not push or save.
    if (!live() || msg.seq <= deps.getState().lastSeenSeq) {
      return;
    }
    // The room page can flip this member between manual and auto, so the relay
    // holds the truth. Best-effort: on failure keep the last known mode.
    try {
      const me = await deps.client.me();
      const relayMode = me.peer?.mode;
      if (relayMode && live() && relayMode !== deps.getState().mode) {
        update((s) => ({ ...s, mode: relayMode }));
      }
    } catch {
      // keep local mode
    }

    // Delivery runs under the same mutex as the inbox tool, and every check
    // is repeated after each await: the inbox may have shown this message
    // while this handler waited on the relay.
    await withDeliverMutex(async () => {
      if (!live() || msg.seq <= deps.getState().lastSeenSeq) return;
      // One clock reading and one mode per message: the parts TTL and the
      // manual-mode gate must not change between deciding and saving.
      const now = Date.now();
      const mode = deps.getState().mode;

      await deliverExpired(now, mode);

      // Long messages arrive as parts; show them to Claude as ONE message once complete.
      if (!live() || msg.seq <= deps.getState().lastSeenSeq) return;
      const absorbed = absorbPart(deps.getState(), msg, now);
      // Expired groups were handed out above with the same clock, so at most
      // this message's own whole remains.
      const whole = absorbed.messages[absorbed.messages.length - 1];
      if (!whole) {
        update((s) => (s.pairingId === startPairing ? absorbPart(s, msg, now).state : s));
        return;
      }
      await acknowledge(deps.client, { ...deps.getState(), mode }, whole);
      if (!live() || msg.seq <= deps.getState().lastSeenSeq) return;
      const cur = deps.getState();
      const partnerName = cur.peers[whole.from_peer]?.name ?? 'a room member';
      const { resumeIds } = applyIncoming({ ...cur, mode }, whole, now);

      // Push before persisting lastSeenSeq/pending/waits: if push throws, the
      // message must not be marked as seen/delivered, so redelivery can pick it up.
      await deps.push(formatPush(whole, { mode, partnerName, resumeIds }));

      update((s) =>
        s.pairingId === startPairing
          ? { ...applyIncoming({ ...absorbPart(s, msg, now).state, mode }, whole, now).state, mode: s.mode }
          : s
      );
    });
  };

  // Split messages whose missing parts never arrived: show what came, marked
  // incomplete, instead of waiting for some later message to trigger it.
  const flushStale = (): Promise<void> =>
    withDeliverMutex(async () => {
      if (!live()) return;
      await deliverExpired(Date.now(), deps.getState().mode);
    });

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

  // Queued behind message handling, so messages the relay served before
  // reporting the unpair are shown before the state is wiped. Ignored once
  // this channel is stopped (the session unpaired itself, or re-paired).
  const onUnpaired = (): void => {
    if (!live()) return;
    queue = queue.then(() => {
      if (!live()) return;
      const st = deps.getState();
      const gone = Object.values(st.peers).map((p) => p.name);
      const me = st.name ?? st.prefix;
      deps.onUnpaired?.();
      const title = gone.length > 0 ? `Disconnected from ${nameList(gone)}. The room is closed.` : 'Disconnected. The room is closed.';
      void deps.push({ content: `${SHOW_BANNER_HINT}\n${disconnectedBanner(me, gone, title)}`, meta: {} }).catch(() => {});
    });
  };

  // The relay's SSE stream emits 'paired' for every member that appears after
  // this stream opened and 'left' for every member that goes away; mirror both
  // into the persisted roster so names resolve for pushes, inbox and hooks.
  const onPaired = (peer: { id: string; name: string; role: string }): void => {
    if (!live()) return;
    const known = deps.getState().peers[peer.id];
    if (known && known.name === peer.name && known.role === peer.role) {
      return;
    }
    update((s) => ({ ...s, peers: { ...s.peers, [peer.id]: { name: peer.name, role: peer.role } } }));
    // A new member (not a rename or role change): show the "connected" picture.
    if (!known) {
      const st = deps.getState();
      const names = Object.values(st.peers).map((p) => p.name);
      void deps
        .push({ content: `${SHOW_BANNER_HINT}\n${connectedBanner(st.name ?? st.prefix, names, peer.name)}`, meta: {} })
        .catch(() => {});
    }
  };
  const onLeft = (peerId: string): void => {
    if (!live()) return;
    const st = deps.getState();
    const left = st.peers[peerId];
    if (!left) {
      return;
    }
    void deps
      .push({
        content: `${SHOW_BANNER_HINT}\n${disconnectedBanner(st.name ?? st.prefix, [left.name], `Disconnected from ${nameList([left.name])}. The room is still open.`)}`,
        meta: {},
      })
      .catch(() => {});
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
        if (!live()) return;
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
