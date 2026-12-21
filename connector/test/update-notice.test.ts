import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isOlder, noteRelayHeaders, updateNotice, versionHeaders } from '../src/update-notice.js';

const hdrs = (v: string | null) => ({ get: (n: string) => (n === 'x-hh-update-available' ? v : null) });
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'hh-upd-'));
  process.env.HANDOFF_HUB_HOME = dir;
});
afterEach(() => {
  delete process.env.HANDOFF_HUB_HOME;
  rmSync(dir, { recursive: true, force: true });
});

describe('update notice', () => {
  it('compares versions numerically', () => {
    expect(isOlder('0.3.9', '0.3.17')).toBe(true);
    expect(isOlder('0.3.17', '0.3.17')).toBe(false);
    expect(isOlder('dev', '0.3.17')).toBe(false);
  });

  it('sends the version only when it is a real one', () => {
    expect(versionHeaders('0.3.18')).toEqual({ 'x-hh-plugin-version': '0.3.18' });
    expect(versionHeaders('dev')).toEqual({});
  });

  it('no notice until the relay says a newer plugin exists', () => {
    expect(updateNotice('0.3.17')).toBeNull();
    noteRelayHeaders(hdrs(null), '0.3.17');
    expect(updateNotice('0.3.17')).toBeNull();
  });

  it('remembers the hint, shows the update command, and stops once updated', () => {
    noteRelayHeaders(hdrs('0.4.0'), '0.3.17');
    const n = updateNotice('0.3.17');
    expect(n).toContain('0.4.0');
    expect(n).toContain('claude plugin marketplace update handoff-hub');
    expect(updateNotice('0.4.0')).toBeNull();
  });

  it('ignores a hint that is not newer or not a version', () => {
    noteRelayHeaders(hdrs('0.3.17'), '0.3.17');
    noteRelayHeaders(hdrs('junk'), '0.3.17');
    expect(updateNotice('0.3.17')).toBeNull();
  });
});
