// Port of backend/src/hh_relay/store.py + db.py, scoped to ONE room: each Room
// Durable Object owns one pairing, its members, messages, questions and
// features in its own SQLite database. Everything here is synchronous.
import { hashToken, newPeerId, newPeerToken, newUlid, prefixFor, questionId, tokenUrlsafe } from './ids.js';
import { BROADCAST, type Message, type Mode, type SendInput } from './schema.js';

const PAIR_CODE_TTL_SECONDS = 86400;
const CLOSED_MARK = '__closed__'; // sentinel in features.done_by: feature finished

export class StoreError extends Error {
  constructor(public code: string) {
    super(code);
    this.name = 'StoreError';
  }
}

export interface PeerRow {
  id: string;
  pairing_id: string;
  name: string;
  role: string;
  prefix: string;
  token_hash: string;
  mode: Mode;
  last_seen: number | null;
  delivery: string;
  view_token_hash: string | null;
  wait_end: number | null;
}

export type AuthedPeer = PeerRow & { pairing_status: string };

export interface PeerPublic {
  id: string;
  name: string;
  role: string;
  prefix: string;
  mode: Mode;
  delivery: string;
}

export function peerPublic(p: PeerRow): PeerPublic {
  return { id: p.id, name: p.name, role: p.role, prefix: p.prefix, mode: p.mode, delivery: p.delivery };
}

export interface QuestionRow {
  pairing_id: string;
  question_id: string;
  feature_id: string;
  asked_by: string;
  msg_id: string;
  status: string;
  answer_msg_id: string | null;
}

type Row = Record<string, any>;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS room (
     id TEXT PRIMARY KEY,
     status TEXT NOT NULL,
     created_at REAL NOT NULL,
     message_count INTEGER NOT NULL DEFAULT 0,
     last_activity TEXT,
     last_activity_ts REAL
   )`,
  `CREATE TABLE IF NOT EXISTS peers (
     id TEXT PRIMARY KEY,
     pairing_id TEXT NOT NULL,
     name TEXT NOT NULL,
     role TEXT NOT NULL,
     prefix TEXT NOT NULL,
     token_hash TEXT NOT NULL,
     mode TEXT NOT NULL DEFAULT 'manual',
     last_seen REAL,
     delivery TEXT NOT NULL DEFAULT 'unknown',
     view_token_hash TEXT,
     wait_end REAL
   )`,
  `CREATE TABLE IF NOT EXISTS messages (
     msg_id TEXT PRIMARY KEY,
     pairing_id TEXT NOT NULL,
     feature_id TEXT NOT NULL,
     from_peer TEXT NOT NULL,
     to_peer TEXT NOT NULL,
     seq INTEGER NOT NULL,
     type TEXT NOT NULL,
     text TEXT NOT NULL,
     question_id TEXT,
     in_reply_to TEXT,
     ref_msg_id TEXT,
     wait INTEGER,
     supersedes TEXT,
     client_msg_id TEXT NOT NULL,
     status TEXT NOT NULL,
     reason TEXT,
     created_at TEXT NOT NULL,
     UNIQUE(from_peer, client_msg_id)
   )`,
  `CREATE TABLE IF NOT EXISTS questions (
     pairing_id TEXT NOT NULL,
     question_id TEXT NOT NULL,
     feature_id TEXT NOT NULL,
     asked_by TEXT NOT NULL,
     msg_id TEXT NOT NULL,
     status TEXT NOT NULL,
     answer_msg_id TEXT,
     PRIMARY KEY(pairing_id, question_id)
   )`,
  `CREATE TABLE IF NOT EXISTS features (
     pairing_id TEXT NOT NULL,
     feature_id TEXT NOT NULL,
     done_by TEXT NOT NULL DEFAULT '[]',
     PRIMARY KEY(pairing_id, feature_id)
   )`,
  // Recipient a member is limited to, set from the room page. A separate table
  // (not a peers column) so rooms created before it existed pick it up.
  `CREATE TABLE IF NOT EXISTS send_lock (
     peer_id TEXT PRIMARY KEY,
     to_peer TEXT NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS idx_peers_token_hash ON peers(token_hash)',
  'CREATE INDEX IF NOT EXISTS idx_peers_view_token_hash ON peers(view_token_hash)',
  'CREATE INDEX IF NOT EXISTS idx_messages_pairing_seq ON messages(pairing_id, seq)',
  'CREATE INDEX IF NOT EXISTS idx_messages_to_peer ON messages(to_peer)',
];

