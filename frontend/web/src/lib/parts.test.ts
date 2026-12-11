import { describe, expect, test } from 'vitest';
import { joinParts } from './parts';
import type { Message } from './types';

const m = (o: Partial<Message>): Message => ({
  msg_id: 'x',
  pairing_id: 'p',
  feature_id: 'f',
  from_peer: 'a',
  to_peer: '*',
  seq: 1,
  type: 'update',
  text: '',
  question_id: null,
  in_reply_to: null,
  status: 'delivered',
  created_at: '2026-12-11T00:00:00Z',
  ...o,
});

describe('joinParts', () => {
  test('shows a split message as one item, in order, at the newest slot', () => {
    const g = 'GROUPID0001';
    const out = joinParts([
      m({ seq: 9, text: 'plain' }),
      m({ seq: 8, text: `[hh-part ${g} 3/3]\nthree` }),
      m({ seq: 7, text: `[hh-part ${g} 2/3]\ntwo ` }),
      m({ seq: 6, type: 'handoff', text: `[hh-part ${g} 1/3]\none ` }),
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]!.text).toBe('plain');
    expect(out[1]).toMatchObject({ type: 'handoff', text: 'one two three', seq: 8, partsTotal: 3 });
    expect(out[1]!.partsMissing).toBeUndefined();
  });

  test('a long done carries its type on the last part', () => {
    const g = 'GROUPID0003';
    const out = joinParts([
      m({ seq: 2, type: 'done', text: `[hh-part ${g} 2/2]\nend` }),
      m({ seq: 1, type: 'update', text: `[hh-part ${g} 1/2]\nstart ` }),
    ]);
    expect(out[0]).toMatchObject({ type: 'done', text: 'start end' });
  });

  test('counts parts that have not arrived', () => {
    const out = joinParts([m({ type: 'question', text: '[hh-part GROUPID0002 1/2]\nhalf' })]);
    expect(out[0]).toMatchObject({ type: 'question', text: 'half', partsMissing: 1 });
  });

  test('groups are per sender', () => {
    const g = 'GROUPID0004';
    const out = joinParts([
      m({ from_peer: 'a', text: `[hh-part ${g} 1/1]\nfrom a` }),
      m({ from_peer: 'b', text: `[hh-part ${g} 1/1]\nfrom b` }),
    ]);
    expect(out.map((x) => x.text)).toEqual(['from a', 'from b']);
  });
});
