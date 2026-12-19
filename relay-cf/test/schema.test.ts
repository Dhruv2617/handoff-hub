// Port of backend/tests/test_schema.py
import { describe, expect, it } from 'vitest';
import { newUlid } from '../src/ids.js';
import { parseSendInput } from '../src/schema.js';

const base = () => ({ type: 'update', feature_id: 'f', text: 'x', client_msg_id: newUlid() });

describe('SendInput', () => {
  it('reply requires in_reply_to', () => {
    expect(parseSendInput({ type: 'reply', feature_id: 'FEAT-recs', text: 'x', client_msg_id: newUlid() }).ok).toBe(false);
  });
  it('wait only on question', () => {
    expect(parseSendInput({ ...base(), wait: true }).ok).toBe(false);
    expect(parseSendInput({ ...base(), type: 'question', wait: true }).ok).toBe(true);
  });
  it('rejected is not client-settable', () => {
    expect(parseSendInput({ ...base(), type: 'rejected' }).ok).toBe(false);
  });
  it('text too long', () => {
    expect(parseSendInput({ ...base(), type: 'question', text: 'a'.repeat(32001) }).ok).toBe(false);
    expect(parseSendInput({ ...base(), type: 'question', text: 'a'.repeat(32000) }).ok).toBe(true);
  });
  it('text and feature_id bounds', () => {
    expect(parseSendInput({ ...base(), text: '' }).ok).toBe(false);
    expect(parseSendInput({ ...base(), feature_id: '' }).ok).toBe(false);
    expect(parseSendInput({ ...base(), feature_id: 'a b' }).ok).toBe(false);
    expect(parseSendInput({ ...base(), feature_id: 'a'.repeat(65) }).ok).toBe(false);
  });
  it('to defaults to null and accepts a value', () => {
    const a = parseSendInput(base());
    expect(a.ok && a.value.to).toBeNull();
    const b = parseSendInput({ ...base(), to: 'abc' });
    expect(b.ok && b.value.to).toBe('abc');
  });
  it('limits on optional fields', () => {
    expect(parseSendInput({ ...base(), client_msg_id: 'c'.repeat(129) }).ok).toBe(false);
    expect(parseSendInput({ ...base(), to: 't'.repeat(65) }).ok).toBe(false);
    expect(parseSendInput({ ...base(), supersedes: 's'.repeat(129) }).ok).toBe(false);
  });
  it('counts code points like pydantic', () => {
    expect(parseSendInput({ ...base(), text: '😀'.repeat(32000) }).ok).toBe(true);
  });
});
