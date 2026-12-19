// One Durable Object per room (pairing): members, messages, questions, SSE
// subscribers, long-poll waiters and presence. Port of the room-scoped parts of
// backend/src/hh_relay/app.py.
import { DurableObject } from 'cloudflare:workers';
import type { Directory, RoomSnapshot } from './directory.js';
import { envNumber, type Env } from './env.js';
import { RateLimiter, findSecrets } from './guards.js';
import {
  HttpError, bearerToken, fail, json, parsePyBool, parsePyFloat, parsePyInt, readJson, readJsonObject,
} from './http.js';
import {
  BROADCAST, MAX_TEXT_LENGTH, cpLength, parseDelivery, parseMode, parseSendInput, parseStatusBody, type Message,
} from './schema.js';
import { Bus, SSE_PING, sseFrame, type SseEvent } from './stream.js';
import { RoomStore, StoreError, peerPublic, type AuthedPeer, type PeerRow } from './store.js';

export const MAX_WAIT_TIMEOUT = 600;
export const PRESENCE_INTERVAL_MS = 20_000;
export const PING_INTERVAL_MS = 25_000;
export const ONLINE_WINDOW_SECONDS = 45;
export const DIRECTORY_NAME = 'directory';

export interface Reply {
  status: number;
  body: unknown;
}

const storeErrorStatus = (code: string): number => (code === 'unknown_question' ? 404 : 409);

const sleep = (ms: number): { promise: Promise<void>; cancel: () => void } => {
  let t: ReturnType<typeof setTimeout>;
  const promise = new Promise<void>((resolve) => (t = setTimeout(resolve, ms)));
  return { promise, cancel: () => clearTimeout(t) };
};

