// Port of backend/tests/test_store.py and the store-level tests of test_review_r3.py.
// Each test runs inside a fresh Room Durable Object with a fake clock. The store
// is per room, so the Python tests that juggled several rooms in one store live
// in api.test.ts (isolation is asserted over HTTP there).
import { describe, expect, it } from 'vitest';
import { hashToken, newUlid } from '../src/ids.js';
import type { SendInput } from '../src/schema.js';
import { RoomStore, StoreError } from '../src/store.js';
import { FakeClock, withRoomObject } from './helpers.js';

type Ctx = { store: RoomStore; clock: FakeClock };

const input = (over: Partial<SendInput> = {}): SendInput => ({
  type: 'update', feature_id: 'f', text: 'x', in_reply_to: null, wait: null, supersedes: null, to: null,
  client_msg_id: newUlid(), ...over,
});

const create = (s: RoomStore, name = 'Dhruv', role = 'backend') => s.createPairing(newUlid(), name, role);

function pair(s: RoomStore) {
  const a = create(s);
  const j = s.joinPairing('Manish', 'frontend');
  return { pairing_id: a.pairing_id, d: a.peer_id, m: j.peer_id, d_token: a.peer_token, m_token: j.peer_token };
}

function trio(s: RoomStore) {
  const a = create(s);
  const j1 = s.joinPairing('Manish', 'frontend');
  const j2 = s.joinPairing('Priya', 'designer');
  return { pairing_id: a.pairing_id, d: a.peer_id, m: j1.peer_id, p: j2.peer_id };
}

const send = (s: RoomStore, peer: string, over: Partial<SendInput> = {}) => s.send(peer, input(over));
const ask = (s: RoomStore, peer: string, text: string, feature_id = 'f') => send(s, peer, { type: 'question', text, feature_id });
const reply = (s: RoomStore, peer: string, in_reply_to: string, text: string, feature_id = 'f', supersedes: string | null = null) =>
  send(s, peer, { type: 'reply', text, in_reply_to, feature_id, supersedes });
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof StoreError) return e.code;
    throw e;
  }
  return 'no error';
};
const status = (s: RoomStore) => s.pairingStatus();

const t = <T>(fn: (c: Ctx) => T | Promise<T>) => () => withRoomObject(fn as any);

