import threading
import time

from conftest import auth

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
    assert again.status_code == 410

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
