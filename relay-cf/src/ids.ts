// Port of backend/src/hh_relay/ids.py plus token helpers.
import { createHash } from 'node:crypto';

export const PAIR_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

function pick(rand?: () => number): string {
  if (rand) {
    const index = Math.min(Math.floor(rand() * PAIR_CODE_ALPHABET.length), PAIR_CODE_ALPHABET.length - 1);
    return PAIR_CODE_ALPHABET[index]!;
  }
  // Rejection sampling: 240 = 8 * 30, so bytes >= 240 are dropped (no modulo bias).
  for (;;) {
    const b = randomBytes(1)[0]!;
    if (b < 240) return PAIR_CODE_ALPHABET[b % PAIR_CODE_ALPHABET.length]!;
  }
}

/** A pair code in the form XXXX-XXXX. */
export function newPairCode(rand?: () => number): string {
  let a = '';
  let b = '';
  for (let i = 0; i < 4; i++) a += pick(rand);
  for (let i = 0; i < 4; i++) b += pick(rand);
  return `${a}-${b}`;
}

/** First letter of name, uppercased, disambiguated against every prefix already
 * taken in the room: two letters if free, else a digit suffix (D2, D3, ...). 'P'
 * when the name has no Latin letter. */
export function prefixFor(name: string, ...taken: Array<string | null | undefined>): string {
  const used = new Set(taken.filter((t): t is string => !!t).map((t) => t.toUpperCase()));
  const letters = name.match(/[A-Za-z]/g) ?? [];
  const candidate = letters.length ? letters[0]!.toUpperCase() : 'P';
  if (!used.has(candidate)) return candidate;
  if (letters.length >= 2) {
    const two = (letters[0]! + letters[1]!).toUpperCase();
    if (!used.has(two)) return two;
  }
  let n = 2;
  while (used.has(`${candidate}${n}`)) n++;
  return `${candidate}${n}`;
}

export function questionId(prefix: string, n: number): string {
  return `${prefix}-Q${n}`;
}

/** 26-char ULID (48-bit ms timestamp + 80 random bits, Crockford base32). */
export function newUlid(nowMs: number = Date.now()): string {
  let t = nowMs;
  let time = '';
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32]! + time;
    t = Math.floor(t / 32);
  }
  const r = randomBytes(16);
  let rand = '';
  for (let i = 0; i < 16; i++) rand += CROCKFORD[r[i]! % 32]!;
  return time + rand;
}

const ULID_RE = /^[0-9A-Z]{26}$/;
export function isUlid(s: string): boolean {
  return ULID_RE.test(s);
}

/** Like Python's secrets.token_urlsafe(n): n random bytes, base64url, no padding. */
export function tokenUrlsafe(nBytes: number): string {
  const bytes = randomBytes(nBytes);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

// A peer id and a peer token both start with the id of their room, so the Worker
// can route a request to the right Durable Object without a lookup. Clients treat
// both as opaque strings (connector/src/schema.ts only types them as string).
export function newPeerId(pairingId: string, nowMs?: number): string {
  return `${pairingId}-${newUlid(nowMs)}`;
}

export function newPeerToken(pairingId: string): string {
  return `${pairingId}.${tokenUrlsafe(32)}`;
}

export function pairingIdOfPeerId(peerId: string): string | null {
  const m = /^([0-9A-Z]{26})-[0-9A-Z]{26}$/.exec(peerId);
  return m ? m[1]! : null;
}

export function pairingIdOfToken(token: string): string | null {
  const i = token.indexOf('.');
  if (i !== 26) return null;
  const id = token.slice(0, 26);
  return isUlid(id) ? id : null;
}
