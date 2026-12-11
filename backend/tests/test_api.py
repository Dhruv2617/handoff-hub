import threading
import time

import json

from conftest import auth, iter_sse

from hh_relay.ids import new_ulid

handoff_body = {
    "type": "handoff",
    "feature_id": "f",
    "text": "hello",
    "client_msg_id": "fixed-client-msg-id",
}


def test_no_token_401(client):
    assert client.get("/v1/me").status_code == 401


def test_bad_token_401(client):
    assert client.get("/v1/me", headers=auth("not-a-real-token")).status_code == 401


def test_pairing_lifecycle(client):
    created = client.post("/v1/pairings", json={"name": "Dhruv", "role": "backend"})
    assert created.status_code == 201
    code = created.json()["code"]

    joined = client.post(
        "/v1/pairings/join", json={"code": code, "name": "Manish", "role": "frontend"}
    )
    assert joined.status_code == 200

    again = client.post(
        "/v1/pairings/join", json={"code": code, "name": "X", "role": "other"}
    )
    assert again.status_code == 200
    assert len(again.json()["peers"]) == 2
    assert again.json()["view_token"]

    missing = client.post(
        "/v1/pairings/join", json={"code": "ZZZZ-ZZZZ", "name": "X", "role": "other"}
    )
    assert missing.status_code == 404


def test_me_and_mode(client, d_token, m_token):
    me = client.get("/v1/me", headers=auth(d_token)).json()
    assert me["peer"]["name"] == "Dhruv"
    assert me["partner"]["name"] == "Manish"
    assert me["partner_online"] is False

    r = client.put("/v1/me/mode", headers=auth(d_token), json={"mode": "auto"})
    assert r.status_code == 204
    me = client.get("/v1/me", headers=auth(d_token)).json()
    assert me["peer"]["mode"] == "auto"


def test_secret_refused(client, d_token):
    r = client.post(
        "/v1/messages", headers=auth(d_token), json={**handoff_body, "text": "AKIAABCDEFGHIJKLMNOP"}
    )
    assert r.status_code == 422
    assert r.json()["error"] == "secret_detected"


def test_text_too_long_refused(client, d_token):
    r = client.post(
        "/v1/messages",
        headers=auth(d_token),
        json={**handoff_body, "client_msg_id": "too-long", "text": "a" * 32001},
    )
    assert r.status_code == 413


def test_schema_invalid_refused(client, d_token):
    r = client.post(
        "/v1/messages",
        headers=auth(d_token),
        json={"type": "reply", "feature_id": "f", "text": "x", "client_msg_id": "no-in-reply-to"},
    )
    assert r.status_code == 400


def test_pairing_create_missing_role_is_schema_invalid(client):
    r = client.post("/v1/pairings", json={"name": "X"})
    assert r.status_code == 400
    assert r.json() == {"error": "schema_invalid"}


def test_pairing_join_bad_code_type_is_schema_invalid(client):
    r = client.post(
        "/v1/pairings/join", json={"code": 123, "name": "X", "role": "other"}
    )
    assert r.status_code == 400
    assert r.json() == {"error": "schema_invalid"}


def test_mode_bad_enum_is_schema_invalid(client, d_token):
    r = client.put("/v1/me/mode", headers=auth(d_token), json={"mode": "bogus"})
    assert r.status_code == 400
    assert r.json() == {"error": "schema_invalid"}


def test_status_malformed_body_is_schema_invalid(client, d_token, m_token):
    sent = client.post("/v1/messages", headers=auth(d_token), json=handoff_body).json()
    r = client.post(
        f"/v1/messages/{sent['msg_id']}/status",
        headers=auth(m_token),
        json={"status": "not-a-real-status"},
    )
    assert r.status_code == 400
    assert r.json() == {"error": "schema_invalid"}


def test_send_and_list(client, d_token, m_token):
    sent = client.post("/v1/messages", headers=auth(d_token), json=handoff_body)
    assert sent.status_code == 201
    msg = sent.json()
    assert msg["type"] == "handoff"

    got = client.get("/v1/messages?after_seq=0", headers=auth(m_token)).json()
    assert len(got) == 1
    assert got[0]["msg_id"] == msg["msg_id"]


def test_not_paired_is_409(client):
    # A pairing with no partner yet (status stays 'pending' until someone joins)
    # still authenticates, but sending raises not_paired.
    solo = client.post("/v1/pairings", json={"name": "Solo", "role": "other"}).json()
    r = client.post(
        "/v1/messages",
        headers=auth(solo["peer_token"]),
        json={**handoff_body, "client_msg_id": "solo-send"},
    )
    assert r.status_code == 409
    assert r.json()["error"] == "not_paired"


def test_stranger_cannot_read(client, x_token):
    assert client.get("/v1/messages?after_seq=0", headers=auth(x_token)).json() == []