const TABLES = ['messages', 'questions', 'features', 'peers', 'room'];

/** Python-style isoformat of a UTC timestamp: no fraction when whole seconds,
 * else microseconds, always "+00:00" (e.g. 2026-01-02T03:04:05.123000+00:00). */
function isoOf(seconds: number): string {
  const ms = Math.round(seconds * 1000);
  const iso = new Date(ms).toISOString(); // 2026-01-02T03:04:05.123Z
  const [head, frac] = iso.slice(0, -1).split('.');
  return frac === '000' ? `${head}+00:00` : `${head}.${frac}000+00:00`;
}

function toMessage(r: Row): Message {
  return {
    msg_id: r.msg_id,
    pairing_id: r.pairing_id,
    from_peer: r.from_peer,
    to_peer: r.to_peer,
    feature_id: r.feature_id,
    type: r.type,
    text: r.text,
    seq: r.seq,
    question_id: r.question_id,
    in_reply_to: r.in_reply_to,
    ref_msg_id: r.ref_msg_id,
    wait: r.wait === null || r.wait === undefined ? null : Boolean(r.wait),
    supersedes: r.supersedes,
    status: r.status,
    created_at: r.created_at,
  };
}

export class RoomStore {
  constructor(
    private sql: SqlStorage,
    private txn: <T>(fn: () => T) => T,
    public now: () => number = () => Date.now() / 1000,
  ) {}

  // --- plumbing -----------------------------------------------------------

  private all<T = Row>(query: string, ...bindings: unknown[]): T[] {
    return [...this.sql.exec(query, ...(bindings as any[]))] as T[];
  }

  private get<T = Row>(query: string, ...bindings: unknown[]): T | undefined {
    return this.all<T>(query, ...bindings)[0];
  }

  private run(query: string, ...bindings: unknown[]): void {
    this.sql.exec(query, ...(bindings as any[]));
  }

  /** True once create() has run. A Room DO that was never created (a forged
   * token or id routed here) has no tables and answers "not found". */
  isInitialized(): boolean {
    return this.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'room'") !== undefined;
  }

  ensureSchema(): void {
    for (const statement of SCHEMA) this.run(statement);
  }

  private _nowIso(): string {
    return isoOf(this.now());
  }

  // --- rooms --------------------------------------------------------------

  createPairing(pairingId: string, name: string, role: string) {
    this.ensureSchema();
    const peerId = newPeerId(pairingId, this.now() * 1000);
    const token = newPeerToken(pairingId);
    const viewToken = tokenUrlsafe(24);
    const prefix = prefixFor(name);
    const now = this.now();
    this.txn(() => {
      this.run("INSERT INTO room (id, status, created_at) VALUES (?, 'pending', ?)", pairingId, now);
      // last_seen stays NULL until the relay sees this member listening.
      this.run(
        "INSERT INTO peers (id, pairing_id, name, role, prefix, token_hash, view_token_hash, mode, last_seen)" +
          " VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', NULL)",
        peerId, pairingId, name, role, prefix, hashToken(token), hashToken(viewToken),
      );
    });
    return {
      pairing_id: pairingId,
      expires_at: now + PAIR_CODE_TTL_SECONDS,
      peer_id: peerId,
      peer_token: token,
      view_token: viewToken,
      prefix,
    };
  }

