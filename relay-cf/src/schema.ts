// Port of backend/src/hh_relay/schema.py (pydantic) and the request-body models
// in app.py. Mirrors connector/src/schema.ts. Any failure maps to the relay's
// {"error": "schema_invalid"} 400.

export const MESSAGE_TYPES = ['handoff', 'question', 'reply', 'update', 'done', 'rejected'] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];
export type Mode = 'manual' | 'auto';
export const BROADCAST = '*';
export const MAX_TEXT_LENGTH = 32000;

export interface SendInput {
  type: MessageType;
  feature_id: string;
  text: string;
  in_reply_to: string | null;
  wait: boolean | null;
  supersedes: string | null;
  to: string | null;
  client_msg_id: string;
}

export interface Message {
  msg_id: string;
  pairing_id: string;
  from_peer: string;
  to_peer: string;
  feature_id: string;
  type: MessageType;
  text: string;
  seq: number;
  question_id: string | null;
  in_reply_to: string | null;
  ref_msg_id: string | null;
  wait: boolean | null;
  supersedes: string | null;
  status: 'delivered' | 'accepted' | 'rejected';
  created_at: string;
}

/** Length in Unicode code points (what pydantic's max_length counts). */
export function cpLength(s: string): number {
  if (s.length <= 1) return s.length;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false };
const bad = { ok: false } as const;
const good = <T>(value: T): Parsed<T> => ({ ok: true, value });

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function str(o: Obj, key: string, max: number, min = 0): string | undefined {
  const v = o[key];
  if (typeof v !== 'string') return undefined;
  const n = cpLength(v);
  if (n < min || n > max) return undefined;
  return v;
}

function optStr(o: Obj, key: string, max: number): string | null | undefined {
  const v = o[key];
  if (v === undefined || v === null) return null;
  return str(o, key, max);
}

export function parsePairingCreate(body: unknown): Parsed<{ name: string; role: string }> {
  if (!isObj(body)) return bad;
  const name = str(body, 'name', 80);
  const role = str(body, 'role', 40);
  if (name === undefined || role === undefined) return bad;
  return good({ name, role });
}

export function parsePairingJoin(body: unknown): Parsed<{ code: string; name: string; role: string }> {
  if (!isObj(body)) return bad;
  const code = str(body, 'code', 64);
  const name = str(body, 'name', 80);
  const role = str(body, 'role', 40);
  if (code === undefined || name === undefined || role === undefined) return bad;
  return good({ code, name, role });
}

export function parseMode(body: unknown): Parsed<Mode> {
  if (!isObj(body) || (body.mode !== 'manual' && body.mode !== 'auto')) return bad;
  return good(body.mode);
}

export function parseDelivery(body: unknown): Parsed<'channel' | 'poll'> {
  if (!isObj(body) || (body.delivery !== 'channel' && body.delivery !== 'poll')) return bad;
  return good(body.delivery);
}

export function parseStatusBody(
  body: unknown,
): Parsed<{ status: 'accepted' | 'rejected'; reason: string | null }> {
  if (!isObj(body) || (body.status !== 'accepted' && body.status !== 'rejected')) return bad;
  const reason = optStr(body, 'reason', MAX_TEXT_LENGTH);
  if (reason === undefined) return bad;
  return good({ status: body.status, reason });
}

const FEATURE_RE = /^[A-Za-z0-9._-]+$/;

export function parseSendInput(body: unknown): Parsed<SendInput> {
  if (!isObj(body)) return bad;
  const type = body.type;
  if (typeof type !== 'string' || !(MESSAGE_TYPES as readonly string[]).includes(type)) return bad;
  const feature_id = str(body, 'feature_id', 64, 1);
  if (feature_id === undefined || !FEATURE_RE.test(feature_id)) return bad;
  const text = str(body, 'text', MAX_TEXT_LENGTH, 1);
  if (text === undefined) return bad;
  const in_reply_to = optStr(body, 'in_reply_to', 128);
  const supersedes = optStr(body, 'supersedes', 128);
  const to = optStr(body, 'to', 64);
  const client_msg_id = str(body, 'client_msg_id', 128);
  if (in_reply_to === undefined || supersedes === undefined || to === undefined || client_msg_id === undefined) {
    return bad;
  }
  let wait: boolean | null = null;
  if (body.wait !== undefined && body.wait !== null) {
    if (typeof body.wait !== 'boolean') return bad;
    wait = body.wait;
  }
  // _check_type_rules
  if (type === 'rejected') return bad;
  if (type === 'reply' && in_reply_to === null) return bad;
  if (wait !== null && type !== 'question') return bad;
  return good({ type: type as MessageType, feature_id, text, in_reply_to, wait, supersedes, to, client_msg_id });
}
