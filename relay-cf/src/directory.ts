// Singleton Directory Durable Object: pair code -> room lookup, the per-IP
// pairing rate limiter, the dashboard's room list (fed by snapshots the Room
// objects push), and the retention sweep.
import { DurableObject } from 'cloudflare:workers';
import { envNumber, type Env } from './env.js';
import { RateLimiter } from './guards.js';
import { newPairCode, newUlid } from './ids.js';
import { parsePairingCreate, parsePairingJoin } from './schema.js';
import type { Room, Reply } from './room.js';

const ONLINE_WINDOW_SECONDS = 150;
const RETENTION_ALARM_MS = 3600_000;
const PURGE_BATCH = 40; // stay under the free plan's 50 subrequests per invocation

interface PeerSnapshot {
  id: string;
  name: string;
  role: string;
  prefix: string;
  mode: string;
  last_seen: number | null;
  delivery: string;
  listening: 'channel' | 'hook' | null;
}

export interface RoomSnapshot {
  id: string;
  status: string;
  created_at: number;
  message_count: number;
  last_activity: string | null;
  last_activity_ts: number | null;
  hb: number;
  ver: number;
  peers: PeerSnapshot[];
}

type Row = Record<string, any>;

export class Directory extends DurableObject<Env> {
  /** Seconds since the epoch; tests replace it to move time. */
  now: () => number = () => Date.now() / 1000;
  pairLimiter: RateLimiter;
  private alarmChecked = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.pairLimiter = new RateLimiter(envNumber(env.HH_PAIR_RATE_PER_HOUR, 30), () => this.now());
    const sql = ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS codes (code TEXT PRIMARY KEY, pairing_id TEXT NOT NULL)');
    sql.exec('CREATE INDEX IF NOT EXISTS idx_codes_pairing ON codes(pairing_id)');
    sql.exec(`CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at REAL NOT NULL, message_count INTEGER NOT NULL,
      last_activity TEXT, last_activity_ts REAL, hb REAL NOT NULL, ver REAL NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS peers (
      id TEXT PRIMARY KEY, pairing_id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, prefix TEXT NOT NULL,
      mode TEXT NOT NULL, last_seen REAL, delivery TEXT NOT NULL, listening TEXT)`);
    sql.exec('CREATE INDEX IF NOT EXISTS idx_peers_pairing ON peers(pairing_id)');
  }

  private rows(query: string, ...b: unknown[]): Row[] {
    return [...this.ctx.storage.sql.exec(query, ...(b as any[]))] as Row[];
  }

  private room(id: string): DurableObjectStub<Room> {
    return this.env.ROOM.get(this.env.ROOM.idFromName(id));
  }

  // --- snapshots ------------------------------------------------------------

  /** Replace the stored view of one room. Older snapshots (out-of-order RPCs) are ignored. */
  sync(s: RoomSnapshot): void {
    this.apply(s);
    void this.ensureAlarm();
  }

  private apply(s: RoomSnapshot): void {
    const sql = this.ctx.storage.sql;
    const cur = this.rows('SELECT ver FROM rooms WHERE id = ?', s.id)[0];
    if (cur && cur.ver > s.ver) return;
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        `INSERT INTO rooms (id, status, created_at, message_count, last_activity, last_activity_ts, hb, ver)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, message_count = excluded.message_count,
           last_activity = excluded.last_activity, last_activity_ts = excluded.last_activity_ts,
           hb = excluded.hb, ver = excluded.ver`,
        s.id, s.status, s.created_at, s.message_count, s.last_activity, s.last_activity_ts, s.hb, s.ver,
      );
      const existing = new Map(this.rows('SELECT * FROM peers WHERE pairing_id = ?', s.id).map((r) => [r.id as string, r]));
      for (const p of s.peers) {
        const e = existing.get(p.id);
        existing.delete(p.id);
        if (e && e.name === p.name && e.role === p.role && e.prefix === p.prefix && e.mode === p.mode &&
            e.last_seen === p.last_seen && e.delivery === p.delivery && e.listening === p.listening) continue;
        sql.exec(
          `INSERT INTO peers (id, pairing_id, name, role, prefix, mode, last_seen, delivery, listening)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name, role = excluded.role, prefix = excluded.prefix,
             mode = excluded.mode, last_seen = excluded.last_seen, delivery = excluded.delivery,
             listening = excluded.listening`,
          p.id, s.id, p.name, p.role, p.prefix, p.mode, p.last_seen, p.delivery, p.listening,
        );
      }
      for (const gone of existing.keys()) sql.exec('DELETE FROM peers WHERE id = ?', gone);
    });
  }

  /** The room's pair code, shown to its own members on the room page. */
  codeOf(id: string): string | null {
    return (this.rows('SELECT code FROM codes WHERE pairing_id = ?', id)[0]?.code as string | undefined) ?? null;
  }
  removeRoom(id: string): void {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec('DELETE FROM peers WHERE pairing_id = ?', id);
      sql.exec('DELETE FROM rooms WHERE id = ?', id);
      sql.exec('DELETE FROM codes WHERE pairing_id = ?', id);
    });
  }

  // --- pairing ----------------------------------------------------------------

  private limit(ip: string): Reply | null {
    const [ok, retryAfter] = this.pairLimiter.hit(ip);
    return ok ? null : { status: 429, body: { error: 'rate_limited', retry_after: retryAfter } };
  }

  async createPairing(ip: string, rawBody: unknown): Promise<Reply> {
    const parsed = parsePairingCreate(rawBody);
    if (!parsed.ok) return { status: 400, body: { error: 'schema_invalid' } };
    const limited = this.limit(ip);
    if (limited) return limited;
    const { name, role } = parsed.value;
    const pairingId = newUlid(this.now() * 1000);
    let code = '';
    for (let i = 0; i < 20; i++) {
      code = newPairCode();
      if (this.rows('SELECT 1 AS x FROM codes WHERE code = ?', code).length === 0) break;
    }
    this.ctx.storage.sql.exec('INSERT INTO codes (code, pairing_id) VALUES (?, ?)', code, pairingId);
    try {
      const { result, snapshot } = await this.room(pairingId).createRoom(pairingId, name, role);
      this.apply(snapshot);
      void this.ensureAlarm();
      return {
        status: 201,
        body: {
          pairing_id: result.pairing_id, code, expires_at: result.expires_at, peer_id: result.peer_id,
          peer_token: result.peer_token, view_token: result.view_token, prefix: result.prefix,
        },
      };
    } catch (e) {
      this.ctx.storage.sql.exec('DELETE FROM codes WHERE code = ?', code);
      throw e;
    }
  }

  async joinPairing(ip: string, rawBody: unknown): Promise<Reply> {
    const parsed = parsePairingJoin(rawBody);
    if (!parsed.ok) return { status: 400, body: { error: 'schema_invalid' } };
    const limited = this.limit(ip);
    if (limited) return limited;
    const { name, role } = parsed.value;
    // Codes are generated upper-case; accept them as typed, in any case and
    // with stray surrounding whitespace.
    const code = parsed.value.code.trim().toUpperCase();
    const row = this.rows('SELECT pairing_id FROM codes WHERE code = ?', code)[0];
    if (!row) return { status: 404, body: { error: 'code_not_found' } };
    const { reply, snapshot } = await this.room(row.pairing_id).joinRoom(name, role);
    if (snapshot) this.apply(snapshot);
    return reply;
  }

  // --- dashboard ----------------------------------------------------------------

  /** The open dashboard's data: rooms and members only (no message text). */
  state(): { pairings: Row[]; peers: Row[] } {
    const t = this.now();
    const rooms = this.rows('SELECT * FROM rooms ORDER BY created_at DESC');
    const hb = new Map(rooms.map((r) => [r.id as string, r.hb as number]));
    const pairings = rooms.map((r) => ({
      id: r.id, status: r.status, created_at: r.created_at, message_count: r.message_count, last_activity: r.last_activity,
    }));
    const peers = this.rows('SELECT * FROM peers ORDER BY rowid').map((p) => {
      // A member counts as online while its room reported them listening within
      // the last ONLINE_WINDOW_SECONDS (rooms report every ~60 s while anyone listens).
      const beat = hb.get(p.pairing_id);
      const online = p.listening !== null && beat !== undefined && t - beat < ONLINE_WINDOW_SECONDS;
      return {
        id: p.id, pairing_id: p.pairing_id, name: p.name, role: p.role, prefix: p.prefix, mode: p.mode,
        last_seen: online ? beat : p.last_seen, delivery: p.delivery, online,
        listening: online ? (p.listening === 'channel' || p.listening === 'hook' ? p.listening : 'hook') : null,
      };
    });
    return { pairings, peers };
  }

  // --- retention ----------------------------------------------------------------

  private async ensureAlarm(): Promise<void> {
    if (this.alarmChecked) return;
    this.alarmChecked = true;
    try {
      if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + RETENTION_ALARM_MS);
    } catch {
      this.alarmChecked = false;
    }
  }

  /** Delete closed / never-joined rooms idle for longer than the retention window. */
  async sweep(): Promise<string[]> {
    this.pairLimiter.sweep();
    const days = envNumber(this.env.HH_RETENTION_DAYS, 30);
    const cutoff = this.now() - days * 86400;
    const stale = this.rows(
      `SELECT id FROM rooms WHERE status IN ('closed', 'pending')
       AND MAX(created_at, COALESCE(last_activity_ts, 0)) < ? LIMIT ?`,
      cutoff, PURGE_BATCH,
    );
    const purged: string[] = [];
    for (const { id } of stale) {
      try {
        if (await this.room(id).purge(days)) {
          this.removeRoom(id);
          purged.push(id);
        }
      } catch {
        // try again next sweep
      }
    }
    return purged;
  }

  async alarm(): Promise<void> {
    await this.sweep();
    this.alarmChecked = true;
    await this.ctx.storage.setAlarm(Date.now() + RETENTION_ALARM_MS);
  }
}