describe('store: rooms and members', () => {
  it('a third peer can join with the same code', t(({ store }) => {
    const a = create(store);
    store.joinPairing('Manish', 'frontend');
    const third = store.joinPairing('Priya', 'designer');
    expect(third.peers).toHaveLength(2);
    expect(new Set(third.peers.map((p) => p.name))).toEqual(new Set(['Dhruv', 'Manish']));
    expect(store.peersOf()).toHaveLength(3);
    expect(a.pairing_id).toBe(third.pairing_id);
  }));

  it('a view token resolves to its peer and is stored hashed', t(({ store }) => {
    const a = create(store);
    expect(store.peerByViewToken(a.view_token)!.id).toBe(a.peer_id);
    expect(store.peerByViewToken('nope')).toBeUndefined();
    expect(store.peersOf()[0]!.view_token_hash).not.toBe(a.view_token);
    expect(store.peersOf()[0]!.view_token_hash).toBe(hashToken(a.view_token));
  }));

  it('a room is joinable long after creation (codes never expire)', t(({ store, clock }) => {
    const a = create(store);
    clock.advance(365 * 86400);
    expect(store.joinPairing('M', 'frontend').pairing_id).toBe(a.pairing_id);
  }));

  it('code still valid after an hour', t(({ store, clock }) => {
    const a = create(store);
    clock.advance(3600);
    expect(store.joinPairing('M', 'frontend').pairing_id).toBe(a.pairing_id);
  }));

  it('joining is refused once the pairing is closed', t(({ store }) => {
    const a = create(store);
    store.joinPairing('Manish', 'frontend');
    store.unpair(a.peer_id);
    expect(code(() => store.joinPairing('X', 'other'))).toBe('code_expired_or_used');
  }));

  it('remove peer keeps the room active with two left', t(({ store }) => {
    create(store);
    const b = store.joinPairing('Manish', 'frontend');
    store.joinPairing('Priya', 'designer');
    store.adminRemovePeer(b.peer_id);
    expect(status(store)).toBe('active');
  }));

  it('remove peer with one left closes like unpair', t(({ store }) => {
    create(store);
    const b = store.joinPairing('Manish', 'frontend');
    store.adminRemovePeer(b.peer_id);
    expect(status(store)).toBe('closed');
  }));

  it('unpair one of three keeps the room active', t(({ store }) => {
    const a = create(store);
    const b = store.joinPairing('Manish', 'frontend');
    store.joinPairing('Priya', 'designer');
    store.unpair(b.peer_id);
    expect(status(store)).toBe('active');
    expect(store.authenticate(b.peer_token)).toBeUndefined();
    expect(store.authenticate(a.peer_token)).toBeDefined();
  }));

  it('unpair one of two closes the pairing', t(({ store }) => {
    const a = create(store);
    const b = store.joinPairing('Manish', 'frontend');
    store.unpair(b.peer_id);
    expect(status(store)).toBe('closed');
    expect(store.authenticate(a.peer_token)).toBeUndefined();
  }));

  it('tokens are stored hashed only', t(({ store }) => {
    const a = create(store);
    expect(store.peersOf()[0]!.token_hash).not.toBe(a.peer_token);
    expect(store.authenticate(a.peer_token)!.id).toBe(a.peer_id);
  }));

  it('same initial gets two letters', t(({ store }) => {
    create(store);
    expect(store.joinPairing('Deepak', 'frontend').prefix).toBe('DE');
  }));

  it('unpair closes the pairing', t(({ store }) => {
    const a = create(store);
    store.unpair(a.peer_id);
    expect(store.authenticate(a.peer_token)).toBeUndefined();
  }));

  it('join makes a duplicate display name unique within the room', t(({ store }) => {
    const a = create(store, 'Dhruv2617', 'x');
    const b = store.joinPairing('Dhruv2617', 'x');
    store.joinPairing('dhruv2617', 'x');
    expect(store.peersOf().map((p) => p.name)).toEqual(['Dhruv2617', 'Dhruv2617 2', 'dhruv2617 3']);
    expect(b.peers[0]!.name).toBe('Dhruv2617');
    expect(a.pairing_id).toBe(b.pairing_id);
  }));

  it('same prefix member after leaving gets fresh question ids', t(({ store }) => {
    create(store, 'Alice', 'x');
    store.joinPairing('Bob', 'y');
    const c = store.joinPairing('Carl', 'z');
    const q1 = send(store, c.peer_id, { type: 'question', text: 'one' });
    store.unpair(c.peer_id);
    const c2 = store.joinPairing('Carol', 'z');
    expect(c2.prefix).toBe('C');
    const q2 = send(store, c2.peer_id, { type: 'question', text: 'two' });
    expect(q2.question_id).not.toBe(q1.question_id);
  }));

  it('join returns the current last_seq', t(({ store }) => {
    const x = trio(store);
    send(store, x.d, { text: 'old 1' });
    send(store, x.m, { text: 'old 2' });
    expect(store.joinPairing('Dina', 'x').last_seq).toBe(2);
  }));

  it('create and join leave last_seen null', t(({ store }) => {
    create(store, 'Alice', 'be');
    store.joinPairing('Bob', 'fe');
    expect(store.peersOf().map((p) => p.last_seen)).toEqual([null, null]);
  }));

  it('admin delete wipes everything; a second delete finds nothing', t(({ store }) => {
    pair(store);
    expect(store.adminDeletePairing()).toBe(true);
    expect(store.pairingStatus()).toBeNull();
    expect(store.peersOf()).toEqual([]);
    expect(store.adminDeletePairing()).toBe(false);
  }));
});

