import random

import pytest

from hh_relay.ids import new_ulid
from hh_relay.schema import SendInput
from hh_relay.store import StoreError


def test_third_peer_can_join_with_same_code(store):
    a = store.create_pairing("Dhruv", "backend")
    store.join_pairing(a["code"], "Manish", "frontend")
    third = store.join_pairing(a["code"], "Priya", "designer")
    assert len(third["peers"]) == 2
    assert {p["name"] for p in third["peers"]} == {"Dhruv", "Manish"}
    assert len(store.peers_of(a["pairing_id"])) == 3


def test_view_token_resolves_to_peer(store, db):
    a = store.create_pairing("Dhruv", "backend")
    assert store.peer_by_view_token(a["view_token"])["id"] == a["peer_id"]
    assert store.peer_by_view_token("nope") is None
    stored = db.execute("select view_token_hash from peers").fetchone()["view_token_hash"]
    assert stored != a["view_token"]


def test_code_never_expires(store, clock):
    a = store.create_pairing("Dhruv", "backend")
    clock.advance(365 * 86400)
    assert store.join_pairing(a["code"], "M", "frontend")["pairing_id"] == a["pairing_id"]


def test_code_still_valid_after_an_hour(store, clock):
    a = store.create_pairing("Dhruv", "backend")
    clock.advance(3600)
    assert store.join_pairing(a["code"], "M", "frontend")["pairing_id"] == a["pairing_id"]


def test_code_rejected_once_pairing_closed(store):
    a = store.create_pairing("Dhruv", "backend")
    store.join_pairing(a["code"], "Manish", "frontend")
    store.unpair(a["peer_id"])
    with pytest.raises(StoreError, match="code_expired_or_used"):
        store.join_pairing(a["code"], "X", "other")


def test_remove_peer_keeps_room_active_with_two_left(store, db):
    a = store.create_pairing("Dhruv", "backend")
    b = store.join_pairing(a["code"], "Manish", "frontend")
    store.join_pairing(a["code"], "Priya", "designer")
    store.admin_remove_peer(b["peer_id"])
    assert db.execute("select status from pairings").fetchone()["status"] == "active"


def test_remove_peer_with_one_left_closes_like_unpair(store, db):
    a = store.create_pairing("Dhruv", "backend")
    b = store.join_pairing(a["code"], "Manish", "frontend")
    store.admin_remove_peer(b["peer_id"])
    assert db.execute("select status from pairings").fetchone()["status"] == "closed"


def test_unpair_one_of_three_keeps_room_active(store, db):
    a = store.create_pairing("Dhruv", "backend")
    b = store.join_pairing(a["code"], "Manish", "frontend")
    store.join_pairing(a["code"], "Priya", "designer")
    store.unpair(b["peer_id"])
    assert db.execute("select status from pairings").fetchone()["status"] == "active"
    assert store.authenticate(b["peer_token"]) is None
    assert store.authenticate(a["peer_token"]) is not None


def test_unpair_one_of_two_closes_pairing(store, db):
    a = store.create_pairing("Dhruv", "backend")
    b = store.join_pairing(a["code"], "Manish", "frontend")
    store.unpair(b["peer_id"])
    assert db.execute("select status from pairings").fetchone()["status"] == "closed"
    assert store.authenticate(a["peer_token"]) is None

def test_token_stored_hashed_only(store, db):
    a = store.create_pairing("Dhruv", "backend")
    row = db.execute("select token_hash from peers").fetchone()
    assert row["token_hash"] != a["peer_token"]
    assert store.authenticate(a["peer_token"])["id"] == a["peer_id"]

def test_same_initial_gets_two_letters(store):
    a = store.create_pairing("Dhruv", "backend")
    j = store.join_pairing(a["code"], "Deepak", "frontend")
    assert j["prefix"] == "DE"

def test_unpair_closes_pairing(store):
    a = store.create_pairing("Dhruv", "backend")
    store.unpair(a["peer_id"])
    assert store.authenticate(a["peer_token"]) is None