  /** Add a member. The pair code was already checked by the Directory. */
  joinPairing(name: string, role: string) {
    const room = this.get('SELECT id, status FROM room');
    if (!room) throw new StoreError('code_not_found');
    const pairingId: string = room.id;
    // The code stays valid for any number of joins until the room is closed.
    if (room.status === 'closed') throw new StoreError('code_expired_or_used');
    const token = newPeerToken(pairingId);
    const viewToken = tokenUrlsafe(24);
    const peerId = newPeerId(pairingId, this.now() * 1000);
    return this.txn(() => {
      const others = this.all<{ id: string; name: string; role: string; prefix: string }>(
        'SELECT id, name, role, prefix FROM peers ORDER BY rowid',
      );
      // Members are told apart by name on the room page, so a name already taken
      // in this room gets a number ("Amber Fox 2").
      const taken = new Set(others.map((o) => o.name.toLowerCase()));
      if (taken.has(name.toLowerCase())) {
        let n = 2;
        while (taken.has(`${name} ${n}`.toLowerCase())) n++;
        name = `${name} ${n}`;
      }
      const prefix = prefixFor(name, ...others.map((o) => o.prefix));
      this.run(
        "INSERT INTO peers (id, pairing_id, name, role, prefix, token_hash, view_token_hash, mode, last_seen)" +
          " VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', NULL)",
        peerId, pairingId, name, role, prefix, hashToken(token), hashToken(viewToken),
      );
      this.run("UPDATE room SET status = 'active'");
      const lastSeq: number = this.get('SELECT COALESCE(MAX(seq), 0) AS m FROM messages')!.m;
      return {
        pairing_id: pairingId,
        last_seq: lastSeq,
        peer_id: peerId,
        peer_token: token,
        view_token: viewToken,
        prefix,
        peers: others,
        partner: others[0] ?? null,
      };
    });
  }

  peersOf(): PeerRow[] {
    return this.all<PeerRow>('SELECT * FROM peers ORDER BY rowid');
  }

  peerById(peerId: string): PeerRow | undefined {
    return this.get<PeerRow>('SELECT * FROM peers WHERE id = ?', peerId);
  }

  memberCount(): number {
    return this.get('SELECT COUNT(*) AS n FROM peers')!.n;
  }

  /** Every other member, but only while the room is 'active'. */
  othersOf(peerId: string): PeerRow[] {
    if (this.pairingStatus() !== 'active' || this.peerById(peerId) === undefined) return [];
    return this.all<PeerRow>('SELECT * FROM peers WHERE id != ? ORDER BY rowid', peerId);
  }

  peerByViewToken(viewToken: string): PeerRow | undefined {
    return this.get<PeerRow>('SELECT * FROM peers WHERE view_token_hash = ?', hashToken(viewToken));
  }

  authenticate(token: string): PeerRow | undefined {
    return this.get<PeerRow>(
      "SELECT p.* FROM peers p JOIN room r ON r.id = p.pairing_id WHERE p.token_hash = ? AND r.status != 'closed'",
      hashToken(token),
    );
  }

  /** Like authenticate, but also accepts a member of a closed room whose peer
   * row still exists (its partner left, it did not). Read routes and acks only. */
  authenticateRead(token: string): AuthedPeer | undefined {
    return this.get<AuthedPeer>(
      'SELECT p.*, r.status AS pairing_status FROM peers p JOIN room r ON r.id = p.pairing_id WHERE p.token_hash = ?',
      hashToken(token),
    );
  }

  pairingStatus(): string | null {
    return this.get('SELECT status FROM room')?.status ?? null;
  }

  /** Status of peerId's own room, or null if peerId is unknown. */
  pairingStatusForPeer(peerId: string): string | null {
    const r = this.get('SELECT r.status AS status FROM peers p JOIN room r ON r.id = p.pairing_id WHERE p.id = ?', peerId);
    return r ? r.status : null;
  }

  roomMeta(): { id: string; status: string; created_at: number; message_count: number; last_activity: string | null; last_activity_ts: number | null } | undefined {
    return this.get('SELECT * FROM room') as any;
  }

  /** The member this peer may send to, or null when it may send to anyone. */
  getSendLock(peerId: string): string | null {
    const r = this.get<{ to_peer: string }>('SELECT to_peer FROM send_lock WHERE peer_id = ?', peerId);
    if (!r) return null;
    // A lock on a member who has left no longer limits anything.
    return this.peerById(r.to_peer) ? r.to_peer : null;
  }

  setSendLock(peerId: string, toPeer: string | null): void {
    if (toPeer === null) this.run('DELETE FROM send_lock WHERE peer_id = ?', peerId);
    else this.run('INSERT OR REPLACE INTO send_lock (peer_id, to_peer) VALUES (?, ?)', peerId, toPeer);
  }

