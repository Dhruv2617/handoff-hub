// Port of backend/tests/test_ids.py (+ token/id helpers the Worker adds)
import { describe, expect, it } from 'vitest';
import {
  isUlid, newPairCode, newPeerId, newPeerToken, newUlid, pairingIdOfPeerId, pairingIdOfToken, prefixFor, questionId,
} from '../src/ids.js';

describe('ids', () => {
  it('pair code format', () => {
    for (let i = 0; i < 50; i++) {
      expect(newPairCode()).toMatch(/^[ABCDEFGHJKMNPQRSTVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTVWXYZ23456789]{4}$/);
    }
  });

  it('prefix_for', () => {
    expect(prefixFor('dhruv')).toBe('D');
    expect(prefixFor('Manish', 'D')).toBe('M');
    expect(prefixFor('Deepak', 'D')).toBe('DE');
    expect(prefixFor('123')).toBe('P');
  });

  it('prefix_for: no-letter collision is disambiguated', () => {
    const first = prefixFor('田中');
    expect(first).toBe('P');
    const second = prefixFor('山田', first);
    expect(second).not.toBe(first);
    expect(second).toBe('P2');
  });

  it('prefix_for: single-letter collision is disambiguated', () => {
    expect(prefixFor('D', 'D')).toBe('D2');
  });

  it('prefix_for avoids every taken prefix in a room', () => {
    expect(prefixFor('Deepak', 'D', 'DE')).toBe('D2');
    expect(prefixFor('Dee', 'D', 'DE', 'D2')).toBe('D3');
  });

  it('question_id', () => expect(questionId('M', 3)).toBe('M-Q3'));

  it('ulids are 26 chars and sort by time', () => {
    const a = newUlid(1_000_000);
    const b = newUlid(2_000_000);
    expect(isUlid(a)).toBe(true);
    expect(a < b).toBe(true);
  });

  it('peer ids and tokens carry their room id, nothing else does', () => {
    const room = newUlid();
    expect(pairingIdOfPeerId(newPeerId(room))).toBe(room);
    expect(pairingIdOfToken(newPeerToken(room))).toBe(room);
    expect(newPeerId(room).length).toBeLessThanOrEqual(64);
    expect(pairingIdOfToken('not-a-real-token')).toBeNull();
    expect(pairingIdOfPeerId('does-not-exist')).toBeNull();
  });
});
