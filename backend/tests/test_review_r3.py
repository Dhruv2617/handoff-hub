"""Regression tests for the third review round: messages lost around an
unpair, questions to a member who left, pair-code case, retention purge
wake-ups, presence stamps and access-log token redaction."""

import asyncio
import json
import logging
import logging.config

from conftest import admin_auth, auth, iter_sse
from starlette.requests import Request

from hh_relay.app import create_app
from hh_relay.db import open_db
from hh_relay.ids import new_ulid
from hh_relay.main import RedactTokens, log_config, redact_query
from hh_relay.schema import SendInput
from hh_relay.store import Store
from hh_relay.stream import notify


def _send(store, pid, text, type_="handoff", **kw):
    return store.send(pid, SendInput(type=type_, feature_id="f", text=text, client_msg_id=new_ulid(), **kw))


# --- 1. SSE live loop hands out pending messages before 'unpaired' ----------


def test_sse_final_message_before_unpair_is_delivered():
    async def main():
        store = Store(open_db(":memory:"))
        app = create_app(store, rate_per_hour=100)
        a = store.create_pairing("Alice", "be")
        b = store.join_pairing(a["code"], "Bob", "fe")
        peer_b = store.authenticate_read(b["peer_token"])
        route = next(r for r in app.routes if getattr(r, "path", None) == "/v1/stream")
        req = Request({"type": "http", "headers": [], "method": "GET", "path": "/v1/stream", "query_string": b""})
        resp = await route.endpoint(request=req, after_seq=0, peer=peer_b)
        gen = resp.body_iterator
        m1 = _send(store, a["peer_id"], "first")
        notify(b["peer_id"], m1)
        ev1 = await gen.__anext__()
        assert ev1["event"] == "message"
        # While B's generator is suspended at that yield (slow client), A
        # sends a final message and unpairs.
        m2 = _send(store, a["peer_id"], "final handoff")
        notify(b["peer_id"], m2)
        store.unpair(a["peer_id"])
        ev2 = await gen.__anext__()
        ev3 = await gen.__anext__()
        await gen.aclose()
        return ev2, ev3

    ev2, ev3 = asyncio.run(main())
    assert ev2["event"] == "message"
    assert json.loads(ev2["data"])["text"] == "final handoff"
    assert ev3["event"] == "unpaired"


# --- 2. A member of a closed room can still collect its last messages -------


def _final_then_unpair(client, send, d_token):
    r = send(client, d_token, "final")
    assert r.status_code == 201
    assert client.delete("/v1/me/pairing", headers=auth(d_token)).status_code == 204
    return r.json()


def test_list_after_partner_unpaired_serves_final_message_then_401(client, send, d_token, m_token):
    final = _final_then_unpair(client, send, d_token)
    r = client.get("/v1/messages", headers=auth(m_token))
    assert r.status_code == 200
    assert [m["text"] for m in r.json()] == ["final"]
    assert client.get(f"/v1/messages?after_seq={final['seq']}", headers=auth(m_token)).status_code == 401


def test_wait_after_partner_unpaired_serves_final_message_then_401(client, send, d_token, m_token):
    final = _final_then_unpair(client, send, d_token)
    r = client.get("/v1/messages/wait?timeout=0", headers=auth(m_token))
    assert r.status_code == 200
    assert [m["text"] for m in r.json()] == ["final"]
    r = client.get(f"/v1/messages/wait?timeout=0&after_seq={final['seq']}", headers=auth(m_token))
    assert r.status_code == 401


def test_stream_reconnect_after_partner_unpaired_replays_then_unpaired(client, send, d_token, m_token):
    _final_then_unpair(client, send, d_token)
    with client.stream("GET", "/v1/stream", headers={**auth(m_token), "Last-Event-ID": "0"}) as resp:
        assert resp.status_code == 200
        events = iter_sse(resp)
        first = next(events)
        assert first["event"] == "message"
        assert json.loads(first["data"])["text"] == "final"
        assert next(events)["event"] == "unpaired"


def test_closed_room_allows_ack_but_not_reject_or_send(client, send, d_token, m_token):
    final = _final_then_unpair(client, send, d_token)
    h = auth(m_token)
    msg = f"/v1/messages/{final['msg_id']}/status"
    assert client.post(msg, headers=h, json={"status": "rejected", "reason": "no"}).status_code == 401
    assert client.post(msg, headers=h, json={"status": "accepted"}).status_code == 204
    assert send(client, m_token, "late").status_code == 401
    assert client.get("/v1/me", headers=h).status_code == 401
    assert client.put("/v1/me/mode", headers=h, json={"mode": "auto"}).status_code == 401


def test_member_who_left_is_still_refused_on_read_routes(client, send, m_token, d_token):
    _final_then_unpair(client, send, d_token)
    h = auth(d_token)
    assert client.get("/v1/messages", headers=h).status_code == 401
    assert client.get("/v1/messages/wait?timeout=0", headers=h).status_code == 401
    assert client.get("/v1/stream", headers=h).status_code == 401


# --- 3. A direct question to a member who leaves is released ----------------