describe('store: questions and replies', () => {
  it('questions are numbered per asker', t(({ store }) => {
    const { d, m } = pair(store);
    expect(ask(store, d, 'a').question_id).toBe('D-Q1');
    expect(ask(store, m, 'b').question_id).toBe('M-Q1');
    expect(ask(store, d, 'c').question_id).toBe('D-Q2');
  }));

  it('four and four shuffled replies all match', t(({ store }) => {
    const { d, m } = pair(store);
    const dqs = [0, 1, 2, 3].map((i) => ask(store, d, `dq${i}`));
    const mqs = [0, 1, 2, 3].map((i) => ask(store, m, `mq${i}`));
    const pairs = [...dqs.map((q) => [m, q] as const), ...mqs.map((q) => [d, q] as const)];
    pairs.sort(() => Math.random() - 0.5);
    for (const [who, q] of pairs) reply(store, who, q.question_id!, `answer to ${q.question_id}`);
    expect(store.questions().every((r) => r.status === 'answered')).toBe(true);
  }));

  it('replying to your own question is rejected', t(({ store }) => {
    const { d } = pair(store);
    const q = ask(store, d, 'a');
    expect(code(() => reply(store, d, q.question_id!, 'x'))).toBe('unknown_question');
  }));

  it('a second reply needs supersedes', t(({ store }) => {
    const { d, m } = pair(store);
    const q = ask(store, m, 'a');
    const first = reply(store, d, q.question_id!, 'first');
    expect(code(() => reply(store, d, q.question_id!, 'second'))).toBe('already_answered');
    const second = reply(store, d, q.question_id!, 'second', 'f', first.msg_id);
    expect(store.questions().find((r) => r.question_id === q.question_id)!.answer_msg_id).toBe(second.msg_id);
  }));

  it('replying to the msg_id of a non-done message is unknown_question', t(({ store }) => {
    const { d, m } = pair(store);
    const u = send(store, d, { text: 'some update' });
    expect(code(() => reply(store, m, u.msg_id, 'x'))).toBe('unknown_question');
  }));

  it('replying to a done message is reply_to_done', t(({ store }) => {
    const { d, m } = pair(store);
    const done = send(store, d, { type: 'done' });
    expect(code(() => reply(store, m, done.msg_id, 'x'))).toBe('reply_to_done');
  }));

  it('retry with the same client_msg_id is idempotent', t(({ store }) => {
    const { d } = pair(store);
    const inp = input({ client_msg_id: newUlid() });
    const a = store.send(d, inp);
    const b = store.send(d, inp);
    expect(b.msg_id).toBe(a.msg_id);
    expect(b.seq).toBe(a.seq);
  }));

  it('a feature closes after both are done', t(({ store }) => {
    const { d, m } = pair(store);
    send(store, d, { type: 'done' });
    send(store, m, { text: 'almost' });
    send(store, m, { type: 'done' });
    expect(code(() => send(store, d, { text: 'too late' }))).toBe('feature_closed');
  }));

  it('a broadcast question can be answered by each member of a trio', t(({ store }) => {
    const x = trio(store);
    const q = ask(store, x.d, 'what do you each think?');
    reply(store, x.m, q.question_id!, "Manish's view");
    reply(store, x.p, q.question_id!, "Priya's view"); // used to fail: already_answered
    expect(code(() => reply(store, x.m, q.question_id!, 'Manish again, without supersedes'))).toBe('already_answered');
  }));

  it('a direct question is only answerable by the addressee', t(({ store }) => {
    const x = trio(store);
    const q = send(store, x.d, { type: 'question', to: x.m, text: 'for m' });
    expect(code(() => send(store, x.p, { type: 'reply', in_reply_to: q.question_id, text: 'intruder' }))).toBe('unknown_question');
    const ok = send(store, x.m, { type: 'reply', in_reply_to: q.question_id, text: 'mine' });
    expect(ok.to_peer).toBe(x.d);
  }));

  it('a reply to a member who left is refused with asker_left', t(({ store }) => {
    const x = trio(store);
    const q = ask(store, x.m, 'question from Manish');
    store.unpair(x.m);
    expect(code(() => reply(store, x.d, q.question_id!, 'too late'))).toBe('asker_left');
  }));

  it('a reply uses the question feature even if mine is closed', t(({ store }) => {
    const { d, m } = pair(store);
    const q = ask(store, d, 'about feature f', 'f');
    send(store, d, { type: 'done', feature_id: 'g' });
    send(store, m, { type: 'done', feature_id: 'g' }); // feature g is closed for both
    const r = reply(store, m, q.question_id!, 'answer', 'g');
    expect(r.feature_id).toBe('f');
  }));
});