def test_status_change_and_question_listing(client, d_token, m_token):
    q = client.post(
        "/v1/messages",
        headers=auth(d_token),
        json={
            "type": "question",
            "feature_id": "f",
            "text": "why?",
            "client_msg_id": "q1",
        },
    ).json()

    r = client.post(
        f"/v1/messages/{q['msg_id']}/status",
        headers=auth(m_token),
        json={"status": "accepted"},
    )
    assert r.status_code == 204

    qs = client.get("/v1/questions?feature_id=f", headers=auth(d_token)).json()
    assert any(row["question_id"] == q["question_id"] for row in qs)


def test_reject_notifies_sender(client, d_token, m_token):
    sent = client.post(
        "/v1/messages", headers=auth(d_token), json={**handoff_body, "client_msg_id": "to-reject"}
    ).json()
    r = client.post(
        f"/v1/messages/{sent['msg_id']}/status",
        headers=auth(m_token),
        json={"status": "rejected", "reason": "busy"},
    )
    assert r.status_code == 204
    back = client.get("/v1/messages?after_seq=0", headers=auth(d_token)).json()
    assert any(m["type"] == "rejected" and m["ref_msg_id"] == sent["msg_id"] for m in back)


def test_unpair(client, d_token, m_token):
    r = client.delete("/v1/me/pairing", headers=auth(d_token))
    assert r.status_code == 204
    # Unpairing closes the whole pairing: the partner's token stops
    # authenticating too, same as store.authenticate's contract (Task 2).
    assert client.get("/v1/me", headers=auth(m_token)).status_code == 401


def test_long_poll_returns_when_partner_sends(client, d_token, m_token):
    result = {}

    def _wait():
        result["r"] = client.get(
            "/v1/messages/wait?after_seq=0&timeout=5", headers=auth(m_token)
        )

    t = threading.Thread(target=_wait)
    t.start()
    time.sleep(0.1)
    client.post("/v1/messages", headers=auth(d_token), json=handoff_body)
    t.join(timeout=6)
    assert len(result["r"].json()) == 1


def test_long_poll_times_out_empty(client, m_token):
    r = client.get("/v1/messages/wait?after_seq=0&timeout=0.3", headers=auth(m_token))
    assert r.json() == []


def test_both_peers_no_latin_letter_names_can_each_ask(client):
    # I2: two names with no Latin letter (both would naively compute prefix
    # 'P') must not collide on the questions table's primary key -- each peer
    # must be able to ask a question and get a distinct question_id.
    created = client.post("/v1/pairings", json={"name": "田中", "role": "backend"}).json()
    joined = client.post(
        "/v1/pairings/join",
        json={"code": created["code"], "name": "山田", "role": "frontend"},
    ).json()
    assert created["prefix"] != joined["prefix"]

    r1 = client.post(
        "/v1/messages",
        headers=auth(created["peer_token"]),
        json={"type": "question", "feature_id": "f", "text": "q1?", "client_msg_id": "q-d1"},
    )
    r2 = client.post(
        "/v1/messages",
        headers=auth(joined["peer_token"]),
        json={"type": "question", "feature_id": "f", "text": "q2?", "client_msg_id": "q-m1"},
    )
    assert r1.status_code == 201 and r2.status_code == 201
    assert r1.json()["question_id"] != r2.json()["question_id"]


def test_invalid_last_event_id_is_400(client, d_token):
    r = client.get("/v1/stream", headers={**auth(d_token), "last-event-id": "not-a-number"})
    assert r.status_code == 400
    assert r.json()["error"] == "invalid_last_event_id"


def test_negative_limit_is_rejected(client, d_token):
    r = client.get("/v1/messages?after_seq=0&limit=-1", headers=auth(d_token))
    # Mapped by the app's RequestValidationError handler to the same
    # {"error": "schema_invalid"} 400 shape as other malformed-input cases.
    assert r.status_code == 400
    assert r.json()["error"] == "schema_invalid"


def test_reject_after_accept_is_rejected_with_409(client, d_token, m_token):
    sent = client.post(
        "/v1/messages", headers=auth(d_token), json={**handoff_body, "client_msg_id": "acc-then-rej"}
    ).json()
    accept = client.post(
        f"/v1/messages/{sent['msg_id']}/status", headers=auth(m_token), json={"status": "accepted"}
    )
    assert accept.status_code == 204
    reject = client.post(
        f"/v1/messages/{sent['msg_id']}/status",
        headers=auth(m_token),
        json={"status": "rejected", "reason": "too late"},
    )
    assert reject.status_code == 409


def test_double_reject_is_409(client, d_token, m_token):
    sent = client.post(
        "/v1/messages", headers=auth(d_token), json={**handoff_body, "client_msg_id": "double-rej"}
    ).json()
    first = client.post(
        f"/v1/messages/{sent['msg_id']}/status",
        headers=auth(m_token),
        json={"status": "rejected", "reason": "busy"},
    )
    assert first.status_code == 204
    second = client.post(
        f"/v1/messages/{sent['msg_id']}/status",
        headers=auth(m_token),
        json={"status": "rejected", "reason": "busy again"},
    )
    assert second.status_code == 409