  setMode(peerId: string, mode: Mode): void {
    this.run('UPDATE peers SET mode = ? WHERE id = ?', mode, peerId);
  }

  setDelivery(peerId: string, delivery: string): void {
    this.run('UPDATE peers SET delivery = ? WHERE id = ?', delivery, peerId);
  }

  /** Record presence: how a member is listening now (delivery) and when. */
  touchPeer(peerId: string, lastSeen: number, delivery?: string): void {
    if (delivery === undefined) this.run('UPDATE peers SET last_seen = ? WHERE id = ?', lastSeen, peerId);
    else this.run('UPDATE peers SET last_seen = ?, delivery = ? WHERE id = ?', lastSeen, delivery, peerId);
  }

  setWaitEnd(peerId: string, t: number | null): void {
    this.run('UPDATE peers SET wait_end = ? WHERE id = ?', t, peerId);
  }

  /** Remove just this peer. With fewer than 2 members left the room closes.
   * Returns the 'rejected' messages sent to askers whose direct questions to
   * this peer are now unanswerable (the caller notifies them). */
  unpair(peerId: string): Message[] {
    return this.txn(() => {
      const row = this.get('SELECT pairing_id FROM peers WHERE id = ?', peerId);
      if (!row) return [];
      this.withdrawQuestions(peerId);
      const released = this.releaseQuestionsTo(peerId);
      this.run('DELETE FROM peers WHERE id = ?', peerId);
      if (this.memberCount() < 2) this.run("UPDATE room SET status = 'closed'");
      return released;
    });
  }

  private releaseQuestionsTo(peerId: string): Message[] {
    const me = this.get('SELECT name FROM peers WHERE id = ?', peerId);
    const name: string = me ? me.name : 'The recipient';
    const rows = this.all(
      'SELECT q.*, qm.from_peer AS asker FROM questions q JOIN messages qm ON qm.msg_id = q.msg_id' +
        " WHERE qm.to_peer = ? AND q.status = 'open'",
      peerId,
    );
    const out: Message[] = [];
    for (const q of rows) {
      this.run("UPDATE questions SET status = 'withdrawn' WHERE pairing_id = ? AND question_id = ?", q.pairing_id, q.question_id);
      const newId = newUlid(this.now() * 1000);
      this.insertMessage({
        msg_id: newId, pairing_id: q.pairing_id, feature_id: q.feature_id, from_peer: peerId, to_peer: q.asker,
        seq: this.nextSeq(), type: 'rejected', text: `${name} left the room before answering ${q.question_id}`,
        question_id: null, in_reply_to: q.question_id, ref_msg_id: q.msg_id, wait: null, supersedes: null,
        client_msg_id: newUlid(this.now() * 1000),
      });
      out.push(toMessage(this.get('SELECT * FROM messages WHERE msg_id = ?', newId)!));
    }
    return out;
  }

  private withdrawQuestions(peerId: string): void {
    this.run("UPDATE questions SET status = 'withdrawn' WHERE asked_by = ? AND status = 'open'", peerId);
  }

  /** Permanently delete the room and everything under it. False if it did not exist. */
  adminDeletePairing(): boolean {
    return this.txn(() => {
      if (!this.get('SELECT 1 AS x FROM room')) return false;
      for (const t of TABLES) this.run(`DELETE FROM ${t}`);
      return true;
    });
  }

  /** 'Exclude a member'. Null if the peer did not exist; else the released
   * 'rejected' messages and what is left of the room. */
  adminRemovePeer(peerId: string): { released: Message[]; deleted: boolean } | null {
    const out = this.txn(() => {
      const row = this.get('SELECT pairing_id FROM peers WHERE id = ?', peerId);
      if (!row) return null;
      this.withdrawQuestions(peerId);
      const released = this.releaseQuestionsTo(peerId);
      this.run('DELETE FROM peers WHERE id = ?', peerId);
      return { released, remaining: this.memberCount() };
    });
    if (out === null) return null;
    let deleted = false;
    if (out.remaining === 0) deleted = this.adminDeletePairing();
    else if (out.remaining === 1) this.run("UPDATE room SET status = 'closed'");
    return { released: out.released, deleted };
  }