def test_questions_numbered_per_asker(paired, ask):
    d, m = paired
    assert ask(d, "a").question_id == "D-Q1"
    assert ask(m, "b").question_id == "M-Q1"
    assert ask(d, "c").question_id == "D-Q2"


def test_four_and_four_shuffled_replies_all_match(paired, pairing_id, store, ask, reply):
    d, m = paired
    d_qs = [ask(d, f"dq{i}") for i in range(4)]
    m_qs = [ask(m, f"mq{i}") for i in range(4)]
    pairs = [(m, q) for q in d_qs] + [(d, q) for q in m_qs]
    random.shuffle(pairs)
    for replier, q in pairs:
        reply(replier, q.question_id, f"answer to {q.question_id}")
    assert all(r["status"] == "answered" for r in store.questions(pairing_id))


def test_reply_to_own_question_rejected(paired, ask, reply):
    d, _ = paired
    q = ask(d, "a")
    with pytest.raises(StoreError, match="unknown_question"):
        reply(d, q.question_id, "x")


def test_second_reply_needs_supersedes(paired, pairing_id, store, ask, reply):
    d, m = paired
    q = ask(m, "a")
    first = reply(d, q.question_id, "first")
    with pytest.raises(StoreError, match="already_answered"):
        reply(d, q.question_id, "second")
    second = reply(d, q.question_id, "second", supersedes=first.msg_id)
    row = next(r for r in store.questions(pairing_id) if r["question_id"] == q.question_id)
    assert row["answer_msg_id"] == second.msg_id


def test_reply_to_msg_id_of_non_done_message_is_unknown_question(paired, reply, update):
    d, m = paired
    u = update(d, "some update")
    with pytest.raises(StoreError, match="unknown_question"):
        reply(m, u.msg_id, "x")


def test_retry_with_same_client_msg_id_is_idempotent(paired, store):
    d, _ = paired
    inp = SendInput(type="update", feature_id="f", text="x", client_msg_id=new_ulid())
    a = store.send(d, inp)
    b = store.send(d, inp)
    assert b.msg_id == a.msg_id and b.seq == a.seq


def test_feature_closes_after_both_done(paired, mark_done, update):
    d, m = paired
    mark_done(d); update(m, "almost"); mark_done(m)
    with pytest.raises(StoreError, match="feature_closed"):
        update(d, "too late")


def test_migrate_adds_view_token_column(tmp_path):
    import sqlite3

    from hh_relay.db import open_db

    path = str(tmp_path / "old.db")
    conn = sqlite3.connect(path)
    conn.executescript(
        "CREATE TABLE pairings (id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at REAL NOT NULL);"
        "CREATE TABLE peers (id TEXT PRIMARY KEY, pairing_id TEXT NOT NULL, name TEXT NOT NULL,"
        " role TEXT NOT NULL, prefix TEXT NOT NULL, token_hash TEXT NOT NULL,"
        " mode TEXT NOT NULL DEFAULT 'manual', last_seen REAL, delivery TEXT NOT NULL DEFAULT 'unknown');"
    )
    conn.commit()
    conn.close()
    migrated = open_db(path)
    columns = {r["name"] for r in migrated.execute("PRAGMA table_info(peers)")}
    assert "view_token_hash" in columns


def _send(store, peer, type="update", to=None, feature_id="f", text="x", **kw):
    return store.send(
        peer,
        SendInput(type=type, feature_id=feature_id, text=text, to=to, client_msg_id=new_ulid(), **kw),
    )


def test_broadcast_reaches_everyone_but_sender(trio, store):
    msg = _send(store, trio["d"])
    assert msg.to_peer == "*"
    assert [m.msg_id for m in store.list_for(trio["m"], 0)] == [msg.msg_id]
    assert [m.msg_id for m in store.list_for(trio["p"], 0)] == [msg.msg_id]
    assert store.list_for(trio["d"], 0) == []