def test_rate_limiter_does_not_charge_idempotent_retry(client, d_token, m_token):
    # rate_per_hour=20 in the `client` fixture; send the same client_msg_id
    # 25 times (over budget if each counted) and confirm it never 429s because
    # retries of an already-landed send are refunded, not charged.
    for _ in range(25):
        r = client.post(
            "/v1/messages", headers=auth(d_token), json={**handoff_body, "client_msg_id": "retry-same"}
        )
        assert r.status_code == 201

    # A genuinely new send still only has the one real hit counted against it.
    r = client.post(
        "/v1/messages", headers=auth(d_token), json={**handoff_body, "client_msg_id": "retry-new-1"}
    )
    assert r.status_code == 201


def test_rate_limiter_does_not_charge_failed_send(client, d_token):
    # A pairing with no partner yet always fails with not_paired (409); 25 of
    # those must not burn the 20/hour budget since none is a genuinely new,
    # successful send.
    solo = client.post("/v1/pairings", json={"name": "Solo", "role": "other"}).json()
    for i in range(25):
        r = client.post(
            "/v1/messages",
            headers=auth(solo["peer_token"]),
            json={**handoff_body, "client_msg_id": f"solo-{i}"},
        )
        assert r.status_code == 409


def test_full_room_flow(client):
    """Three peers: broadcast, direct, reply-to-asker, all-done closure, and the
    room's browser SSE sees a metadata-only `message` event for every send."""
    created = client.post("/v1/pairings", json={"name": "Dhruv", "role": "api"}).json()
    ids = {"d": created["peer_id"]}
    tokens = {"d": created["peer_token"]}
    for key, name in (("m", "Manish"), ("p", "Priya")):
        j = client.post(
            "/v1/pairings/join", json={"code": created["code"], "name": name, "role": ""}
        ).json()
        ids[key], tokens[key] = j["peer_id"], j["peer_token"]

    def post(who, type_, text, **extra):
        body = {"type": type_, "feature_id": "f", "text": text, "client_msg_id": new_ulid(), **extra}
        return client.post("/v1/messages", headers=auth(tokens[who]), json=body)

    with client.stream(
        "GET", f"/v1/rooms/{created['pairing_id']}/stream?as={created['view_token']}"
    ) as resp:
        events = iter_sse(resp)
        assert next(events)["event"] == "roster"

        assert post("d", "update", "to everyone").status_code == 201
        assert post("m", "update", "just you", to=ids["p"]).status_code == 201
        question = post("d", "question", "which port?").json()
        reply = post("p", "reply", "8787", in_reply_to=question["question_id"])
        assert reply.status_code == 201 and reply.json()["to_peer"] == ids["d"]
        for who in ("d", "m", "p"):
            assert post(who, "done", "finished").status_code == 201

        closed = post("d", "update", "one more")
        assert closed.status_code == 409 and closed.json() == {"error": "feature_closed"}

        seen = [json.loads(next(events)["data"]) for _ in range(7)]
    assert [m["type"] for m in seen] == ["update", "update", "question", "reply", "done", "done", "done"]
    assert all(set(m) == {"msg_id", "from_peer", "to_peer", "type", "seq"} for m in seen)
    assert [m["seq"] for m in seen] == sorted(m["seq"] for m in seen)


def test_long_poll_ends_with_401_when_unpaired_mid_wait(client, d_token, m_token):
    # A wait held open with a token that is unpaired meanwhile must end at once
    # with 401, not run to its timeout: a poller stuck there holds its lock.
    result = {}

    def waiter():
        t0 = time.monotonic()
        r = client.get("/v1/messages/wait?timeout=20", headers=auth(m_token))
        result["status"] = r.status_code
        result["took"] = time.monotonic() - t0

    t = threading.Thread(target=waiter)
    t.start()
    time.sleep(0.5)
    client.delete("/v1/me/pairing", headers=auth(m_token))
    t.join(timeout=10)
    assert result.get("status") == 401
    assert result["took"] < 5


def test_accepting_messages_does_not_use_the_send_budget(client, d_token, m_token):
    # rate_per_hour=20 in the `client` fixture. A receiver acknowledging 25
    # messages must not be rate limited on its acks or its own sends.
    ids = []
    for i in range(19):
        r = client.post("/v1/messages", headers=auth(d_token),
                        json={"type": "update", "feature_id": "f", "text": f"u{i}", "client_msg_id": new_ulid()})
        assert r.status_code == 201
        ids.append(r.json()["msg_id"])
    for mid in ids:
        r = client.post(f"/v1/messages/{mid}/status", headers=auth(m_token), json={"status": "accepted"})
        assert r.status_code == 204
    r = client.post("/v1/messages", headers=auth(m_token),
                    json={"type": "update", "feature_id": "f", "text": "still can send", "client_msg_id": new_ulid()})
    assert r.status_code == 201