describe('store: delivery and status', () => {
  it('a broadcast reaches everyone but the sender', t(({ store }) => {
    const x = trio(store);
    const msg = send(store, x.d);
    expect(msg.to_peer).toBe('*');
    expect(store.listFor(x.m, 0).map((m) => m.msg_id)).toEqual([msg.msg_id]);
    expect(store.listFor(x.p, 0).map((m) => m.msg_id)).toEqual([msg.msg_id]);
    expect(store.listFor(x.d, 0)).toEqual([]);
  }));

  it('a direct message is hidden from a third peer', t(({ store }) => {
    const x = trio(store);
    const msg = send(store, x.d, { to: x.m });
    expect(msg.to_peer).toBe(x.m);
    expect(store.listFor(x.m, 0)).toHaveLength(1);
    expect(store.listFor(x.p, 0)).toEqual([]);
  }));

  it('an unknown recipient is rejected', t(({ store }) => {
    const x = trio(store);
    expect(code(() => send(store, x.d, { to: 'nobody' }))).toBe('unknown_recipient');
    expect(code(() => send(store, x.d, { to: x.d }))).toBe('unknown_recipient');
  }));

  it('seq is monotonic per room', t(({ store }) => {
    const x = trio(store);
    const a = send(store, x.d);
    const b = send(store, x.m);
    const c = send(store, x.d);
    expect([a.seq, b.seq, c.seq]).toEqual([1, 2, 3]);
  }));

  it("a cursor does not skip other senders' messages", t(({ store }) => {
    const x = trio(store);
    send(store, x.d, { text: 'from d' });
    send(store, x.m, { text: 'from m' });
    const seen = store.listFor(x.p, 0);
    expect(seen.map((m) => m.text)).toEqual(['from d', 'from m']);
    expect(store.listFor(x.p, seen[seen.length - 1]!.seq)).toEqual([]);
  }));

  it('a reply goes to the asker even in a trio', t(({ store }) => {
    const x = trio(store);
    const q = send(store, x.d, { type: 'question', text: 'q?' });
    const r = send(store, x.p, { type: 'reply', in_reply_to: q.question_id, text: 'a' });
    expect(r.to_peer).toBe(x.d);
    expect(store.listFor(x.m, q.seq)).toEqual([]);
  }));

  it('a feature closes only when all are done', t(({ store }) => {
    const x = trio(store);
    send(store, x.d, { type: 'done' });
    send(store, x.m, { type: 'done' });
    send(store, x.p, { text: 'still open' });
    send(store, x.p, { type: 'done' });
    expect(code(() => send(store, x.d, { text: 'too late' }))).toBe('feature_closed');
  }));

  it('two-peer done still closes', t(({ store }) => {
    const { d, m } = pair(store);
    send(store, d, { type: 'done' });
    send(store, m, { type: 'done' });
    expect(code(() => send(store, d, { text: 'late' }))).toBe('feature_closed');
  }));

  it('a late joiner does not reopen a closed feature', t(({ store }) => {
    const x = trio(store);
    for (const who of [x.d, x.m, x.p]) send(store, who, { type: 'done' });
    store.joinPairing('Dina', 'x');
    expect(code(() => send(store, x.m, { text: 'still closed' }))).toBe('feature_closed');
  }));

  it('broadcast accept is idempotent across recipients (shared status stays)', t(({ store }) => {
    const x = trio(store);
    const h = send(store, x.d, { type: 'handoff' });
    expect(store.setStatus(x.m, h.msg_id, 'accepted')!.status).toBe('delivered');
    expect(store.setStatus(x.p, h.msg_id, 'accepted')!.status).toBe('delivered');
  }));

  it('a broadcast reject notifies the original sender only', t(({ store }) => {
    const x = trio(store);
    const h = send(store, x.d, { type: 'handoff' });
    const r = store.setStatus(x.m, h.msg_id, 'rejected', 'busy')!;
    expect(r.type).toBe('rejected');
    expect(r.to_peer).toBe(x.d);
    expect(store.listFor(x.p, h.seq)).toEqual([]);
  }));

  it('rejecting one of several pending leaves the others', t(({ store }) => {
    const { d, m } = pair(store);
    const a = send(store, d, { type: 'handoff' });
    const b = send(store, d);
    const c = send(store, d);
    const r = store.setStatus(m, b.msg_id, 'rejected', 'busy')!;
    expect(r.type).toBe('rejected');
    expect(r.ref_msg_id).toBe(b.msg_id);
    const st = (id: string) => store.listFor(m, 0).find((x) => x.msg_id === id)!.status;
    expect(st(a.msg_id)).toBe('delivered');
    expect(st(b.msg_id)).toBe('rejected');
    expect(st(c.msg_id)).toBe('delivered');
  }));

  it('a broadcast reject then another member accept succeeds', t(({ store }) => {
    const x = trio(store);
    const h = send(store, x.d, { type: 'handoff' });
    store.setStatus(x.m, h.msg_id, 'rejected', 'busy');
    const got = store.setStatus(x.p, h.msg_id, 'accepted');
    expect(got).not.toBeNull();
    expect(got!.msg_id).toBe(h.msg_id);
  }));

  it('a broadcast accept then another member reject succeeds', t(({ store }) => {
    const x = trio(store);
    const h = send(store, x.d, { type: 'handoff' });
    store.setStatus(x.m, h.msg_id, 'accepted');
    const r = store.setStatus(x.p, h.msg_id, 'rejected', 'no')!;
    expect(r.type).toBe('rejected');
    expect(r.to_peer).toBe(x.d);
  }));

  it('a broadcast question rejected by one stays open for the others', t(({ store }) => {
    const x = trio(store);
    const q = send(store, x.d, { type: 'question', text: 'q?' });
    store.setStatus(x.m, q.msg_id, 'rejected', 'busy');
    expect(store.questions().find((r) => r.question_id === q.question_id)!.status).toBe('open');
  }));

  it('a direct accept then reject is already_set', t(({ store }) => {
    const { d, m } = pair(store);
    const h = send(store, d, { type: 'handoff' });
    store.setStatus(m, h.msg_id, 'accepted');
    expect(code(() => store.setStatus(m, h.msg_id, 'rejected', 'late'))).toBe('already_set');
  }));

  it('rejecting a question names its question_id', t(({ store }) => {
    const { d, m } = pair(store);
    const q = ask(store, d, 'can you check this?');
    store.setStatus(m, q.msg_id, 'rejected', 'busy');
    const rejected = store.listFor(d, 0).filter((x) => x.type === 'rejected');
    expect(rejected[0]!.in_reply_to).toBe(q.question_id);
    expect(rejected[0]!.ref_msg_id).toBe(q.msg_id);
  }));

  it('an idempotent retry returns the stored message after the recipient left', t(({ store }) => {
    const x = trio(store);
    const inp = input({ to: x.p, text: 'for Priya' });
    const first = store.send(x.d, inp);
    store.unpair(x.p);
    expect(store.send(x.d, inp).msg_id).toBe(first.msg_id); // used to fail: unknown_recipient
  }));

  it('list include_own adds my sends only on request', t(({ store }) => {
    const { d, m } = pair(store);
    send(store, d, { text: 'mine' });
    send(store, m, { text: 'theirs' });
    expect(store.listFor(d, 0).map((x) => x.text)).toEqual(['theirs']);
    expect(store.listFor(d, 0, 100, true).map((x) => x.text)).toEqual(['mine', 'theirs']);
  }));
});

