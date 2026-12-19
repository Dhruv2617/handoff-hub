import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPolling } from './poll';

type Doc = { visibilityState: string; listeners: Array<() => void>; addEventListener: (t: string, f: () => void) => void; removeEventListener: (t: string, f: () => void) => void };
let doc: Doc;

beforeEach(() => {
  vi.useFakeTimers();
  doc = {
    visibilityState: 'visible',
    listeners: [],
    addEventListener: (_t, f) => void doc.listeners.push(f),
    removeEventListener: (_t, f) => void (doc.listeners = doc.listeners.filter((x) => x !== f)),
  };
  (globalThis as { document?: unknown }).document = doc;
});
afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as { document?: unknown }).document;
});

const setVisibility = (v: string) => {
  doc.visibilityState = v;
  doc.listeners.forEach((f) => f());
};

describe('startPolling', () => {
  it('runs now, then every interval', () => {
    const fn = vi.fn();
    const stop = startPolling(fn, 1000);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(3000);
    expect(fn).toHaveBeenCalledTimes(4);
    stop();
  });

  it('does not poll while the tab is hidden, and catches up when shown', () => {
    const fn = vi.fn();
    const stop = startPolling(fn, 1000);
    setVisibility('hidden');
    fn.mockClear();
    vi.advanceTimersByTime(60_000);
    expect(fn).not.toHaveBeenCalled();
    setVisibility('visible');
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2000);
    expect(fn).toHaveBeenCalledTimes(3);
    stop();
  });

  it('stop() ends the timer and the visibility listener', () => {
    const fn = vi.fn();
    const stop = startPolling(fn, 1000);
    stop();
    fn.mockClear();
    vi.advanceTimersByTime(5000);
    setVisibility('visible');
    expect(fn).not.toHaveBeenCalled();
    expect(doc.listeners).toHaveLength(0);
  });
});
