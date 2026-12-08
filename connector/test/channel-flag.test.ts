import { describe, expect, test } from 'vitest';
import { argsEnableChannel, launchedWithChannel } from '../src/channel-flag.js';

describe('argsEnableChannel', () => {
  test('dev flag naming the plugin', () => {
    expect(argsEnableChannel('claude --dangerously-load-development-channels plugin:handoff-hub@handoff-hub')).toBe(true);
  });
  test('--channels naming the plugin', () => {
    expect(argsEnableChannel('/usr/bin/node claude --channels plugin:handoff-hub@handoff-hub')).toBe(true);
  });
  test('dev flag for a different plugin does not count', () => {
    expect(argsEnableChannel('claude --dangerously-load-development-channels plugin:other@market')).toBe(false);
  });
  test('plain claude does not count', () => {
    expect(argsEnableChannel('claude --resume')).toBe(false);
  });
});

describe('launchedWithChannel', () => {
  test('finds the flag on an ancestor process', () => {
    const table: Record<number, { ppid: number; args: string }> = {
      10: { ppid: 20, args: 'node server.js' },
      20: { ppid: 30, args: 'claude --channels plugin:handoff-hub@handoff-hub' },
      30: { ppid: 1, args: 'zsh' },
    };
    expect(launchedWithChannel(10, (pid) => table[pid] ?? null)).toBe(true);
  });
  test('false when no ancestor has it, and when lookup fails', () => {
    expect(launchedWithChannel(10, () => null)).toBe(false);
    expect(launchedWithChannel(10, (pid) => (pid === 10 ? { ppid: 1, args: 'claude' } : null))).toBe(false);
  });
});
