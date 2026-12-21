// Plugin version checks. A connector sends its version in X-HH-Plugin-Version;
// the relay answers with X-HH-Update-Available when a newer plugin exists, and
// refuses with 426 only below HH_PLUGIN_MIN. A request with no version header
// (a plugin from before this existed) is never refused: it could not show the
// message anyway.
import type { Env } from './env.js';

export const VERSION_HEADER = 'x-hh-plugin-version';
export const UPDATE_HEADER = 'x-hh-update-available';
export const UPDATE_COMMAND =
  'claude plugin marketplace update handoff-hub && claude plugin uninstall handoff-hub@handoff-hub && claude plugin install handoff-hub@handoff-hub (then restart Claude Code)';

/** "1.2.3" -> [1,2,3]; null when it is not a plain dotted number. */
export function parseVersion(v: string | null | undefined): number[] | null {
  if (!v) return null;
  const m = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:[-+].*)?$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** True when version a is older than b. Unparseable input is never "older". */
export function isOlder(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i]! !== y[i]!) return x[i]! < y[i]!;
  return false;
}

export function clientVersion(request: Request): string | null {
  const v = request.headers.get(VERSION_HEADER);
  return parseVersion(v) ? v!.trim() : null;
}

/** The 426 body when this plugin is below the minimum, else null. */
export function tooOld(version: string | null, env: Env): Record<string, unknown> | null {
  if (!isOlder(version, env.HH_PLUGIN_MIN)) return null;
  return {
    error: 'update_required',
    min_supported: env.HH_PLUGIN_MIN,
    latest: env.HH_PLUGIN_LATEST ?? env.HH_PLUGIN_MIN,
    update: UPDATE_COMMAND,
  };
}

/** Adds the update hint to a response for a plugin that is behind `latest`. */
export function withUpdateHint(res: Response, version: string | null, env: Env): Response {
  if (!isOlder(version, env.HH_PLUGIN_LATEST)) return res;
  if (res.status === 101 || (res.headers.get('content-type') ?? '').startsWith('text/event-stream')) return res;
  const out = new Response(res.body, res);
  out.headers.set(UPDATE_HEADER, env.HH_PLUGIN_LATEST!);
  return out;
}
