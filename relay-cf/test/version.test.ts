import { describe, expect, it } from 'vitest';
import { auth, get, makeRoom, post } from './helpers.js';
import { isOlder, parseVersion } from '../src/version.js';

const ver = (v: string) => ({ 'x-hh-plugin-version': v });

describe('version compare', () => {
  it('parses plain dotted versions only', () => {
    expect(parseVersion('0.3.17')).toEqual([0, 3, 17]);
    expect(parseVersion('1.2.3-beta')).toEqual([1, 2, 3]);
    expect(parseVersion('nope')).toBeNull();
    expect(parseVersion('1.2')).toBeNull();
  });
  it('orders numerically, not as text', () => {
    expect(isOlder('0.3.9', '0.3.17')).toBe(true);
    expect(isOlder('0.3.17', '0.3.9')).toBe(false);
    expect(isOlder('0.3.17', '0.3.17')).toBe(false);
    expect(isOlder('junk', '0.3.17')).toBe(false);
    expect(isOlder('0.3.1', undefined)).toBe(false);
  });
});

describe('plugin version header', () => {
  it('no header: never refused, no hint (plugins from before this existed)', async () => {
    const r = await get('/healthz');
    expect(r.status).toBe(200);
    expect(r.headers.get('x-hh-update-available')).toBeNull();
    const room = await makeRoom();
    expect((await get('/v1/messages', { headers: auth(room.peers[0]!.token) })).status).toBe(200);
  });

  it('behind latest: served, with an update hint', async () => {
    const room = await makeRoom();
    const r = await get('/v1/messages', { headers: { ...auth(room.peers[0]!.token), ...ver('0.3.0') } });
    expect(r.status).toBe(200);
    expect(r.headers.get('x-hh-update-available')).toBe('0.4.0');
    const h = await get('/healthz', { headers: ver('0.3.0') });
    expect(h.headers.get('x-hh-update-available')).toBe('0.4.0');
  });

  it('up to date: no hint', async () => {
    const r = await get('/healthz', { headers: ver('0.4.0') });
    expect(r.status).toBe(200);
    expect(r.headers.get('x-hh-update-available')).toBeNull();
  });

  it('below the minimum: 426 with the update command', async () => {
    const r = await post('/v1/pairings', { headers: ver('0.1.0'), json: { name: 'A', role: 'x' } });
    expect(r.status).toBe(426);
    expect(r.json.error).toBe('update_required');
    expect(r.json.min_supported).toBe('0.2.0');
    expect(r.json.latest).toBe('0.4.0');
    expect(String(r.json.update)).toContain('claude plugin marketplace update');
    // the health check stays up so monitors are not told to update
    expect((await get('/healthz', { headers: ver('0.1.0') })).status).toBe(200);
  });

  it('a garbage header is ignored', async () => {
    expect((await get('/healthz', { headers: ver('not-a-version') })).status).toBe(200);
  });
});
