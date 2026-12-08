import { execFileSync } from 'node:child_process';

// Claude Code never tells an MCP server whether the user enabled its channel,
// and silently drops pushes when they did not. The one reliable signal is how
// Claude Code itself was launched, so look at the command line of this
// process's ancestors for the channel flag naming this plugin.

const FLAG = /--(?:dangerously-load-development-channels|channels)\b/;

export function argsEnableChannel(args: string): boolean {
  return FLAG.test(args) && args.includes('plugin:handoff-hub');
}

export type ProcInfo = { ppid: number; args: string };

function psLookup(pid: number): ProcInfo | null {
  try {
    const out = execFileSync('ps', ['-o', 'ppid=,args=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2000,
    }).trim();
    const m = /^(\d+)\s+(.*)$/s.exec(out);
    return m ? { ppid: Number(m[1]), args: m[2]! } : null;
  } catch {
    return null; // no ps (e.g. Windows) or the process is gone
  }
}

/** True when an ancestor process (up to 6 levels) was started with the channel flag. */
export function launchedWithChannel(
  startPid: number = process.pid,
  lookup: (pid: number) => ProcInfo | null = psLookup
): boolean {
  let pid = startPid;
  for (let depth = 0; depth < 6 && pid > 1; depth++) {
    const info = lookup(pid);
    if (!info) return false;
    if (argsEnableChannel(info.args)) return true;
    pid = info.ppid;
  }
  return false;
}