def test_direct_message_hidden_from_third_peer(trio, store):
    msg = _send(store, trio["d"], to=trio["m"])
    assert msg.to_peer == trio["m"]
    assert len(store.list_for(trio["m"], 0)) == 1
    assert store.list_for(trio["p"], 0) == []


def test_unknown_recipient_rejected(trio, store):
    with pytest.raises(StoreError, match="unknown_recipient"):
        _send(store, trio["d"], to="nobody")
    with pytest.raises(StoreError, match="unknown_recipient"):
        _send(store, trio["d"], to=trio["d"])


def test_seq_is_per_pairing_monotonic(trio, store):
    a = _send(store, trio["d"])
    b = _send(store, trio["m"])
    c = _send(store, trio["d"])
    assert (a.seq, b.seq, c.seq) == (1, 2, 3)


def test_cursor_does_not_skip_messages_from_other_senders(trio, store):
    _send(store, trio["d"], text="from d")
    _send(store, trio["m"], text="from m")
    seen = store.list_for(trio["p"], 0)
    assert [m.text for m in seen] == ["from d", "from m"]
    assert store.list_for(trio["p"], seen[-1].seq) == []


def test_reply_goes_to_asker_even_in_trio(trio, store):
    q = _send(store, trio["d"], type="question", text="q?")
    r = _send(store, trio["p"], type="reply", in_reply_to=q.question_id, text="a")
    assert r.to_peer == trio["d"]
    assert store.list_for(trio["m"], q.seq) == []


def test_feature_closes_only_when_all_done(trio, store):
    _send(store, trio["d"], type="done")
    _send(store, trio["m"], type="done")
    _send(store, trio["p"], text="still open")
    _send(store, trio["p"], type="done")
    with pytest.raises(StoreError, match="feature_closed"):
        _send(store, trio["d"], text="too late")


def test_two_peer_done_still_closes(paired, store):
    d, m = paired
    _send(store, d, type="done")
    _send(store, m, type="done")
    with pytest.raises(StoreError, match="feature_closed"):
        _send(store, d, text="late")


def test_broadcast_accept_idempotent_across_recipients(trio, store):
    h = _send(store, trio["d"], type="handoff")
    # One member's accept is not the whole room's: the shared status stays.
    assert store.set_status(trio["m"], h.msg_id, "accepted").status == "delivered"
    assert store.set_status(trio["p"], h.msg_id, "accepted").status == "delivered"


def test_broadcast_reject_notifies_original_sender(trio, store):
    h = _send(store, trio["d"], type="handoff")
    r = store.set_status(trio["m"], h.msg_id, "rejected", "busy")
    assert r.type == "rejected" and r.to_peer == trio["d"]
    assert store.list_for(trio["p"], h.seq) == []


def test_reject_one_of_several_pending(paired, store, handoff, update, status_of):
    d, m = paired
    a, b, c = handoff(d), update(d), update(d)
    r = store.set_status(m, b.msg_id, "rejected", "busy")
    assert r.type == "rejected" and r.ref_msg_id == b.msg_id
    assert status_of(a) == "delivered" and status_of(c) == "delivered"


def test_broadcast_does_not_leak_into_another_room(trio, store):
    other = store.create_pairing("Zed", "x")
    store.join_pairing(other["code"], "Yan", "y")
    _send(store, trio["d"], text="room one only")
    outsider = other["peer_id"]
    assert store.list_for(outsider, 0) == []


def test_broadcast_status_cannot_be_set_from_another_room(trio, store):
    other = store.create_pairing("Zed", "x")
    store.join_pairing(other["code"], "Yan", "y")
    h = _send(store, trio["d"], type="handoff")
    assert store.set_status(other["peer_id"], h.msg_id, "accepted") is None


