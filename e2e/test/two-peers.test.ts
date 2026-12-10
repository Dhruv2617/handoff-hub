import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { type ChildProcess, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { RelayClient } from '../../connector/src/relay-client.js';
import { startChannel } from '../../connector/src/channel.js';
import { buildTools, type Tool } from '../../connector/src/tools.js';
import { loadState, saveState, type SessionState } from '../../connector/src/state.js';
import type { FormattedPush } from '../../connector/src/format.js';

// Real end-to-end test: a real Python subprocess relay (backend/), driven by
// two real instances of the connector's logic (tools.ts +
// channel.ts), talking to it over real HTTP/SSE. Per task-11-brief.md, this
// exercises both halves of the already-reviewed-clean Handoff Hub together
// for the first time. If something fails here, the fix belongs in the owning
// task's code (backend/src/hh_relay/* or connector/src/*), never in this test.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const backendDir = path.join(repoRoot, 'backend');

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      if (address === null || typeof address === 'string') {
        srv.close();
        reject(new Error('could not determine free port'));
        return;
      }
      const { port } = address;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForReady(baseUrl: string, deadlineMs: number): Promise<void> {
  const start = Date.now();
  let lastErr: unknown;
  while (Date.now() - start < deadlineMs) {
    try {
      const res = await fetch(`${baseUrl}/v1/me`);
      // 401 (unauthorized, no bearer token) is the documented readiness
      // signal (backend/README.md "Smoke check"): it means the app is up and
      // answering, not that it's broken.
      if (res.status === 401) {
        return;
      }
      lastErr = new Error(`unexpected status ${res.status}`);
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`backend did not become ready in time: ${String(lastErr)}`);
}

/** One in-process connector core: its own tools, channel, state and pushes. */
type Peer = {
  name: string;
  cwd: string;
  home: string;
  client: RelayClient;
  tools: Map<string, Tool>;
  pushes: FormattedPush[];
  channel: { stop(): void } | null;
  call(name: string, args: unknown): Promise<string>;
};

function withHome<T>(home: string, fn: () => T): T {
  // state.ts's homeDir() reads process.env.HANDOFF_HUB_HOME at call time, not
  // at module load. All uses below (loadState/saveState) are synchronous fs
  // calls, so this flip-call-restore never straddles an await: no other task
  // can observe HANDOFF_HUB_HOME between the two assignments, even with two
  // peers' async channel callbacks interleaved at the microtask level.
  const prev = process.env.HANDOFF_HUB_HOME;
  process.env.HANDOFF_HUB_HOME = home;
  try {
    return fn();
  } finally {
    if (prev === undefined) {
      delete process.env.HANDOFF_HUB_HOME;
    } else {
      process.env.HANDOFF_HUB_HOME = prev;
    }
  }
}

function makePeer(name: string, relayUrl: string, root: string): Peer {
  const home = mkdtempSync(path.join(root, `${name}-home-`));
  const cwd = mkdtempSync(path.join(root, `${name}-repo-`));
  const client = new RelayClient(relayUrl);

  const peer: Peer = {
    name,
    cwd,
    home,
    client,
    tools: new Map(),
    pushes: [],
    channel: null,
    call: async (toolName, args) => {
      const tool = peer.tools.get(toolName);
      if (!tool) throw new Error(`unknown tool ${toolName}`);
      return tool.handler(args);
    },
  };

  const tools = buildTools({
    client: () => client,
    state: () => withHome(home, () => loadState(cwd)),
    save: (s: SessionState) => withHome(home, () => saveState(cwd, s)),
    cwd,
    owned: () => true,
  });
  peer.tools = new Map(tools.map((t) => [t.name, t]));

  return peer;
}

function startPeerChannel(peer: Peer): void {
  peer.channel = startChannel({
    client: peer.client,
    getState: () => {
      const s = withHome(peer.home, () => loadState(peer.cwd));
      if (!s) throw new Error(`${peer.name}: no session state`);
      return s;
    },
    save: (s) => withHome(peer.home, () => saveState(peer.cwd, s)),
    push: async (p) => {
      peer.pushes.push(p);
    },
  });
}

function latestPush(peer: Peer): FormattedPush {
  const p = peer.pushes.at(-1);
  if (!p) throw new Error(`${peer.name}: no pushes received`);
  return p;
}

async function waitUntil(fn: () => boolean, timeoutMs = 5000, intervalMs = 25): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

async function waitForPushCount(peer: Peer, count: number, timeoutMs = 5000): Promise<void> {
  await waitUntil(() => peer.pushes.length >= count, timeoutMs);
}

describe('two-peer backend-first scenario (real backend subprocess + real connector instances)', () => {
  let backendProcess: ChildProcess | null = null;
  let relayUrl: string;
  let scratchRoot: string;

  beforeAll(async () => {
    const port = await findFreePort();
    relayUrl = `http://127.0.0.1:${port}`;
    scratchRoot = mkdtempSync(path.join(tmpdir(), 'hh-e2e-'));
    const dbPath = path.join(scratchRoot, 'relay.db');

    backendProcess = spawn('uv', ['run', 'handoff-hub-relay'], {
      cwd: backendDir,
      env: {
        ...process.env,
        PORT: String(port),
        HH_DB_PATH: dbPath,
        // Generous: the scenario sends ~10 messages per side, well under any
        // sane default, but this removes rate limiting as a variable.
        HH_RATE_PER_HOUR: '1000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stderrBuf = '';
    backendProcess.stderr?.on('data', (chunk) => {
      stderrBuf += String(chunk);
    });
    backendProcess.on('exit', (code, signal) => {
      if (code !== null && code !== 0) {
        // Surfaced via the readiness wait's timeout/rejection path if this
        // happens during startup; otherwise just logged for debugging.
        console.error(`[backend] exited early: code=${code} signal=${signal}\n${stderrBuf}`);
      }
    });

    await waitForReady(relayUrl, 20000);
  }, 30000);

  afterAll(async () => {
    if (backendProcess && !backendProcess.killed) {
      backendProcess.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          backendProcess?.kill('SIGKILL');
          resolve();
        }, 5000);
        backendProcess?.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (scratchRoot) {
      rmSync(scratchRoot, { recursive: true, force: true });
    }
  });

  test(
    'D and M pair, exchange a handoff and ten questions, and close the feature',
    async () => {
      const d = makePeer('D', relayUrl, scratchRoot);
      const m = makePeer('M', relayUrl, scratchRoot);

      // --- Pair ---
      const createResult = await d.call('pair_create', { name: 'D', role: 'frontend' });
      const codeMatch = createResult.match(/([A-Z0-9]{4}-[A-Z0-9]{4})/);
      expect(codeMatch).not.toBeNull();
      const code = codeMatch![1];

      const joinResult = await m.call('pair_join', { code, name: 'M', role: 'backend' });
      expect(joinResult).toContain('Joined room with D');
      expect(joinResult).toContain('Room page: ');
      expect(createResult).toContain('Room page: ');

      // The wire contract's default push mode is 'manual' (both backend
      // peers.mode column default and docs/.../2026-12-05-handoff-hub.md
      // Global Constraints: "Modes: manual | auto, default manual"). Confirm
      // both fresh peers actually start manual before relying on it below.
      const dState0 = withHome(d.home, () => loadState(d.cwd));
      const mState0 = withHome(m.home, () => loadState(m.cwd));
      expect(dState0?.mode).toBe('manual');
      expect(mState0?.mode).toBe('manual');

      startPeerChannel(d);
      startPeerChannel(m);

      // --- D sends a handoff; M receives it manual (needs_accept) ---
      const sendHandoffResult = await d.call('send_handoff', { text: 'Starting the thing, over to you. '.repeat(12) });
      expect(sendHandoffResult).toContain('Handoff sent');

      await waitForPushCount(m, 1);
      const handoffPush = latestPush(m);
      expect(handoffPush.meta.needs_accept).toBe('true');
      expect(handoffPush.meta.type).toBe('handoff');
      expect(handoffPush.content).not.toContain('Starting the thing');

      const mState1 = withHome(m.home, () => loadState(m.cwd));
      const pendingHandoffId = Object.keys(mState1!.pending)[0];
      expect(pendingHandoffId).toBeDefined();

      const acceptResult = await m.call('accept_message', { msg_id: pendingHandoffId });
      expect(acceptResult).toContain('Starting the thing, over to you.');

      // --- M asks a question with wait=true; D receives it as M-Q1 ---
      const askResult = await m.call('ask', { question: 'Which branch?', wait: true });
      const mq1 = askResult.split('\n')[0];
      expect(mq1).toBe('M-Q1');

      await waitForPushCount(d, 1);
      const q1Push = latestPush(d);
      expect(q1Push.meta.question_id).toBe('M-Q1');
      expect(q1Push.meta.type).toBe('question');

      // --- D replies; M's push shows in_reply_to: "M-Q1" ---
      const replyResult = await d.call('reply', { in_reply_to: 'M-Q1', answer: 'main' });
      expect(replyResult).toContain('Reply sent');

      await waitForPushCount(m, 2);
      const replyPush = latestPush(m);
      expect(replyPush.meta.in_reply_to).toBe('M-Q1');

      // --- Each side asks 4 more questions and replies in shuffled order ---
      // D asks D-Q1..D-Q4 (D's own question counter starts at 1, independent
      // of M's); M asks M-Q2..M-Q5 (M already used M-Q1 above).
      const dQuestions: string[] = [];
      for (let i = 0; i < 4; i++) {
        const qid = (await d.call('ask', { question: `D question ${i + 1}` })).split('\n')[0]!.trim();
        expect(qid).toBe(`D-Q${i + 1}`);
        dQuestions.push(qid);
      }
      const mQuestions: string[] = [];
      for (let i = 0; i < 4; i++) {
        const qid = (await m.call('ask', { question: `M question ${i + 2}` })).split('\n')[0]!.trim();
        expect(qid).toBe(`M-Q${i + 2}`);
        mQuestions.push(qid);
      }

      // M must see all 4 of D's questions pushed before replying to them.
      await waitForPushCount(m, 2 + 4);
      // D must see all 4 of M's questions pushed before replying to them.
      await waitForPushCount(d, 1 + 4);

      // Reply in a shuffled (not strictly sequential) order on both sides.
      const dReplyOrder = [mQuestions[2], mQuestions[0], mQuestions[3], mQuestions[1]];
      const mReplyOrder = [dQuestions[1], dQuestions[3], dQuestions[0], dQuestions[2]];

      for (const qid of dReplyOrder) {
        const res = await d.call('reply', { in_reply_to: qid, answer: `D answers ${qid}` });
        expect(res).toContain('Reply sent');
      }
      for (const qid of mReplyOrder) {
        const res = await m.call('reply', { in_reply_to: qid, answer: `M answers ${qid}` });
        expect(res).toContain('Reply sent');
      }

      // Let the replies make their round trip over SSE before checking.
      await waitForPushCount(d, 1 + 4 + 4);
      await waitForPushCount(m, 2 + 4 + 4);

      const dOpenAfter = await d.call('open_questions', {});
      const mOpenAfter = await m.call('open_questions', {});
      expect(dOpenAfter).toBe('No open questions.');
      expect(mOpenAfter).toBe('No open questions.');

      // --- Both mark the feature done ---
      const dDone = await d.call('mark_done', { summary: 'D is done' });
      const mDone = await m.call('mark_done', { summary: 'M is done' });
      expect(dDone).toContain('Marked done.');
      expect(mDone).toContain('Marked done.');

      // --- The next send_update from either side hits feature_closed ---
      // buildTools' guard() surfaces every RelayError (not just 429 rate
      // limiting) as readable text instead of a thrown error -- see I5/minor
      // fixes in the final-review fix wave. feature_closed in particular
      // must read as a clear, actionable message, not an opaque exception.
      const dClosed = await d.call('send_update', { text: 'still going?' });
      const mClosed = await m.call('send_update', { text: 'still going?' });
      expect(dClosed).toContain('feature is already closed');
      expect(mClosed).toContain('feature is already closed');

      d.channel?.stop();
      m.channel?.stop();
    },
    60000
  );
});
