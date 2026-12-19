// Small HTTP helpers shared by the Worker and the Durable Objects.
export const MAX_BODY_BYTES = 256 * 1024;

export class HttpError extends Error {
  constructor(
    public status: number,
    public body: Record<string, unknown>,
  ) {
    super(JSON.stringify(body));
  }
}

export const fail = (status: number, error: string, extra: Record<string, unknown> = {}): HttpError =>
  new HttpError(status, { error, ...extra });

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  if (status === 204) return new Response(null, { status, headers });
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export function errorResponse(e: unknown): Response {
  if (e instanceof HttpError) return json(e.status, e.body);
  console.error('internal error', e instanceof Error ? e.message : String(e));
  return json(500, { error: 'internal' });
}

/** Read a request body as text, refusing more than `limit` bytes (413). */
export async function readBodyLimited(request: Request, limit = MAX_BODY_BYTES): Promise<string> {
  const declared = request.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > limit) {
    throw fail(413, 'payload_too_large');
  }
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw fail(413, 'payload_too_large');
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** A JSON body that must be an object; anything else is schema_invalid (400). */
export async function readJson(request: Request): Promise<unknown> {
  const text = await readBodyLimited(request);
  try {
    return JSON.parse(text);
  } catch {
    throw fail(400, 'schema_invalid');
  }
}

export async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const v = await readJson(request);
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw fail(400, 'schema_invalid');
  return v as Record<string, unknown>;
}

/** Python int(): optional whitespace and sign, digits only. */
export function parsePyInt(s: string | null, dflt: number): number {
  if (s === null) return dflt;
  if (!/^\s*[+-]?\d+\s*$/.test(s)) throw fail(400, 'schema_invalid');
  return Number(s);
}

/** Python float(): also accepts nan/inf/infinity. */
export function parsePyFloat(s: string | null, dflt: number): number {
  if (s === null) return dflt;
  const t = s.trim().toLowerCase();
  if (/^[+-]?(nan)$/.test(t)) return NaN;
  const m = /^([+-]?)(inf|infinity)$/.exec(t);
  if (m) return m[1] === '-' ? -Infinity : Infinity;
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/.test(t)) throw fail(400, 'schema_invalid');
  return Number(t);
}

export function parsePyBool(s: string | null, dflt: boolean): boolean {
  if (s === null) return dflt;
  const t = s.trim().toLowerCase();
  if (['1', 'true', 't', 'yes', 'y', 'on'].includes(t)) return true;
  if (['0', 'false', 'f', 'no', 'n', 'off'].includes(t)) return false;
  throw fail(400, 'schema_invalid');
}

/** The bearer token of an Authorization header, or null. */
export function bearerToken(request: Request): string | null {
  const authorization = request.headers.get('authorization') ?? '';
  const i = authorization.indexOf(' ');
  const scheme = i === -1 ? authorization : authorization.slice(0, i);
  const token = i === -1 ? '' : authorization.slice(i + 1);
  if (scheme.toLowerCase() !== 'bearer' || !token) return null;
  return token;
}

/** The client address used for the per-IP pairing limiter. Cloudflare's own
 * header cannot be forged by the client; the others are kept for local use and
 * parity with the Python relay (x-fly-client-ip, x-forwarded-for). */
export function clientIp(request: Request): string {
  const cf = request.headers.get('cf-connecting-ip');
  if (cf) return cf.trim();
  const fly = request.headers.get('x-fly-client-ip');
  if (fly) return fly.trim();
  const fwd = request.headers.get('x-forwarded-for');
  if (fwd) return fwd.split(',')[0]!.trim();
  return 'unknown';
}