def test_same_prefix_member_after_leaving_gets_fresh_question_ids(store):
    a = store.create_pairing("Alice", "x")
    store.join_pairing(a["code"], "Bob", "y")
    c = store.join_pairing(a["code"], "Carl", "z")
    q1 = _send(store, c["peer_id"], type="question", text="one")
    store.unpair(c["peer_id"])
    c2 = store.join_pairing(a["code"], "Carol", "z")
    assert c2["prefix"] == "C"
    q2 = _send(store, c2["peer_id"], type="question", text="two")
    assert q2.question_id != q1.question_id


def test_late_joiner_does_not_reopen_closed_feature(trio, store):
    for who in ("d", "m", "p"):
        _send(store, trio[who], type="done")
    code = store.db.execute("SELECT code FROM pair_codes").fetchone()["code"]
    store.join_pairing(code, "Dina", "x")
    with pytest.raises(StoreError, match="feature_closed"):
        _send(store, trio["m"], text="still closed")


def test_broadcast_reject_then_other_member_accept_succeeds(trio, store):
    h = _send(store, trio["d"], type="handoff")
    store.set_status(trio["m"], h.msg_id, "rejected", "busy")
    got = store.set_status(trio["p"], h.msg_id, "accepted")
    assert got is not None and got.msg_id == h.msg_id


def test_broadcast_accept_then_other_member_reject_succeeds(trio, store):
    h = _send(store, trio["d"], type="handoff")
    store.set_status(trio["m"], h.msg_id, "accepted")
    r = store.set_status(trio["p"], h.msg_id, "rejected", "no")
    assert r.type == "rejected" and r.to_peer == trio["d"]


def test_broadcast_question_rejected_by_one_stays_open_for_others(trio, store):
    q = _send(store, trio["d"], type="question", text="q?")
    store.set_status(trio["m"], q.msg_id, "rejected", "busy")
    row = [r for r in store.questions(trio["pairing_id"]) if r["question_id"] == q.question_id][0]
    assert row["status"] == "open"


def test_join_returns_current_last_seq(trio, store):
    _send(store, trio["d"], text="old 1")
    _send(store, trio["m"], text="old 2")
    code = store.db.execute("SELECT code FROM pair_codes").fetchone()["code"]
    joined = store.join_pairing(code, "Dina", "x")
    assert joined["last_seq"] == 2


def test_direct_question_only_answerable_by_addressee(trio, store):
    q = _send(store, trio["d"], type="question", to=trio["m"], text="for m")
    with pytest.raises(StoreError, match="unknown_question"):
        _send(store, trio["p"], type="reply", in_reply_to=q.question_id, text="intruder")
    ok = _send(store, trio["m"], type="reply", in_reply_to=q.question_id, text="mine")
    assert ok.to_peer == trio["d"]


def test_join_makes_a_duplicate_display_name_unique_within_the_room(store):
    a = store.create_pairing("Dhruv2617", "x")
    b = store.join_pairing(a["code"], "Dhruv2617", "x")
    c = store.join_pairing(a["code"], "dhruv2617", "x")
    names = [p["name"] for p in store.peers_of(a["pairing_id"])]
    assert names == ["Dhruv2617", "Dhruv2617 2", "dhruv2617 3"]
    assert b["peers"][0]["name"] == "Dhruv2617"


def test_purge_closed_removes_old_closed_rooms_only(store, clock):
    old = store.create_pairing("Dhruv", "backend")
    j = store.join_pairing(old["code"], "Manish", "frontend")
    store.unpair(old["peer_id"])
    live = store.create_pairing("Priya", "x")
    clock.advance(10 * 86400)
    assert store.purge_closed(30) == []
    clock.advance(25 * 86400)
    fresh = store.create_pairing("Quinn", "y")
    # The closed room and the room nobody joined in 35 days both go, each
    # with its remaining members so the app can wake their streams.
    assert sorted(store.purge_closed(30)) == sorted(
        [(old["pairing_id"], [j["peer_id"]]), (live["pairing_id"], [live["peer_id"]])]
    )
    assert store.pairing_status(old["pairing_id"]) is None
    assert store.peers_of(old["pairing_id"]) == []
    assert store.db.execute(
        "SELECT COUNT(*) AS n FROM pair_codes WHERE pairing_id = ?", (old["pairing_id"],)
    ).fetchone()["n"] == 0
    assert store.pairing_status(live["pairing_id"]) is None
    assert store.pairing_status(fresh["pairing_id"]) == "pending"
    assert j["peer_id"]