describe('store: leaving members and retention', () => {
  it('a direct question to a leaver is withdrawn and the asker told', t(({ store }) => {
    const a = create(store, 'Alice', 'be');
    const b = store.joinPairing('Bob', 'fe');
    const c = store.joinPairing('Carl', 'qa');
    const q = send(store, a.peer_id, { type: 'question', text: 'q?', to: c.peer_id });
    const released = store.unpair(c.peer_id);
    expect(store.questions()[0]!.status).toBe('withdrawn');
    expect(released).toHaveLength(1);
    const rej = released[0]!;
    expect(rej.type).toBe('rejected');
    expect(rej.to_peer).toBe(a.peer_id);
    expect(rej.in_reply_to).toBe(q.question_id);
    expect(rej.ref_msg_id).toBe(q.msg_id);
    expect(rej.text).toContain('Carl left the room');
    expect(store.listFor(a.peer_id, q.seq).map((m) => m.msg_id)).toEqual([rej.msg_id]);
    // Nobody else can answer it either: it is not open any more.
    expect(code(() => send(store, b.peer_id, { type: 'reply', in_reply_to: q.question_id, text: 'ans' }))).toBe('unknown_question');
  }));

  it('a room question is not released when one member leaves', t(({ store }) => {
    const a = create(store, 'Alice', 'be');
    store.joinPairing('Bob', 'fe');
    const c = store.joinPairing('Carl', 'qa');
    send(store, a.peer_id, { type: 'question', text: 'anyone?' });
    expect(store.unpair(c.peer_id)).toEqual([]);
    expect(store.questions()[0]!.status).toBe('open');
  }));

  it('purge removes old closed rooms only', async () => {
    // closed 35 days ago -> goes
    await withRoomObject(({ store, clock }) => {
      const a = create(store, 'Dhruv', 'backend');
      store.joinPairing('Manish', 'frontend');
      store.unpair(a.peer_id);
      clock.advance(10 * 86400);
      expect(store.purgeIfStale(30)).toBeNull();
      clock.advance(25 * 86400);
      const members = store.purgeIfStale(30);
      expect(members).toHaveLength(1);
      expect(store.pairingStatus()).toBeNull();
      expect(store.peersOf()).toEqual([]);
    });
    // a room nobody joined goes too, a fresh one stays
    await withRoomObject(({ store, clock }) => {
      const live = create(store, 'Priya', 'x');
      clock.advance(35 * 86400);
      expect(store.purgeIfStale(30)).toEqual([live.peer_id]);
    });
    await withRoomObject(({ store, clock }) => {
      create(store, 'Quinn', 'y');
      clock.advance(10 * 86400);
      expect(store.purgeIfStale(30)).toBeNull();
      expect(store.pairingStatus()).toBe('pending');
    });
    // an active room is never purged
    await withRoomObject(({ store, clock }) => {
      pair(store);
      clock.advance(400 * 86400);
      expect(store.purgeIfStale(30)).toBeNull();
    });
  });

  it('purge uses the last message time', t(({ store, clock }) => {
    const a = create(store, 'Dhruv', 'backend');
    store.joinPairing('Manish', 'frontend');
    clock.advance(40 * 86400);
    send(store, a.peer_id);
    store.unpair(a.peer_id);
    expect(store.purgeIfStale(30)).toBeNull();
    clock.advance(31 * 86400);
    expect(store.purgeIfStale(30)).not.toBeNull();
  }));

  it('purge reports the remaining members', t(({ store, clock }) => {
    const a = create(store, 'Alice', 'be');
    const b = store.joinPairing('Bob', 'fe');
    store.unpair(a.peer_id);
    clock.advance(31 * 86400);
    expect(store.purgeIfStale(30)).toEqual([b.peer_id]);
  }));

  it('created_at is Python-style ISO 8601 UTC', t(({ store, clock }) => {
    const { d } = pair(store);
    const m1 = send(store, d);
    expect(m1.created_at).toBe('1970-01-12T13:46:40+00:00');
    clock.advance(0.25);
    expect(send(store, d).created_at).toBe('1970-01-12T13:46:40.250000+00:00');
  }));

  it('indexes exist and schema creation is idempotent', t(({ store }) => {
    create(store);
    store.ensureSchema();
    const names = [...(store as any).sql.exec("SELECT name FROM sqlite_master WHERE type = 'index'")].map((r: any) => r.name);
    expect(names).toEqual(expect.arrayContaining(['idx_peers_token_hash', 'idx_peers_view_token_hash', 'idx_messages_pairing_seq']));
  }));
});
