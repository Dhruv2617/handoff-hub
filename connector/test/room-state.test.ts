import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadState, stateFile, viewerUrl } from '../src/state.js';

let hhHome: string;
let cwd: string;

beforeEach(() => {
  hhHome = mkdtempSync(path.join(tmpdir(), 'hh-home-'));
  process.env.HANDOFF_HUB_HOME = hhHome;
  cwd = mkdtempSync(path.join(tmpdir(), 'hh-cwd-'));
});

afterEach(() => {
  delete process.env.HANDOFF_HUB_HOME;
  delete process.env.HANDOFF_HUB_VIEWER_URL;
  rmSync(hhHome, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

describe('loadState legacy partner', () => {
  test('loadState normalises legacy partner into peers', () => {
    const file = stateFile(cwd);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        relayUrl: 'https://r.example',
        peerId: 'P1',
        peerToken: 't',
        pairingId: 'PA',
        prefix: 'D',
        partner: { id: 'P2', name: 'Manish', role: 'frontend' },
        mode: 'manual',
        featureId: 'f',
        lastSeenSeq: 0,
        pending: {},
        waits: [],
      })
    );
    const state = loadState(cwd)!;
    expect(state.peers).toEqual({ P2: { name: 'Manish', role: 'frontend' } });
    expect('partner' in state).toBe(false);
  });

  test('loadState gives peers {} when neither partner nor peers present', () => {
    const file = stateFile(cwd);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ relayUrl: 'https://r', peerId: 'P1', partner: null }));
    expect(loadState(cwd)!.peers).toEqual({});
  });
});

describe('viewerUrl', () => {
  test('viewerUrl uses the relay origin for an https relay', () => {
    expect(viewerUrl('https://handoff-hub-relay.example.workers.dev', 'PA', 'tok')).toBe(
      'https://handoff-hub-relay.example.workers.dev/room/PA?as=tok'
    );
  });

  test('viewerUrl uses the relay origin for a local relay', () => {
    expect(viewerUrl('http://localhost:8787', 'PA', 'tok')).toBe('http://localhost:8787/room/PA?as=tok');
  });

  test('viewerUrl honours HANDOFF_HUB_VIEWER_URL', () => {
    process.env.HANDOFF_HUB_VIEWER_URL = 'https://view.example.com/';
    expect(viewerUrl('https://relay.example', 'PA', 'tok')).toBe('https://view.example.com/room/PA?as=tok');
  });

  test('viewerUrl output is <base>/room/<id>?as=<token>', () => {
    expect(viewerUrl('https://r.example', 'a b', 'x/y')).toBe('https://r.example/room/a%20b?as=x%2Fy');
  });
});