export class Room extends DurableObject<Env> {
  /** Seconds since the epoch; tests replace it to move time. */
  now: () => number = () => Date.now() / 1000;
  readonly store: RoomStore;
  readonly bus: Bus;
  rateLimiter: RateLimiter;
  ackLimiter: RateLimiter;
  /** Max SSE stream lifetime in ms (0 = unlimited). */
  sseMaxMs: number;
  private lastOnline = new Map<string, string>();
  private tickScheduled = false;
  private ver = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const now = () => this.now();
    this.store = new RoomStore(ctx.storage.sql, (fn) => ctx.storage.transactionSync(fn), now);
    this.bus = new Bus(now);
    const rate = envNumber(env.HH_RATE_PER_HOUR, 300);
    this.rateLimiter = new RateLimiter(rate, now);
    this.ackLimiter = new RateLimiter(Math.max(rate * 10, 1000), now);
    this.sseMaxMs = envNumber(env.HH_SSE_MAX_SECONDS, 300) * 1000;
    if (this.store.isInitialized()) {
      // Restore the long-poll grace window of members who polled just before
      // this object was evicted.
      for (const p of this.store.peersOf()) {
        if (p.wait_end !== null) this.bus.lastWaitEnd.set(p.id, p.wait_end);
      }
      this.lastOnline = this.currentlyOnline();
    }
  }

  // --- presence -------------------------------------------------------------

  private currentlyOnline(): Map<string, string> {
    const m = new Map<string, string>();
    for (const id of this.bus.onlinePeerIds()) m.set(id, this.bus.listeningVia(id) ?? 'hook');
    return m;
  }

  /** Stamp who is listening and tell room pages about changes (every ~20 s
   * while anyone listens, like the Python relay's presence loop). */
  refreshPresence(): void {
    if (!this.store.isInitialized()) return;
    const nowOnline = this.currentlyOnline();
    const t = this.now();
    const changed = new Set<string>();
    for (const id of new Set([...nowOnline.keys(), ...this.lastOnline.keys()])) {
      if (nowOnline.get(id) !== this.lastOnline.get(id)) changed.add(id);
    }
    for (const [id, via] of nowOnline) if (this.lastOnline.get(id) !== via) this.store.touchPeer(id, t, via);
    for (const id of this.lastOnline.keys()) if (!nowOnline.has(id)) this.store.touchPeer(id, t);
    this.lastOnline = nowOnline;
    const status = this.store.pairingStatus();
    if (changed.size && status !== null && status !== 'closed') this.publishRoster();
    this.syncDirectory();
  }

  private scheduleTick(): void {
    if (this.tickScheduled) return;
    this.tickScheduled = true;
    this.ctx.storage.setAlarm(Date.now() + PRESENCE_INTERVAL_MS).catch(() => {
      this.tickScheduled = false;
    });
  }

  async alarm(): Promise<void> {
    this.tickScheduled = false;
    try {
      this.refreshPresence();
    } catch {
      // presence is best-effort
    }
    if (this.bus.onlinePeerIds().size > 0 || this.lastOnline.size > 0) this.scheduleTick();
  }

  // --- directory sync -------------------------------------------------------

  snapshot(): RoomSnapshot | null {
    const meta = this.store.roomMeta();
    if (!meta) return null;
    this.ver = Math.max(this.ver + 1, Date.now());
    return {
      id: meta.id,
      status: meta.status,
      created_at: meta.created_at,
      message_count: meta.message_count,
      last_activity: meta.last_activity,
      last_activity_ts: meta.last_activity_ts,
      hb: this.now(),
      ver: this.ver,
      peers: this.store.peersOf().map((p) => ({
        id: p.id, name: p.name, role: p.role, prefix: p.prefix, mode: p.mode, last_seen: p.last_seen,
        delivery: p.delivery, listening: this.bus.listeningVia(p.id),
      })),
    };
  }

  private directory(): DurableObjectStub<Directory> {
    return this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName(DIRECTORY_NAME));
  }

  /** Push the room's snapshot to the Directory without delaying the response. */
  syncDirectory(): void {
    const snap = this.snapshot();
    if (!snap) return;
    this.ctx.waitUntil(this.directory().sync(snap).catch(() => {}));
  }

  // --- roster / notify ------------------------------------------------------

  rosterEvent(): SseEvent {
    const peers = this.store.peersOf();
    const listening: Record<string, string> = {};
    for (const p of peers) {
      const via = this.bus.listeningVia(p.id);
      if (via) listening[p.id] = via;
    }
    return {
      event: 'roster',
      data: JSON.stringify({
        peers: peers.map(peerPublic),
        online: peers.filter((p) => this.bus.isOnline(p.id)).map((p) => p.id),
        // peer id -> 'channel' | 'hook', for members listening now.
        listening,
      }),
    };
  }

  publishRoster(): void {
    this.bus.publishRoom(this.rosterEvent());
  }

  /** Wake whoever should now see `message` (the addressed peer, or every other
   * member for a broadcast) and tell the room's browsers. */
  notifyRecipients(senderId: string, m: Message): void {
    if (m.to_peer === BROADCAST) {
      this.bus.wakeAll(this.store.peersOf().map((p) => p.id).filter((id) => id !== senderId));
    } else {
      this.bus.wake(m.to_peer);
    }
    this.bus.publishRoom({
      event: 'message',
      data: JSON.stringify({ msg_id: m.msg_id, from_peer: m.from_peer, to_peer: m.to_peer, type: m.type, seq: m.seq }),
    });
  }

  // --- RPC (called by the Worker / Directory) --------------------------------

  /** Create the room with its first member. The Directory adds the pair code. */
  createRoom(pairingId: string, name: string, role: string): { result: ReturnType<RoomStore['createPairing']>; snapshot: RoomSnapshot } {
    const result = this.store.createPairing(pairingId, name, role);
    return { result, snapshot: this.snapshot()! };
  }

  joinRoom(name: string, role: string): { reply: Reply; snapshot: RoomSnapshot | null } {
    if (!this.store.isInitialized()) return { reply: { status: 404, body: { error: 'code_not_found' } }, snapshot: null };
    let result;
    try {
      result = this.store.joinPairing(name, role);
    } catch (e) {
      if (e instanceof StoreError) {
        if (e.code === 'code_not_found') return { reply: { status: 404, body: { error: e.code } }, snapshot: null };
        if (e.code === 'code_expired_or_used') return { reply: { status: 410, body: { error: e.code } }, snapshot: null };
      }
      throw e;
    }
    // Wake the creator's blocked SSE/long-poll: their room went from 'pending'
    // to 'active', or its member count changed (a wait ends early on that).
    for (const other of result.peers) this.bus.wake(other.id);
    this.publishRoster();
    return { reply: { status: 200, body: result }, snapshot: this.snapshot() };
  }

  /** Delete the room entirely (admin / retention). */
  async adminDelete(): Promise<Reply> {
    const meta = this.store.isInitialized() ? this.store.roomMeta() : undefined;
    if (!meta) return { status: 404, body: { error: 'pairing_not_found' } };
    const members = this.store.peersOf().map((p) => p.id);
    this.store.adminDeletePairing();
    for (const id of members) this.bus.wake(id);
    this.bus.closeRoom();
    await this.directory().removeRoom(meta.id).catch(() => {});
    return { status: 204, body: null };
  }

  async adminRemovePeer(peerId: string): Promise<Reply> {
    if (!this.store.isInitialized()) return { status: 404, body: { error: 'peer_not_found' } };
    const meta = this.store.roomMeta()!;
    const members = this.store.peersOf().map((p) => p.id);
    const out = this.store.adminRemovePeer(peerId);
    if (out === null) return { status: 404, body: { error: 'peer_not_found' } };
    for (const m of out.released) this.notifyRecipients(peerId, m);
    for (const id of members) this.bus.wake(id);
    this.bus.forget(peerId);
    const status = this.store.pairingStatus();
    if (status === null || status === 'closed') this.bus.closeRoom();
    else this.publishRoster();
    if (out.deleted) await this.directory().removeRoom(meta.id).catch(() => {});
    else this.syncDirectory();
    return { status: 204, body: null };
  }

  /** Retention: delete this room if it is closed/pending and stale. Returns
   * true when purged (the Directory drops its own rows). */
  purge(retentionDays: number): boolean {
    if (!this.store.isInitialized()) return true;
    const members = this.store.purgeIfStale(retentionDays);
    if (members === null) return false;
    for (const id of members) this.bus.wake(id);
    this.bus.closeRoom();
    return true;
  }

  // --- viewer (room page) RPC ---------------------------------------------------

  private viewerPeer(viewToken: string): PeerRow | undefined {
    if (!viewToken || !this.store.isInitialized()) return undefined;
    return this.store.peerByViewToken(viewToken);
  }

  private viewerPeers(): Record<string, unknown>[] {
    const t = this.now();
    return this.store.peersOf().map((p) => {
      const via = this.bus.listeningVia(p.id);
      const online = via !== null;
      return {
        id: p.id, pairing_id: p.pairing_id, name: p.name, role: p.role, prefix: p.prefix, mode: p.mode,
        last_seen: online ? t : p.last_seen, delivery: p.delivery, online,
        // How a listening member gets messages: 'channel' (instant push) or
        // 'hook' (Stop-hook long-poll); null when not listening.
        listening: via,
      };
    });
  }

  viewerWhoami(viewToken: string): Reply {
    const peer = this.viewerPeer(viewToken);
    if (!peer) return { status: 403, body: { error: 'bad_view_token' } };
    return { status: 200, body: { peer_id: peer.id, name: peer.name, mode: peer.mode ?? 'manual' } };
  }

  viewerState(viewToken: string): Reply {
    if (!this.viewerPeer(viewToken)) return { status: 403, body: { error: 'bad_view_token' } };
    const peers = this.viewerPeers();
    const names = new Map(this.store.peersOf().map((p) => [p.id, p.name]));
    const messages = this.store.recentMessages(200).map((m) => ({
      ...m,
      from_name: names.get(m.from_peer) ?? m.from_peer,
      to_name: names.get(m.to_peer) ?? m.to_peer,
    }));
    return { status: 200, body: { peers, messages } };
  }

  viewerSend(viewToken: string, payload: Record<string, unknown>, adminEnabled: boolean): Reply {
    const peer = this.viewerPeer(viewToken);
    if (!peer) return { status: 403, body: { error: 'bad_view_token' } };
    if (!adminEnabled) return { status: 503, body: { error: 'admin_disabled' } };
    const msgType = payload.type || 'update';
    if (!['update', 'handoff', 'question'].includes(msgType as string)) return { status: 400, body: { error: 'bad_type' } };
    const body: Record<string, unknown> = {
      type: msgType,
      feature_id: 'room',
      text: 'text' in payload ? payload.text : '',
      client_msg_id: crypto.randomUUID().replace(/-/g, ''),
    };
    const to = payload.to;
    if (to && to !== '*') body.to = to;
    return this.handle(() => ({ status: 201, body: this.doSend(peer, body) }));
  }

  viewerMode(viewToken: string, payload: Record<string, unknown>, adminEnabled: boolean): Reply {
    const peer = this.viewerPeer(viewToken);
    if (!peer) return { status: 403, body: { error: 'bad_view_token' } };
    if (!adminEnabled) return { status: 503, body: { error: 'admin_disabled' } };
    const mode = payload.mode;
    if (mode !== 'auto' && mode !== 'manual') return { status: 400, body: { error: 'bad_mode' } };
    this.store.setMode(peer.id, mode);
    this.publishRoster();
    this.syncDirectory();
    return { status: 200, body: { mode } };
  }

  private handle(fn: () => Reply): Reply {
    try {
      return fn();
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: e.body };
      throw e;
    }
  }

  // --- HTTP ------------------------------------------------------------------

  async fetch(request: Request): Promise<Response> {
    try {
      return await this.route(request);
    } catch (e) {
      if (e instanceof HttpError) return json(e.status, e.body);
      console.error('room error', e instanceof Error ? e.message : String(e));
      return json(500, { error: 'internal' });
    }
  }

  private auth(request: Request): PeerRow {
    const token = bearerToken(request);
    const peer = token ? this.authenticate(token) : undefined;
    if (!peer) throw fail(401, 'unauthorized');
    return peer;
  }

  private authenticate(token: string): PeerRow | undefined {
    return this.store.isInitialized() ? this.store.authenticate(token) : undefined;
  }

  /** Like auth, but also accepts a member of a closed room (see authenticateRead). */
  private authRead(request: Request): AuthedPeer {
    const token = bearerToken(request);
    const peer = token && this.store.isInitialized() ? this.store.authenticateRead(token) : undefined;
    if (!peer) throw fail(401, 'unauthorized');
    return peer;
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const q = url.searchParams;
    let m: RegExpExecArray | null;

    if (path === '/v1/me' && method === 'GET') {
      const peer = this.auth(request);
      const others = this.store.othersOf(peer.id);
      const partner = others[0];
      return json(200, {
        peer: peerPublic(peer),
        partner: partner ? peerPublic(partner) : null,
        partner_online: partner ? this.bus.isOnline(partner.id) : false,
        peers: others.map(peerPublic),
        online: others.filter((o) => this.bus.isOnline(o.id)).map((o) => o.id),
      });
    }
    if (path === '/v1/me/mode' && method === 'PUT') {
      const peer = this.auth(request);
      const body = parseMode(await readJson(request));
      if (!body.ok) throw fail(400, 'schema_invalid');
      this.store.setMode(peer.id, body.value);
      this.publishRoster(); // the room page shows each member's mode
      this.syncDirectory();
      return json(204, null);
    }
    if (path === '/v1/me/delivery' && method === 'PUT') {
      const peer = this.auth(request);
      const body = parseDelivery(await readJson(request));
      if (!body.ok) throw fail(400, 'schema_invalid');
      // Self-reported by the connector; purely informational (shown on the viewer).
      this.store.setDelivery(peer.id, body.value);
      this.syncDirectory();
      return json(204, null);
    }
    if (path === '/v1/me/pairing' && method === 'DELETE') return this.unpairRoute(this.auth(request));
    if (path === '/v1/messages' && method === 'POST') {
      const peer = this.auth(request);
      const raw = await readJsonObject(request);
      return json(201, this.doSend(peer, raw));
    }
    if (path === '/v1/messages' && method === 'GET') {
      const peer = this.authRead(request);
      const afterSeq = parsePyInt(q.get('after_seq'), 0);
      const limit = parsePyInt(q.get('limit'), 100);
      if (limit < 1 || limit > 1000) throw fail(400, 'schema_invalid');
      const includeOwn = parsePyBool(q.get('include_own'), false);
      const msgs = this.store.listFor(peer.id, afterSeq, limit, includeOwn);
      if (!msgs.length && peer.pairing_status === 'closed') throw fail(401, 'unauthorized');
      return json(200, msgs);
    }
    if (path === '/v1/messages/wait' && method === 'GET') {
      const peer = this.authRead(request);
      const afterSeq = parsePyInt(q.get('after_seq'), 0);
      let timeout = parsePyFloat(q.get('timeout'), 30);
      timeout = Number.isNaN(timeout) ? 0 : Math.max(0, Math.min(timeout, MAX_WAIT_TIMEOUT));
      return await this.waitRoute(peer, afterSeq, timeout);
    }
    if ((m = /^\/v1\/messages\/([^/]+)\/status$/.exec(path)) && method === 'POST') {
      return await this.statusRoute(request, this.authRead(request), decodeURIComponent(m[1]!));
    }
    if (path === '/v1/questions' && method === 'GET') {
      const peer = this.auth(request);
      const feature = q.get('feature_id');
      if (feature !== null && cpLength(feature) > 64) throw fail(400, 'schema_invalid');
      void peer;
      return json(200, this.store.questions(feature));
    }
    if (path === '/v1/stream' && method === 'GET') {
      const peer = this.authRead(request);
      const lastEventId = request.headers.get('last-event-id');
      let startSeq: number;
      if (lastEventId !== null) {
        if (!/^\s*[+-]?\d+\s*$/.test(lastEventId)) throw fail(400, 'invalid_last_event_id');
        startSeq = Number(lastEventId);
      } else {
        startSeq = parsePyInt(q.get('after_seq'), 0);
      }
      return this.peerStream(peer.id, startSeq, request.signal);
    }
    if ((m = /^\/v1\/rooms\/([^/]+)\/stream$/.exec(path)) && method === 'GET') {
      const token = request.headers.get('x-view-token') || q.get('as') || '';
      if (!this.viewerPeer(token)) throw fail(403, 'bad_view_token');
      return this.spectatorStream(request.signal);
    }
    if ((m = /^\/v1\/rooms\/([^/]+)\/peers\/([^/]+)\/send$/.exec(path)) && method === 'POST') {
      // Send as a room member (the room page's compose box). The Worker already
      // checked the admin token.
      const peer = this.store.isInitialized() ? this.store.peerById(decodeURIComponent(m[2]!)) : undefined;
      if (!peer) throw fail(404, 'peer_not_found');
      const raw = await readJsonObject(request);
      return json(201, this.doSend(peer, raw));
    }
    if ((m = /^\/v1\/rooms\/([^/]+)\/peers\/([^/]+)\/mode$/.exec(path)) && method === 'PUT') {
      const body = parseMode(await readJson(request));
      if (!body.ok) throw fail(400, 'schema_invalid');
      const peer = this.store.isInitialized() ? this.store.peerById(decodeURIComponent(m[2]!)) : undefined;
      if (!peer) throw fail(404, 'peer_not_found');
      this.store.setMode(peer.id, body.value);
      this.publishRoster();
      this.syncDirectory();
      return json(204, null);
    }
    return json(404, { detail: 'Not Found' });
  }

  // --- routes ---------------------------------------------------------------

  private doSend(peer: PeerRow, raw: Record<string, unknown>): Message {
    // Order: rate limit -> size -> secrets -> schema -> store call.
    const [ok, retryAfter] = this.rateLimiter.hit(peer.id);
    if (!ok) throw fail(429, 'rate_limited', { retry_after: retryAfter });

    // From here on, any early exit must refund the hit above unless the send is
    // a genuinely new, successful one: idempotent retries and failed sends must
    // not consume rate-limit budget.
    const text = raw.text;
    if (typeof text === 'string') {
      if (cpLength(text) > MAX_TEXT_LENGTH) {
        this.rateLimiter.refund(peer.id);
        throw fail(413, 'text_too_long');
      }
      const found = findSecrets(text);
      if (found.length) {
        this.rateLimiter.refund(peer.id);
        throw fail(422, 'secret_detected', { patterns: found });
      }
    }
    const parsed = parseSendInput(raw);
    if (!parsed.ok) {
      this.rateLimiter.refund(peer.id);
      throw fail(400, 'schema_invalid');
    }
    const input = parsed.value;
    const isDuplicate = this.store.peekDuplicate(peer.id, input.client_msg_id) !== undefined;
    if (isDuplicate) this.rateLimiter.refund(peer.id); // idempotent retry: not charged again

    let message: Message;
    try {
      message = this.store.send(peer.id, input);
    } catch (e) {
      if (e instanceof StoreError) {
        if (!isDuplicate) this.rateLimiter.refund(peer.id);
        throw fail(storeErrorStatus(e.code), e.code);
      }
      throw e;
    }
    if (!isDuplicate) {
      this.notifyRecipients(peer.id, message);
      this.syncDirectory();
    }
    return message;
  }

  private async statusRoute(request: Request, peer: AuthedPeer, msgId: string): Promise<Response> {
    const body = parseStatusBody(await readJson(request));
    if (!body.ok) throw fail(400, 'schema_invalid');
    const { status, reason } = body.value;
    // In a closed room only an accept (the connector's ack of a final message it
    // just collected) is allowed; a reject would send a new message into a room
    // that is gone.
    if (peer.pairing_status === 'closed' && status !== 'accepted') throw fail(401, 'unauthorized');
    // Accepting is how a receiver acknowledges what it was sent: it must never
    // share the sender budget, or a busy receiver hits 429 on acks. Only a
    // rejection (which sends a new message back) is charged.
    const limiter = status === 'rejected' ? this.rateLimiter : this.ackLimiter;
    const [ok, retryAfter] = limiter.hit(peer.id);
    if (!ok) throw fail(429, 'rate_limited', { retry_after: retryAfter });
    if (reason) {
      const found = findSecrets(reason);
      if (found.length) {
        limiter.refund(peer.id);
        throw fail(422, 'secret_detected', { patterns: found });
      }
    }
    let result: Message | null;
    try {
      result = this.store.setStatus(peer.id, msgId, status, reason);
    } catch (e) {
      if (e instanceof StoreError) {
        limiter.refund(peer.id);
        throw fail(storeErrorStatus(e.code), e.code);
      }
      throw e;
    }
    if (result === null) {
      limiter.refund(peer.id);
      throw fail(404, 'message_not_found');
    }
    if (status === 'rejected') {
      this.notifyRecipients(peer.id, result);
      this.syncDirectory();
    }
    return json(204, null);
  }

  private unpairRoute(peer: PeerRow): Response {
    const others = this.store.othersOf(peer.id);
    const released = this.store.unpair(peer.id);
    // Askers whose direct questions to this peer can no longer be answered get a
    // 'rejected' message, before any unpaired signal.
    for (const m of released) this.notifyRecipients(peer.id, m);
    for (const o of others) this.bus.wake(o.id);
    this.bus.wake(peer.id);
    this.publishRoster();
    if (this.store.pairingStatus() === 'closed') this.bus.closeRoom();
    this.syncDirectory();
    return json(204, null);
  }

  private async waitRoute(peer: PeerRow, afterSeq: number, timeoutSeconds: number): Promise<Response> {
    const deadline = Date.now() + timeoutSeconds * 1000;
    const peerId = peer.id;
    // Room size when the wait began. A join or leave is not a message, but the
    // waiter must hear of it at once (the connector re-reads the roster whenever
    // a wait comes back empty), so a change ends the wait early.
    const startMembers = this.store.memberCount();
    this.bus.openWait(peerId);
    this.scheduleTick();
    try {
      for (;;) {
        const msgs = this.store.listFor(peerId, afterSeq);
        // Even if the room closed meanwhile: a last message sent just before the
        // partner unpaired must still be handed out.
        if (msgs.length) return json(200, msgs);
        // Unpaired since the wait began, with nothing left to hand out: answer as
        // auth would now, instead of holding a dead token's wait open.
        const status = this.store.pairingStatusForPeer(peerId);
        if (status === null || status === 'closed') throw fail(401, 'unauthorized');
        if (this.store.memberCount() !== startMembers) return json(200, []);
        const remaining = deadline - Date.now();
        if (remaining <= 0) return json(200, []);
        const timer = sleep(remaining);
        try {
          await Promise.race([this.bus.eventFor(peerId), timer.promise]);
        } finally {
          timer.cancel();
        }
      }
    } finally {
      const t = this.bus.closeWait(peerId);
      if (this.store.peerById(peerId)) this.store.setWaitEnd(peerId, t);
      this.scheduleTick();
    }
  }

  /** The member's SSE channel: replay after `startSeq`, then live events. */
  private peerStream(peerId: string, startSeq: number, signal: AbortSignal): Response {
    const self = this;
    const cancelled = deferred();
    onAbort(signal, cancelled);
    async function* gen(): AsyncGenerator<Uint8Array> {
      // Subscribe before reading the replay: a send that happens concurrently is
      // observed either in the replay query or in the live loop's own query
      // (never dropped), because both re-derive from the store rather than
      // trusting the wake signal's payload.
      self.bus.openStream(peerId);
      self.scheduleTick();
      try {
        let lastSeq = startSeq;
        for (const m of self.store.listFor(peerId, lastSeq)) {
          lastSeq = m.seq;
          yield sseFrame({ event: 'message', id: String(m.seq), data: JSON.stringify(m) });
        }
        // The creator's stream has no partner at open (the room is still
        // 'pending'). Once a join fills it in, tell the session about its new
        // partner via a 'paired' event, and about leavers via 'left'.
        const known = new Set(self.store.othersOf(peerId).map((o) => o.id));
        for (;;) {
          if (cancelled.done) return;
          // Grab the wake signal BEFORE any store query or yield, so a wake that
          // lands during a yield below is not missed.
          const ev = self.bus.eventFor(peerId);
          const status = self.store.pairingStatusForPeer(peerId);
          const closed = status === 'closed' || status === null;
          if (!closed) {
            const current = self.store.othersOf(peerId);
            const currentIds = new Set(current.map((o) => o.id));
            for (const o of current) {
              if (!known.has(o.id)) {
                known.add(o.id);
                yield sseFrame({ event: 'paired', id: String(lastSeq), data: JSON.stringify(peerPublic(o)) });
              }
            }
            for (const gone of [...known].filter((id) => !currentIds.has(id)).sort()) {
              known.delete(gone);
              yield sseFrame({ event: 'left', id: String(lastSeq), data: gone });
            }
          }
          // Hand out pending messages before reporting 'unpaired': a last message
          // sent just before the partner left must not be lost.
          const pending = self.store.listFor(peerId, lastSeq);
          if (pending.length) {
            for (const m of pending) {
              lastSeq = m.seq;
              yield sseFrame({ event: 'message', id: String(m.seq), data: JSON.stringify(m) });
            }
            continue;
          }
          if (closed) {
            yield sseFrame({ event: 'unpaired', data: '' });
            return;
          }
          const timer = sleep(PING_INTERVAL_MS);
          try {
            const woke = await Promise.race([ev.then(() => 'ev'), cancelled.promise.then(() => 'cancel'), timer.promise.then(() => 'ping')]);
            if (woke === 'ping') yield SSE_PING;
          } finally {
            timer.cancel();
          }
        }
      } finally {
        self.bus.closeStream(peerId);
        self.scheduleTick();
      }
    }
    return sseResponse(gen(), cancelled, {}, this.sseMaxMs);
  }

  /** Spectator SSE for the browser room page: roster + message metadata (never
   * bodies or tokens). */
  private spectatorStream(signal: AbortSignal): Response {
    const self = this;
    const cancelled = deferred();
    onAbort(signal, cancelled);
    async function* gen(): AsyncGenerator<Uint8Array> {
      const status = self.store.pairingStatus();
      if (status === null || status === 'closed') {
        // Closed before this page connected: its 'closed' event is gone.
        yield sseFrame({ event: 'closed', data: '' });
        return;
      }
      const queue = self.bus.subscribeRoom();
      try {
        yield sseFrame(self.rosterEvent());
        for (;;) {
          const timer = sleep(PING_INTERVAL_MS);
          let event: SseEvent | null | 'ping';
          try {
            event = await Promise.race([queue.next(), cancelled.promise.then(() => null), timer.promise.then(() => 'ping' as const)]);
          } finally {
            timer.cancel();
          }
          if (event === 'ping') {
            yield SSE_PING;
            continue;
          }
          if (event === null || queue.dropped) return;
          yield sseFrame(event);
          if (event.event === 'closed') return;
        }
      } finally {
        self.bus.unsubscribeRoom(queue);
        queue.end();
      }
    }
    return sseResponse(gen(), cancelled, { 'access-control-allow-origin': '*' }, this.sseMaxMs);
  }
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  done: boolean;
}

/** The client went away (needs the enable_request_signal compat flag). */
function onAbort(signal: AbortSignal, d: Deferred): void {
  if (signal.aborted) d.resolve();
  else signal.addEventListener('abort', () => d.resolve(), { once: true });
}

function deferred(): Deferred {
  const d = { done: false } as Deferred;
  d.promise = new Promise<void>((resolve) => {
    d.resolve = () => {
      d.done = true;
      resolve();
    };
  });
  return d;
}

function sseResponse(it: AsyncGenerator<Uint8Array>, cancelled: Deferred, headers: Record<string, string>, maxMs: number): Response {
  // Server-side lifetime cap: if a client vanishes without the runtime telling
  // us, the stream still ends and releases presence. Clients reconnect.
  const life = maxMs > 0 ? setTimeout(() => cancelled.resolve(), maxMs) : undefined;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const r = await it.next();
          if (r.done) {
            clearTimeout(life);
            controller.close();
          } else controller.enqueue(r.value);
        } catch (e) {
          controller.error(e);
        }
      },
      async cancel() {
        clearTimeout(life);
        cancelled.resolve();
        await it.return(undefined).catch(() => {});
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
      ...headers,
    },
  });
}