def test_purge_closed_uses_last_message_time(store, clock, update):
    a = store.create_pairing("Dhruv", "backend")
    store.join_pairing(a["code"], "Manish", "frontend")
    clock.advance(40 * 86400)
    update(a["peer_id"])
    store.unpair(a["peer_id"])
    assert store.purge_closed(30) == []
    clock.advance(31 * 86400)
    assert [room for room, _ in store.purge_closed(30)] == [a["pairing_id"]]


def test_indexes_created_for_new_and_legacy_dbs(tmp_path):
    from hh_relay.db import open_db

    path = str(tmp_path / "r.db")
    conn = open_db(path)
    names = {r["name"] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'index'")}
    assert {"idx_peers_token_hash", "idx_peers_view_token_hash", "idx_messages_pairing_seq"} <= names
    assert conn.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
    assert conn.execute("PRAGMA busy_timeout").fetchone()[0] == 5000
    conn.execute("DROP INDEX idx_peers_token_hash")
    conn.commit()
    conn.close()
    again = open_db(path)
    assert again.execute(
        "SELECT 1 FROM sqlite_master WHERE name = 'idx_peers_token_hash'"
    ).fetchone() is not None
    again.close()


# --- communication fixes ---------------------------------------------------

def test_broadcast_question_can_be_answered_by_each_member_of_a_trio(store, trio, ask, reply):
    q = ask(trio["d"], "what do you each think?")
    reply(trio["m"], q.question_id, "Manish's view")
    reply(trio["p"], q.question_id, "Priya's view")  # used to fail: already_answered
    with pytest.raises(StoreError) as e:
        reply(trio["m"], q.question_id, "Manish again, without supersedes")
    assert e.value.code == "already_answered"


def test_rejecting_a_question_names_its_question_id(store, paired, ask):
    d, m = paired
    q = ask(d, "can you check this?")
    store.set_status(m, q.msg_id, "rejected", "busy")
    rejected = [x for x in store.list_for(d, 0) if x.type == "rejected"]
    assert rejected and rejected[0].in_reply_to == q.question_id
    assert rejected[0].ref_msg_id == q.msg_id


def test_idempotent_retry_returns_stored_message_after_recipient_left(store, trio):
    body = SendInput(type="update", feature_id="f", text="for Priya", to=trio["p"], client_msg_id=new_ulid())
    first = store.send(trio["d"], body)
    store.unpair(trio["p"])
    again = store.send(trio["d"], body)  # used to fail: unknown_recipient
    assert again.msg_id == first.msg_id


def test_list_include_own_adds_my_sends_only_on_request(store, paired, update):
    d, m = paired
    update(d, "mine")
    update(m, "theirs")
    assert [x.text for x in store.list_for(d, 0)] == ["theirs"]
    assert [x.text for x in store.list_for(d, 0, include_own=True)] == ["mine", "theirs"]



def test_reply_to_a_member_who_left_is_refused_with_asker_left(store, trio, ask, reply):
    q = ask(trio["m"], "question from Manish")
    store.unpair(trio["m"])
    with pytest.raises(StoreError) as e:
        reply(trio["d"], q.question_id, "too late")
    assert e.value.code == "asker_left"


def test_reply_uses_the_question_feature_even_if_mine_is_closed(store, paired, ask, reply, mark_done):
    d, m = paired
    q = ask(d, "about feature f", feature_id="f")
    mark_done(d, feature_id="g")
    mark_done(m, feature_id="g")  # feature g is closed for both
    r = reply(m, q.question_id, "answer", feature_id="g")
    assert r.feature_id == "f"
