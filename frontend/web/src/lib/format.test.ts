import { describe, expect, test } from 'vitest';
import { listeningOf } from './format';
import type { Peer } from './types';

const base: Peer = {
  id: 'p', pairing_id: 'r', name: 'N', role: 'member', prefix: 'N', mode: 'manual', last_seen: null, delivery: 'unknown',
};

describe('listeningOf', () => {
  test('uses the explicit listening field when present', () => {
    expect(listeningOf({ ...base, listening: 'channel' })).toBe('channel');
    expect(listeningOf({ ...base, listening: null, online: true })).toBeNull();
  });
  test('falls back to presence and delivery', () => {
    const now = 1000;
    expect(listeningOf({ ...base, last_seen: 990, delivery: 'channel' }, now)).toBe('channel');
    expect(listeningOf({ ...base, last_seen: 990 }, now)).toBe('hook');
    expect(listeningOf({ ...base, last_seen: 100 }, now)).toBeNull();
  });
});
