import { beforeEach, describe, expect, it } from 'vitest';
import { loadPref, savePref } from './composePref';

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  };
});

describe('compose preference', () => {
  it('defaults to everyone and update', () => {
    expect(loadPref('R1')).toEqual({ to: '*', type: 'update' });
  });
  it('keeps the chosen member and type per room across a reload', () => {
    savePref('R1', { to: 'peer-7', type: 'question' });
    expect(loadPref('R1')).toEqual({ to: 'peer-7', type: 'question' });
    expect(loadPref('R2')).toEqual({ to: '*', type: 'update' });
  });
  it('ignores a corrupt or unknown saved value', () => {
    store.set('hh:compose:R1', '{"to":5,"type":"nope"}');
    expect(loadPref('R1')).toEqual({ to: '*', type: 'update' });
    store.set('hh:compose:R1', 'not json');
    expect(loadPref('R1')).toEqual({ to: '*', type: 'update' });
  });
});
