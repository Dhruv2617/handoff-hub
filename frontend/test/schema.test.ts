import { describe, expect, test } from 'vitest';
import { SendInput, Message } from '../src/schema.js';
import { newUlid } from '../src/ids.js';

describe('SendInput', () => {
  test('reply without in_reply_to is rejected', () => {
    expect(
      SendInput.safeParse({ type: 'reply', feature_id: 'FEAT-recs', text: 'x', client_msg_id: newUlid() })
        .success
    ).toBe(false);
  });

  test('wait on non-question type is rejected even when false', () => {
    expect(
      SendInput.safeParse({
        type: 'update',
        feature_id: 'f',
        text: 'x',
        wait: true,
        client_msg_id: newUlid(),
      }).success
    ).toBe(false);
    expect(
      SendInput.safeParse({
        type: 'update',
        feature_id: 'f',
        text: 'x',
        wait: false,
        client_msg_id: newUlid(),
      }).success
    ).toBe(false);
  });

  test("type 'rejected' is never valid client input", () => {
    expect(
      SendInput.safeParse({ type: 'rejected', feature_id: 'f', text: 'x', client_msg_id: newUlid() })
        .success
    ).toBe(false);
  });

  test('text over 32000 chars is rejected', () => {
    expect(
      SendInput.safeParse({
        type: 'question',
        feature_id: 'f',
        text: 'a'.repeat(32001),
        client_msg_id: newUlid(),
      }).success
    ).toBe(false);
  });

  test('text at 32000 chars is accepted', () => {
    expect(
      SendInput.safeParse({
        type: 'question',
        feature_id: 'f',
        text: 'a'.repeat(32000),
        client_msg_id: newUlid(),
      }).success
    ).toBe(true);
  });

  test('empty text is rejected', () => {
    expect(
      SendInput.safeParse({ type: 'handoff', feature_id: 'f', text: '', client_msg_id: newUlid() })
        .success
    ).toBe(false);
  });

  test('feature_id with invalid characters is rejected', () => {
    expect(
      SendInput.safeParse({
        type: 'handoff',
        feature_id: 'bad id!',
        text: 'x',
        client_msg_id: newUlid(),
      }).success
    ).toBe(false);
  });

  test('question with wait:true is accepted', () => {
    expect(
      SendInput.safeParse({
        type: 'question',
        feature_id: 'f',
        text: 'x',
        wait: true,
        client_msg_id: newUlid(),
      }).success
    ).toBe(true);
  });

  test('reply with in_reply_to is accepted', () => {
    expect(
      SendInput.safeParse({
        type: 'reply',
        feature_id: 'f',
        text: 'x',
        in_reply_to: 'M-Q1',
        client_msg_id: newUlid(),
      }).success
    ).toBe(true);
  });
});

describe('Message', () => {
  test('parses a full message', () => {
    const msg = {
      msg_id: newUlid(),
      pairing_id: newUlid(),
      from_peer: newUlid(),
      to_peer: newUlid(),
      feature_id: 'f',
      type: 'handoff',
      text: 'hello',
      seq: 1,
      question_id: null,
      in_reply_to: null,
      ref_msg_id: null,
      wait: null,
      supersedes: null,
      status: 'delivered',
      created_at: new Date().toISOString(),
    };
    expect(Message.safeParse(msg).success).toBe(true);
  });
});