  /** Delete this room if it is closed or never joined (pending) and its last
   * activity is older than retentionDays. Returns the member ids, else null. */
  purgeIfStale(retentionDays: number): string[] | null {
    const meta = this.roomMeta();
    if (!meta || (meta.status !== 'closed' && meta.status !== 'pending')) return null;
    const cutoff = this.now() - retentionDays * 86400;
    const last = Math.max(meta.created_at, meta.last_activity_ts ?? 0);
    if (last >= cutoff) return null;
    const members = this.peersOf().map((p) => p.id);
    this.adminDeletePairing();
    return members;
  }

  // --- messages -----------------------------------------------------------

  private nextSeq(): number {
    // One counter per room (not per sender): every reader's cursor is a single
    // number that cannot skip or repeat another sender's messages.
    return this.get('SELECT COALESCE(MAX(seq), 0) AS m FROM messages')!.m + 1;
  }

  private insertMessage(m: {
    msg_id: string; pairing_id: string; feature_id: string; from_peer: string; to_peer: string; seq: number;
    type: string; text: string; question_id: string | null; in_reply_to: string | null; ref_msg_id: string | null;
    wait: number | null; supersedes: string | null; client_msg_id: string;
  }): void {
    const now = this.now();
    const iso = isoOf(now);
    this.run(
      'INSERT INTO messages (msg_id, pairing_id, feature_id, from_peer, to_peer, seq, type, text,' +
        ' question_id, in_reply_to, ref_msg_id, wait, supersedes, client_msg_id, status, reason, created_at)' +
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'delivered', NULL, ?)",
      m.msg_id, m.pairing_id, m.feature_id, m.from_peer, m.to_peer, m.seq, m.type, m.text,
      m.question_id, m.in_reply_to, m.ref_msg_id, m.wait, m.supersedes, m.client_msg_id, iso,
    );
    this.run('UPDATE room SET message_count = message_count + 1, last_activity = ?, last_activity_ts = ?', iso, now);
  }

  /** The already-stored message for (fromPeer, clientMsgId), if any. */
  peekDuplicate(fromPeer: string, clientMsgId: string): Message | undefined {
    const r = this.get('SELECT * FROM messages WHERE from_peer = ? AND client_msg_id = ?', fromPeer, clientMsgId);
    return r ? toMessage(r) : undefined;
  }

  send(fromPeer: string, input: SendInput): Message {
    try {
      return this.txn(() => this._send(fromPeer, input));
    } catch (e) {
      // A genuine constraint violation that slipped past our own checks must
      // become a clean 409, never an unhandled 500.
      if (!(e instanceof StoreError) && e instanceof Error && /constraint/i.test(e.message)) {
        throw new StoreError('conflict');
      }
      throw e;
    }
  }

  private _send(fromPeer: string, input: SendInput): Message {
    const me = this.get('SELECT me.*, r.status AS pairing_status FROM peers me JOIN room r ON r.id = me.pairing_id WHERE me.id = ?', fromPeer);
    if (!me) throw new StoreError('not_paired');
    // An idempotent retry returns the stored message before any other check: if
    // the room changed since (a recipient left), the first attempt still landed.
    const existing = this.get('SELECT * FROM messages WHERE from_peer = ? AND client_msg_id = ?', fromPeer, input.client_msg_id);
    if (existing) return toMessage(existing);
    if (me.pairing_status !== 'active') throw new StoreError('not_paired');
    const pairingId: string = me.pairing_id;
    const roster = this.all<{ id: string }>('SELECT id FROM peers').map((r) => r.id);
    const others = roster.filter((id) => id !== fromPeer);
    if (others.length === 0) throw new StoreError('not_paired');
    let toPeer: string;
    if (input.to === null) toPeer = BROADCAST;
    else if (others.includes(input.to)) toPeer = input.to;
    else throw new StoreError('unknown_recipient');

    const msgId = newUlid(this.now() * 1000);
    let questionIdValue: string | null = null;
    let answeredQuestionId: string | null = null;
    // A reply belongs to its question's feature, whatever feature the replier is
    // on now (theirs may be closed while the question is not).
    let featureId = input.feature_id;

    if (input.type === 'reply') {
      const qrow = this.get(
        'SELECT q.*, qm.to_peer AS q_to FROM questions q JOIN messages qm ON qm.msg_id = q.msg_id' +
          ' WHERE q.pairing_id = ? AND q.question_id = ? AND q.asked_by != ? AND qm.to_peer IN (?, ?)',
        pairingId, input.in_reply_to, fromPeer, BROADCAST, fromPeer,
      );
      if (qrow) {
        if (qrow.status === 'withdrawn' || !roster.includes(qrow.asked_by)) throw new StoreError('asker_left');
        toPeer = qrow.asked_by;
        featureId = qrow.feature_id;
        if (qrow.status === 'answered' && input.supersedes === null) {
          // A question to the whole room of 3+ can get one answer per member;
          // only a second answer from the same member needs supersedes.
          const mine = this.get(
            "SELECT 1 AS x FROM messages WHERE pairing_id = ? AND type = 'reply' AND from_peer = ? AND in_reply_to = ?",
            pairingId, fromPeer, qrow.question_id,
          );
          if (qrow.q_to !== BROADCAST || roster.length <= 2 || mine) throw new StoreError('already_answered');
        }
        answeredQuestionId = qrow.question_id;
      } else {
        const ref = this.get('SELECT * FROM messages WHERE msg_id = ?', input.in_reply_to);
        if (ref && ref.type === 'done') throw new StoreError('reply_to_done');
        throw new StoreError('unknown_question');
      }
    }

    const featRow = this.get('SELECT done_by FROM features WHERE pairing_id = ? AND feature_id = ?', pairingId, featureId);
    let doneBy: string[] = featRow ? JSON.parse(featRow.done_by) : [];
    if (doneBy.includes(CLOSED_MARK) || (roster.length >= 2 && roster.every((id) => doneBy.includes(id)))) {
      throw new StoreError('feature_closed');
    }

    if (input.type === 'question') {
      const count = this.get('SELECT COUNT(*) AS n FROM questions WHERE pairing_id = ? AND question_id LIKE ?', pairingId, `${me.prefix}-Q%`)!.n;
      questionIdValue = questionId(me.prefix, count + 1);
    }

    const seq = this.nextSeq();
    this.insertMessage({
      msg_id: msgId, pairing_id: pairingId, feature_id: featureId, from_peer: fromPeer, to_peer: toPeer, seq,
      type: input.type, text: input.text, question_id: questionIdValue, in_reply_to: input.in_reply_to,
      ref_msg_id: null, wait: input.wait === true ? 1 : input.wait === false ? 0 : null,
      supersedes: input.supersedes, client_msg_id: input.client_msg_id,
    });

    if (input.type === 'question') {
      this.run(
        "INSERT INTO questions (pairing_id, question_id, feature_id, asked_by, msg_id, status, answer_msg_id) VALUES (?, ?, ?, ?, ?, 'open', NULL)",
        pairingId, questionIdValue, featureId, fromPeer, msgId,
      );
    }
    if (answeredQuestionId !== null) {
      this.run(
        "UPDATE questions SET status = 'answered', answer_msg_id = ? WHERE pairing_id = ? AND question_id = ?",
        msgId, pairingId, answeredQuestionId,
      );
    }
    if (input.type === 'done') {
      if (!doneBy.includes(fromPeer)) doneBy = [...doneBy, fromPeer];
      if (roster.every((id) => doneBy.includes(id)) && !doneBy.includes(CLOSED_MARK)) {
        // Every current member is done: remember that, so members who join later
        // do not reopen the feature.
        doneBy = [...doneBy, CLOSED_MARK];
      }
      if (!featRow) {
        this.run('INSERT INTO features (pairing_id, feature_id, done_by) VALUES (?, ?, ?)', pairingId, featureId, JSON.stringify(doneBy));
      } else {
        this.run('UPDATE features SET done_by = ? WHERE pairing_id = ? AND feature_id = ?', JSON.stringify(doneBy), pairingId, featureId);
      }
    }
    return toMessage(this.get('SELECT * FROM messages WHERE msg_id = ?', msgId)!);
  }

  /** Messages addressed to peerId (directly or to the room). With includeOwn,
   * also the ones peerId sent. */
  listFor(peerId: string, afterSeq: number, limit = 100, includeOwn = false): Message[] {
    const rows = includeOwn
      ? this.all(
          'SELECT * FROM messages WHERE (to_peer IN (?, ?) OR from_peer = ?) AND seq > ?' +
            ' AND pairing_id = (SELECT pairing_id FROM peers WHERE id = ?) ORDER BY seq ASC LIMIT ?',
          peerId, BROADCAST, peerId, afterSeq, peerId, limit,
        )
      : this.all(
          'SELECT * FROM messages WHERE to_peer IN (?, ?) AND from_peer != ? AND seq > ?' +
            ' AND pairing_id = (SELECT pairing_id FROM peers WHERE id = ?) ORDER BY seq ASC LIMIT ?',
          peerId, BROADCAST, peerId, afterSeq, peerId, limit,
        );
    return rows.map(toMessage);
  }

  /** Most recent messages with sender/recipient names, newest first (room page). */
  recentMessages(limit: number): Row[] {
    return this.all(
      'SELECT msg_id, pairing_id, feature_id, from_peer, to_peer, seq, type, text, question_id, in_reply_to, status, created_at' +
        ' FROM messages ORDER BY seq DESC LIMIT ?',
      limit,
    );
  }

  setStatus(peerId: string, msgId: string, status: 'accepted' | 'rejected', reason: string | null = null): Message | null {
    return this.txn(() => {
      const row = this.get(
        'SELECT * FROM messages WHERE msg_id = ? AND to_peer IN (?, ?) AND from_peer != ?' +
          ' AND pairing_id = (SELECT pairing_id FROM peers WHERE id = ?)',
        msgId, peerId, BROADCAST, peerId, peerId,
      );
      if (!row) return null;
      const members = this.memberCount();
      // A broadcast with 3+ recipients-worth of room: one status column cannot
      // hold every member's decision, so it stays untouched. An accept is a no-op,
      // and each reject just tells the sender (once per rejecting member).
      const shared = row.to_peer === BROADCAST && members > 2;
      if (shared) {
        if (status === 'accepted') return toMessage(this.get('SELECT * FROM messages WHERE msg_id = ?', msgId)!);
        const dup = this.get("SELECT * FROM messages WHERE type = 'rejected' AND ref_msg_id = ? AND from_peer = ?", msgId, peerId);
        if (dup) return toMessage(dup);
      } else if (row.to_peer === BROADCAST && status === 'accepted' && row.status === 'accepted') {
        return toMessage(row);
      } else if (row.status !== 'delivered') {
        // Terminal once accepted or rejected.
        throw new StoreError('already_set');
      }
      if (!shared) this.run('UPDATE messages SET status = ?, reason = ? WHERE msg_id = ?', status, reason, msgId);
      if (status !== 'rejected') return toMessage(this.get('SELECT * FROM messages WHERE msg_id = ?', msgId)!);

      const newId = newUlid(this.now() * 1000);
      this.insertMessage({
        msg_id: newId, pairing_id: row.pairing_id, feature_id: row.feature_id, from_peer: peerId, to_peer: row.from_peer,
        seq: this.nextSeq(), type: 'rejected', text: reason || 'rejected',
        // A rejected question names its question_id here, the id the asker's
        // wait_for/ask(wait) is keyed on (ref_msg_id is the question's msg_id).
        question_id: null, in_reply_to: row.question_id, ref_msg_id: msgId, wait: null, supersedes: null,
        client_msg_id: newUlid(this.now() * 1000),
      });
      if (!shared) this.run("UPDATE questions SET status = 'rejected' WHERE pairing_id = ? AND msg_id = ?", row.pairing_id, msgId);
      return toMessage(this.get('SELECT * FROM messages WHERE msg_id = ?', newId)!);
    });
  }

  questions(featureId: string | null = null): QuestionRow[] {
    return featureId !== null
      ? this.all<QuestionRow>('SELECT * FROM questions WHERE feature_id = ?', featureId)
      : this.all<QuestionRow>('SELECT * FROM questions');
  }
}
