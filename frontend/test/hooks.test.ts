import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { saveState, type SessionState } from '../src/state.js';
import type { Message } from '../src/schema.js';

const HOOKS_DIR = path.join(__dirname, '../plugin/hooks');
const HOME_DIR = mkdtempSync(path.join(tmpdir(), 'hh-hooks-home-'));

// Hook scripts resolve HANDOFF_HUB_HOME lazily (at call time), so pointing
// the whole test file at one temp home and giving each test its own cwd
// (state files are keyed by a hash of cwd) is enough isolation.
process.env.HANDOFF_HUB_HOME = HOME_DIR;

afterAll(() => {
  rmSync(HOME_DIR, { recursive: true, force: true });
});

function baseMessage(overrides: Partial<Message> = {}): Message {
  return {
    msg_id: 'M-DEFAULT',
    pairing_id: 'p1',
    from_peer: 'peerB',
    to_peer: 'peerA',
    feature_id: 'f1',
    type: 'question',
    text: 'text',
    seq: 1,
    question_id: null,
    in_reply_to: null,
    ref_msg_id: null,
    wait: null,
    supersedes: null,
    status: 'delivered',
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

function baseState(overrides: Partial<SessionState> = {}): SessionState {
  return {
    relayUrl: 'http://localhost:8787',
    peerId: 'peerA',
    peerToken: 'tok',
    pairingId: 'p1',
    prefix: 'D',
    partner: { id: 'peerB', name: 'Priya', role: 'backend' },
    mode: 'auto',
    featureId: 'f1',
    lastSeenSeq: 0,
    pending: {},
    waits: [],
    ...overrides,
  };
}

function newCwd(): string {
  return mkdtempSync(path.join(tmpdir(), 'hh-hooks-cwd-'));
}

/**
 * Runs a plugin hook script as a real subprocess (`npx tsx <script>`),
 * piping `stdin` (merged with `cwd`) as its JSON input and returning
 * whatever it writes to stdout.
 */
function runHook(script: string, stdin: Record<string, unknown>, opts: { cwd?: string } = {}): string {
  const cwd = opts.cwd ?? (stdin.cwd as string | undefined) ?? newCwd();
  const payload = { ...stdin, cwd };
  const res = spawnSync('npx', ['tsx', path.join(HOOKS_DIR, script)], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env },
    timeout: 20000,
  });
  if (res.status !== 0) {
    throw new Error(`hook ${script} exited ${res.status}: ${res.stderr}`);
  }
  return res.stdout.trim();
}

describe('manual-gate.ts', () => {
  test('gate asks in manual mode', () => {
    const cwd = newCwd();
    saveState(
      cwd,
      baseState({
        mode: 'manual',
        pending: { 'M-Q2': baseMessage({ msg_id: 'M-Q2', type: 'question', question_id: 'M-Q2' }) },
      })
    );
    const input = {
      tool_name: 'mcp__plugin_handoff-hub_handoff-hub__accept_message',
      tool_input: { msg_id: 'M-Q2' },
      cwd,
    };
    const out = JSON.parse(runHook('manual-gate.ts', input));
    expect(out.hookSpecificOutput.permissionDecision).toBe('ask');
    expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('M-Q2');
  });

  test('gate allows in auto mode', () => {
    const cwd = newCwd();
    saveState(
      cwd,
      baseState({
        mode: 'auto',
        pending: { 'M-Q3': baseMessage({ msg_id: 'M-Q3', type: 'handoff' }) },
      })
    );
    const input = {
      tool_name: 'mcp__plugin_handoff-hub_handoff-hub__accept_message',
      tool_input: { msg_id: 'M-Q3' },
      cwd,
    };
    const out = JSON.parse(runHook('manual-gate.ts', input));
    expect(out.hookSpecificOutput.permissionDecision).toBe('allow');
    expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse');
  });
});

describe('session-start.ts', () => {
  test('silent when not paired', () => {
    const emptyDir = newCwd();
    const out = runHook('session-start.ts', { cwd: emptyDir });
    expect(out).toBe('');
  });

  test('lists unread ids when paired', () => {
    const cwd = newCwd();
    saveState(
      cwd,
      baseState({
        mode: 'auto',
        pending: { 'M-Q2': baseMessage({ msg_id: 'M-Q2', type: 'question', question_id: 'M-Q2' }) },
        waits: [{ ids: ['M-Q7'], mode: 'all' }],
      })
    );
    const out = runHook('session-start.ts', { cwd });
    expect(out).toContain('M-Q2');
    expect(out).toContain('Priya');
    expect(out).toContain('M-Q7');
  });
});
