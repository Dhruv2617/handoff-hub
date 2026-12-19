// Port of backend/src/hh_relay/guards.py.

// Secret patterns, checked against the message text (line endings normalised).
// Differences from Python's re: JS word boundaries and \w are ASCII-only (Python's
// are Unicode-aware), and `$` under the m flag also matches before the Unicode
// line separators U+2028 and U+2029.
export const SECRET_PATTERNS: Array<[string, RegExp]> = [
  ['aws_key', /AKIA[0-9A-Z]{16}/],
  ['private_key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['openai_style', /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/],
  ['github_token', /\bgh[pousr]_[A-Za-z0-9]{36}\b/],
  ['slack_token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  // An env-style assignment of a literal secret: NAME_KEY=value, where the name
  // holds KEY/SECRET/TOKEN/PASSWORD and the value is one 12+ char literal
  // (optionally quoted, optionally followed by , or ;). Code that merely names a
  // key is ordinary handoff text and must not be refused, so values that are
  // calls or expressions (contain "(", "${", "://"), env lookups
  // (process.env..., os.environ..., $VAR) or dotted references
  // (config.openai.apiKey) do not count.
  [
    'env_secret',
    new RegExp(
      String.raw`^[ \t]*(?:(?:export|const|let|var)[ \t]+)?["']?[A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*["']?` +
        String.raw`[ \t]*[=:][ \t]*` +
        String.raw`(?!process\.env|os\.environ|env\.|\$|[A-Za-z_][\w$]*(?:\.[\w$]+)+[ \t]*[,;]?[ \t]*$)` +
        String.raw`(["']?)(?![^\n]*(?:\(|\$\{|://))[^\s"']{12,}(?<![-_/.])\1[ \t]*[,;]?[ \t]*(?:#.*)?$`,
      'mi',
    ),
  ],
  ['github_pat', /\bgithub_pat_[A-Za-z0-9_]{20,}/],
  ['stripe_key', /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/],
  ['google_api_key', /\bAIza[0-9A-Za-z_-]{35}/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ['bearer_token', /\bBearer[ \t]+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{20,}/i],
];

/** Names of every secret pattern that matches text, in a stable order. */
export function findSecrets(text: string): string[] {
  const t = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return SECRET_PATTERNS.filter(([, re]) => re.test(t)).map(([name]) => name);
}

/** Per-key sliding-window limiter: at most perHour hits in any rolling 3600s
 * window. In-memory only; `now` is in seconds. */
export class RateLimiter {
  static readonly WINDOW_SECONDS = 3600;
  static readonly SWEEP_INTERVAL_SECONDS = 300;
  readonly hits = new Map<string, number[]>();
  private lastSweep: number;

  constructor(
    public perHour: number,
    private now: () => number = () => Date.now() / 1000,
  ) {
    this.lastSweep = now();
  }

  /** Record a hit. Returns [allowed, retryAfterSeconds]. */
  hit(key: string): [boolean, number | null] {
    const now = this.now();
    if (now - this.lastSweep > RateLimiter.SWEEP_INTERVAL_SECONDS) this.sweep();
    const windowStart = now - RateLimiter.WINDOW_SECONDS;
    let hits = this.hits.get(key);
    if (!hits) {
      hits = [];
      this.hits.set(key, hits);
    }
    while (hits.length && hits[0]! <= windowStart) hits.shift();
    if (hits.length >= this.perHour) {
      return [false, hits[0]! + RateLimiter.WINDOW_SECONDS - now];
    }
    hits.push(now);
    return [true, null];
  }

  /** Drop every key whose hits have all aged out of the window. */
  sweep(): void {
    const now = this.now();
    this.lastSweep = now;
    const cutoff = now - RateLimiter.WINDOW_SECONDS;
    for (const [key, hits] of [...this.hits]) {
      if (!hits.length || hits[hits.length - 1]! <= cutoff) this.hits.delete(key);
    }
  }

  /** Undo the most recent hit() for key (idempotent retry or failed send). */
  refund(key: string): void {
    this.hits.get(key)?.pop();
  }
}
