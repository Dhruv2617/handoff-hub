import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { seatLayout, bubblePath, describeMessage, joinParts } = require('./room-logic.js');

test('seatLayout(1..8) returns count distinct in-bounds points', () => {
  for (let n = 1; n <= 8; n++) {
    const seats = seatLayout(n);
    assert.equal(seats.length, n);
    const keys = new Set(seats.map((s) => `${s.x},${s.y}`));
    assert.equal(keys.size, n, `distinct for ${n}`);
    for (const s of seats) {
      assert.ok(s.x >= 0 && s.x <= 1000, `x in bounds for ${n}: ${s.x}`);
      assert.ok(s.y >= 0 && s.y <= 560, `y in bounds for ${n}: ${s.y}`);
    }
  }
});

test('seatLayout(5) uses two rows', () => {
  const rows = new Set(seatLayout(5).map((s) => s.y));
  assert.equal(rows.size, 2);
  assert.equal(new Set(seatLayout(4).map((s) => s.y)).size, 1);
});

test('seatLayout centres each row', () => {
  const seats = seatLayout(3);
  const mid = (Math.min(...seats.map((s) => s.x)) + Math.max(...seats.map((s) => s.x))) / 2;
  assert.equal(mid, 500);
});

test('bubblePath direct returns [from,to]', () => {
  const seats = seatLayout(3);
  assert.deepEqual(bubblePath(seats[0], seats[2], seats), [seats[0], seats[2]]);
});

test('bubblePath broadcast returns every other seat', () => {
  const seats = seatLayout(4);
  const path = bubblePath(seats[1], null, seats);
  assert.deepEqual(path[0], seats[1]);
  assert.equal(path.length, 4);
  assert.deepEqual(path.slice(1), [seats[0], seats[2], seats[3]]);
});

test('describeMessage direct and broadcast labels', () => {
  assert.equal(describeMessage({ type: 'update', from_name: 'Dhruv', to_name: 'Manish' }), 'update → Manish');
  assert.equal(describeMessage({ type: 'update', from_name: 'Dhruv', to_name: null }), 'update → all');
  const long = describeMessage({ type: 'handoff', from_name: 'x', to_name: 'A very long teammate name indeed' });
  assert.ok(long.length <= 24, long);
});


test('joinParts shows a split message as one item, in order, newest first', () => {
  const g = 'GROUPID0001';
  const msgs = [
    { seq: 9, from_peer: 'a', type: 'update', text: 'plain' },
    { seq: 8, from_peer: 'a', type: 'update', text: `[hh-part ${g} 3/3]\nthree` },
    { seq: 7, from_peer: 'a', type: 'update', text: `[hh-part ${g} 2/3]\ntwo ` },
    { seq: 6, from_peer: 'a', type: 'handoff', text: `[hh-part ${g} 1/3]\none ` },
  ];
  const out = joinParts(msgs);
  assert.equal(out.length, 2);
  assert.equal(out[0].text, 'plain');
  assert.equal(out[1].type, 'handoff');
  assert.equal(out[1].text, 'one two three');
  assert.equal(out[1].seq, 8);
});

test('joinParts marks parts still missing', () => {
  const out = joinParts([{ seq: 1, from_peer: 'a', type: 'question', text: '[hh-part GROUPID0002 1/2]\nhalf' }]);
  assert.match(out[0].text, /1 of 2 parts not arrived yet/);
});