def test_direct_question_to_leaver_is_withdrawn_and_asker_told(store):
    a = store.create_pairing("Alice", "be")
    b = store.join_pairing(a["code"], "Bob", "fe")
    c = store.join_pairing(a["code"], "Carl", "qa")
    q = _send(store, a["peer_id"], "q?", type_="question", to=c["peer_id"])
    released = store.unpair(c["peer_id"])
    assert store.questions(a["pairing_id"])[0]["status"] == "withdrawn"
    assert len(released) == 1
    rej = released[0]
    assert rej.type == "rejected"
    assert rej.to_peer == a["peer_id"]
    assert rej.in_reply_to == q.question_id
    assert rej.ref_msg_id == q.msg_id
    assert "Carl left the room" in rej.text
    assert [m.msg_id for m in store.list_for(a["peer_id"], q.seq)] == [rej.msg_id]
    # Nobody else can answer it either: it is not open any more.
    try:
        _send(store, b["peer_id"], "ans", type_="reply", in_reply_to=q.question_id)
        assert False
    except Exception as e:
        assert e.code == "unknown_question"


def test_room_question_is_not_released_when_one_member_leaves(store):
    a = store.create_pairing("Alice", "be")
    store.join_pairing(a["code"], "Bob", "fe")
    c = store.join_pairing(a["code"], "Carl", "qa")
    _send(store, a["peer_id"], "anyone?", type_="question")
    assert store.unpair(c["peer_id"]) == []
    assert store.questions(a["pairing_id"])[0]["status"] == "open"


def test_admin_remove_releases_direct_question_and_wakes_asker(admin_client):
    a = admin_client.post("/v1/pairings", json={"name": "Alice", "role": "be"}).json()
    j = lambda n: admin_client.post(  # noqa: E731
        "/v1/pairings/join", json={"code": a["code"], "name": n, "role": "x"}
    ).json()
    j("Bob")
    c = j("Carl")
    q = admin_client.post(
        "/v1/messages",
        headers=auth(a["peer_token"]),
        json={"type": "question", "feature_id": "f", "text": "q?", "client_msg_id": "q1", "to": c["peer_id"]},
    ).json()
    with admin_client.stream("GET", f"/v1/stream?after_seq={q['seq']}", headers=auth(a["peer_token"])) as resp:
        events = iter_sse(resp)
        assert admin_client.delete(f"/v1/admin/peers/{c['peer_id']}", headers=admin_auth()).status_code == 204
        ev = next(e for e in events if e["event"] == "message")
        data = json.loads(ev["data"])
        assert data["type"] == "rejected"
        assert data["in_reply_to"] == q["question_id"]


# --- 4. Pair codes are matched case-insensitively ---------------------------


def test_join_code_any_case_and_whitespace(store):
    a = store.create_pairing("Alice", "be")
    b = store.join_pairing(f"  {a['code'].lower()} ", "Bob", "fe")
    assert b["pairing_id"] == a["pairing_id"]


# --- 5. Retention purge reports what it deleted -----------------------------


def test_purge_returns_rooms_and_members(store, clock):
    a = store.create_pairing("Alice", "be")
    b = store.join_pairing(a["code"], "Bob", "fe")
    store.unpair(a["peer_id"])
    clock.advance(31 * 86400)
    assert store.purge_closed(30) == [(a["pairing_id"], [b["peer_id"]])]


def test_purge_wakes_members_like_admin_delete(monkeypatch):
    from hh_relay import app as app_mod

    calls = []
    monkeypatch.setattr(app_mod, "notify_unpaired", lambda pid: calls.append(("unpaired", pid)))
    monkeypatch.setattr(app_mod, "close_room", lambda rid: calls.append(("closed", rid)))
    store = Store(open_db(":memory:"))
    store.purge_closed = lambda days: [("room1", ["p1", "p2"])]

    async def main():
        app = app_mod.create_app(store, rate_per_hour=10)
        async with app.router.lifespan_context(app):
            await asyncio.sleep(0)

    asyncio.run(main())
    assert ("unpaired", "p1") in calls and ("unpaired", "p2") in calls and ("closed", "room1") in calls


# --- 8. last_seen is not stamped until the member listens -------------------


def test_create_and_join_leave_last_seen_null(store):
    a = store.create_pairing("Alice", "be")
    store.join_pairing(a["code"], "Bob", "fe")
    assert [p["last_seen"] for p in store.peers_of(a["pairing_id"])] == [None, None]


# --- 6. Access log never records a view or peer token -----------------------


def test_redact_query_hides_token_params():
    line = "/v1/rooms/R1/stream?as=SECRETVIEW&x=1&token=T0K"
    out = redact_query(line)
    assert "SECRETVIEW" not in out and "T0K" not in out
    assert "as=[redacted]" in out and "x=1" in out


def test_access_log_filter_redacts_uvicorn_record():
    record = logging.LogRecord(
        "uvicorn.access", logging.INFO, __file__, 1, '%s - "%s %s HTTP/%s" %d',
        ("1.2.3.4:5", "GET", "/v1/rooms/R1/stream?as=SECRETVIEW", "1.1", 200), None,
    )
    assert RedactTokens().filter(record) is True
    assert "SECRETVIEW" not in record.getMessage()
    assert "as=[redacted]" in record.getMessage()


def test_log_config_wires_filter_to_access_handler():
    config = log_config()
    assert "redact_tokens" in config["handlers"]["access"]["filters"]
    logging.config.dictConfig(config)
    handler = logging.getLogger("uvicorn.access").handlers[0]
    assert any(isinstance(f, RedactTokens) for f in handler.filters)

