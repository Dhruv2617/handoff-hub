import { describe, expect, test } from 'vitest';
import { newPairCode, prefixFor, questionId, newUlid, PAIR_CODE_ALPHABET } from '../src/ids.js';

describe('ids', () => {
  test('newPairCode matches format', () => {
    expect(newPairCode()).toMatch(/^[ABCDEFGHJKMNPQRSTVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTVWXYZ23456789]{4}$/);
  });

  test('newPairCode is deterministic with rand', () => {
    const rand = () => 0;
    expect(newPairCode(rand)).toBe(`${PAIR_CODE_ALPHABET[0].repeat(4)}-${PAIR_CODE_ALPHABET[0].repeat(4)}`);
  });

  test('prefixFor basic', () => {
    expect(prefixFor('dhruv')).toBe('D');
  });

  test('prefixFor no clash', () => {
    expect(prefixFor('Manish', 'D')).toBe('M');
  });

  test('prefixFor clash uses two letters', () => {
    expect(prefixFor('Deepak', 'D')).toBe('DE');
  });

  test('prefixFor no letters falls back to P', () => {
    expect(prefixFor('123')).toBe('P');
  });

  test('questionId format', () => {
    expect(questionId('M', 3)).toBe('M-Q3');
  });

  test('newUlid returns a ulid-shaped string', () => {
    expect(newUlid()).toMatch(/^[0-9A-Z]{26}$/);
  });
});
