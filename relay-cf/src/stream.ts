// Port of backend/src/hh_relay/stream.py, scoped to one Room Durable Object.
// A Durable Object is single-threaded, so this is plain in-memory state with
// no locking, exactly like the Python original on its one event loop.

export const ROOM_QUEUE_MAX = 1000;
const WAIT_GRACE_SECONDS = 90;

export interface SseEvent {
  event: string;
  data: string;
  id?: string;
}

const encoder = new TextEncoder();

/** One SSE frame, CRLF line endings like sse-starlette. An empty data string
 * still emits a `data:` line: the connector only dispatches events that have one. */
export function sseFrame(e: SseEvent): Uint8Array {
  let out = `event: ${e.event}\r\n`;
  if (e.id !== undefined) out += `id: ${e.id}\r\n`;
  for (const line of e.data.split('\n')) out += `data: ${line}\r\n`;
  return encoder.encode(out + '\r\n');
}

export const SSE_PING: Uint8Array = encoder.encode(': hb\r\n\r\n');

interface Wake {
  promise: Promise<void>;
  resolve: () => void;
}

function newWake(): Wake {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Bounded spectator queue; `dropped` is set when a slow reader overflowed it
 * and was cut loose, telling its stream to end. */
export class RoomQueue {
  dropped = false;
  private items: SseEvent[] = [];
  private waiter: ((e: SseEvent | null) => void) | null = null;
  private ended = false;

  get size(): number {
    return this.items.length;
  }

  /** False when the queue is full (caller drops the subscriber). */
  push(e: SseEvent): boolean {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(e);
      return true;
    }
    if (this.items.length >= ROOM_QUEUE_MAX) return false;
    this.items.push(e);
    return true;
  }

  /** Next event, or null once the queue was ended (dropped/cancelled). */
  next(): Promise<SseEvent | null> {
    if (this.items.length) return Promise.resolve(this.items.shift()!);
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolve) => (this.waiter = resolve));
  }

  end(): void {
    this.ended = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(null);
    }
  }
}

export class Bus {
  graceSeconds = WAIT_GRACE_SECONDS;
  private wakes = new Map<string, Wake>();
  readonly openStreams = new Map<string, number>();
  readonly openWaits = new Map<string, number>();
  readonly lastWaitEnd = new Map<string, number>();
  private spectators = new Set<RoomQueue>();
  /** Listeners that live outside this object's memory: hibernatable WebSockets
   * (counted from ctx.getWebSockets() + attachments, so they survive eviction). */
  external: () => { streams: ReadonlyMap<string, number>; waits: ReadonlyMap<string, number> } = () => ({
    streams: new Map(),
    waits: new Map(),
  });
  /** Called by wake(): the Room pushes to its WebSockets from here. */
  onWake: ((peerId: string) => void) | null = null;

  constructor(private now: () => number = () => Date.now() / 1000) {}

  /** The current wake signal for peerId (created if needed). */
  eventFor(peerId: string): Promise<void> {
    let w = this.wakes.get(peerId);
    if (!w) {
      w = newWake();
      this.wakes.set(peerId, w);
    }
    return w.promise;
  }

  /** Wake peerId's long-poll/SSE waiters: a message, join, leave or close. */
  wake(peerId: string): void {
    this.wakes.get(peerId)?.resolve();
    // A fresh, unresolved signal so a later eventFor() does not hand out a stale one.
    this.wakes.set(peerId, newWake());
    this.onWake?.(peerId);
  }

  wakeAll(peerIds: Iterable<string>): void {
    for (const id of peerIds) this.wake(id);
  }

  // --- room spectators (browser room pages) --------------------------------

  subscribeRoom(): RoomQueue {
    const q = new RoomQueue();
    this.spectators.add(q);
    return q;
  }

  unsubscribeRoom(q: RoomQueue): void {
    this.spectators.delete(q);
  }

  get spectatorCount(): number {
    return this.spectators.size;
  }

  publishRoom(e: SseEvent): void {
    for (const q of [...this.spectators]) {
      if (!q.push(e)) {
        q.dropped = true;
        this.spectators.delete(q);
        q.end();
      }
    }
  }

  /** Tell every spectator the room is gone and detach them. */
  closeRoom(): void {
    this.publishRoom({ event: 'closed', data: '' });
    this.spectators.clear();
  }

  // --- presence -------------------------------------------------------------

  private bump(map: Map<string, number>, key: string, by: number): number {
    const n = (map.get(key) ?? 0) + by;
    if (n <= 0) map.delete(key);
    else map.set(key, n);
    return n;
  }

  openStream(peerId: string): void {
    this.bump(this.openStreams, peerId, 1);
  }

  closeStream(peerId: string): void {
    this.bump(this.openStreams, peerId, -1);
  }

  openWait(peerId: string): void {
    this.bump(this.openWaits, peerId, 1);
  }

  /** Sessions without the push channel listen by long-polling in chunks; count
   * the gap after a wait (grace period) as online too. */
  closeWait(peerId: string): number {
    this.bump(this.openWaits, peerId, -1);
    const t = this.now();
    this.lastWaitEnd.set(peerId, t);
    return t;
  }

  isOnline(peerId: string): boolean {
    const x = this.external();
    if ((this.openStreams.get(peerId) ?? 0) > 0 || (this.openWaits.get(peerId) ?? 0) > 0) return true;
    if ((x.streams.get(peerId) ?? 0) > 0 || (x.waits.get(peerId) ?? 0) > 0) return true;
    const ended = this.lastWaitEnd.get(peerId);
    return ended !== undefined && this.now() - ended < this.graceSeconds;
  }

  /** 'channel' (open SSE stream), 'hook' (long-poll, incl. grace) or null. */
  listeningVia(peerId: string): 'channel' | 'hook' | null {
    if ((this.openStreams.get(peerId) ?? 0) > 0 || (this.external().streams.get(peerId) ?? 0) > 0) return 'channel';
    return this.isOnline(peerId) ? 'hook' : null;
  }

  onlinePeerIds(): Set<string> {
    const x = this.external();
    const candidates = new Set([
      ...this.openStreams.keys(), ...this.openWaits.keys(), ...this.lastWaitEnd.keys(),
      ...x.streams.keys(), ...x.waits.keys(),
    ]);
    return new Set([...candidates].filter((id) => this.isOnline(id)));
  }

  forget(peerId: string): void {
    this.wakes.delete(peerId);
    this.lastWaitEnd.delete(peerId);
  }
}
