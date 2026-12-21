// Plugin version reporting and the "a newer plugin exists" notice.
//
// The connector tells the relay its version (X-HH-Plugin-Version). When the relay
// has a newer one it answers with X-HH-Update-Available. Several processes
// (the MCP server and each hook) see those answers, so the newest version seen is
// saved in the home dir; session start and tool results read it from there.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { homeDir } from './state.js';

// Replaced with plugin.json's version by scripts/build-plugin.mjs. Unbundled
// (tests, tsc) it is 'dev', which is not sent.
declare const __PLUGIN_VERSION__: string | undefined;
export const PLUGIN_VERSION: string = typeof __PLUGIN_VERSION__ === 'string' ? __PLUGIN_VERSION__ : 'dev';

export const UPDATE_COMMAND =
  'claude plugin marketplace update handoff-hub && claude plugin uninstall handoff-hub@handoff-hub && claude plugin install handoff-hub@handoff-hub';

export const VERSION_HEADER = 'x-hh-plugin-version';
export const UPDATE_HEADER = 'x-hh-update-available';

const parse = (v: unknown): number[] | null => {
  const m = typeof v === 'string' ? /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})/.exec(v.trim()) : null;
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};

/** True when a is an older version than b; unparseable input is never older. */
export function isOlder(a: unknown, b: unknown): boolean {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i]! !== y[i]!) return x[i]! < y[i]!;
  return false;
}

/** Headers to add to every request to the relay. */
export function versionHeaders(current: string = PLUGIN_VERSION): Record<string, string> {
  return parse(current) ? { [VERSION_HEADER]: current } : {};
}

const file = (): string => path.join(homeDir(), 'update-available.json');

/** Remember the relay's newest version when it is ahead of this plugin. */
export function noteRelayHeaders(headers: { get(name: string): string | null }, current: string = PLUGIN_VERSION): void {
  try {
    const latest = headers.get(UPDATE_HEADER);
    if (!latest || !parse(latest) || !isOlder(current, latest)) return;
    mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
    writeFileSync(file(), JSON.stringify({ latest }), { mode: 0o600 });
  } catch {
    // a notice must never break a request
  }
}

/** The notice text while a newer plugin exists, else null. */
export function updateNotice(current: string = PLUGIN_VERSION): string | null {
  try {
    if (!existsSync(file())) return null;
    const { latest } = JSON.parse(readFileSync(file(), 'utf8')) as { latest?: string };
    if (!isOlder(current, latest)) return null;
    return `Handoff Hub ${latest} is available (you have ${current}). Tell the user to update: run \`${UPDATE_COMMAND}\` in a terminal, then restart Claude Code.`;
  } catch {
    return null;
  }
}
