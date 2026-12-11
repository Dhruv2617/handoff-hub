import asyncio
import json

from fastapi.testclient import TestClient

from conftest import admin_auth, auth, iter_sse
from hh_relay import stream
from hh_relay.app import create_app
from hh_relay.ids import new_ulid
from hh_relay.store import Store


def _room(client, extra=1):
    created = client.post("/v1/pairings", json={"name": "Dhruv", "role": "lead"}).json()
    peers = [created]
    for name in ["Manish", "Priya"][:extra]:
        peers.append(
            client.post(
                "/v1/pairings/join", json={"code": created["code"], "name": name, "role": ""}
            ).json()
        )
    return created["pairing_id"], peers


def _body(**kw):
    return {"type": "update", "feature_id": "f", "text": "hi", "client_msg_id": new_ulid(), **kw}


def _spectate(client, pid, peers):
    return client.stream("GET", f"/v1/rooms/{pid}/stream?as={peers[0]['view_token']}")


def test_healthz(client):
    assert client.get("/healthz").json() == {"ok": True}


def test_pairing_rate_limit_is_per_ip():
    app = create_app(Store(db=None), rate_per_hour=20, pair_rate_per_hour=2)
    with TestClient(app) as c:
        body = {"name": "A", "role": "x"}
        assert c.post("/v1/pairings", json=body).status_code == 201
        assert c.post("/v1/pairings", json=body).status_code == 201
        limited = c.post("/v1/pairings", json=body)
        assert limited.status_code == 429
        assert limited.json()["error"] == "rate_limited" and "retry_after" in limited.json()
        join = c.post("/v1/pairings/join", json={"code": "AAAA-BBBB", "name": "A", "role": "x"})
        assert join.status_code == 429
        other = c.post("/v1/pairings", json=body, headers={"X-Fly-Client-IP": "9.9.9.9"})
        assert other.status_code == 201
        fwd = c.post("/v1/pairings", json=body, headers={"X-Forwarded-For": "8.8.8.8, 1.1.1.1"})
        assert fwd.status_code == 201


def test_status_reason_is_bounded_scanned_and_rate_limited(client):
    pid, (d, m) = _room(client)
    sent = client.post("/v1/messages", headers=auth(d["peer_token"]), json=_body(type="handoff")).json()
    status = f"/v1/messages/{sent['msg_id']}/status"
    too_long = client.post(
        status, headers=auth(m["peer_token"]), json={"status": "rejected", "reason": "x" * 32001}
    )
    assert too_long.status_code == 400
    secret = client.post(
        status,
        headers=auth(m["peer_token"]),
        json={"status": "rejected", "reason": "AKIAABCDEFGHIJKLMNOP"},
    )
    assert secret.status_code == 422 and secret.json()["error"] == "secret_detected"
    ok = client.post(status, headers=auth(m["peer_token"]), json={"status": "rejected", "reason": "no"})
    assert ok.status_code == 204


def test_accept_is_free_but_reject_counts_against_rate_limit():
    # Accepting is the receiver's acknowledgement: charging it made busy
    # receivers stall on 429. A rejection sends a message back, so it counts.
    app = create_app(Store(db=None), rate_per_hour=1)
    with TestClient(app) as c:
        pid, (d, m) = _room(c)
        one = c.post("/v1/messages", headers=auth(d["peer_token"]), json=_body(type="handoff")).json()
        two = c.post("/v1/messages", headers=auth(d["peer_token"]), json=_body(type="handoff"))
        assert two.status_code == 429  # d's own budget of 1 is spent
        ok = c.post(f"/v1/messages/{one['msg_id']}/status", headers=auth(m["peer_token"]), json={"status": "accepted"})
        assert ok.status_code == 204
        mine = c.post("/v1/messages", headers=auth(m["peer_token"]), json=_body(type="handoff")).json()
        rej = c.post(
            f"/v1/messages/{mine['msg_id']}/status",
            headers=auth(d["peer_token"]),
            json={"status": "rejected", "reason": "no"},
        )
        assert rej.status_code == 429


def test_oversized_inputs_rejected(client):
    assert client.post("/v1/pairings", json={"name": "n" * 81, "role": "x"}).status_code == 400
    assert (
        client.post("/v1/pairings/join", json={"code": "c" * 65, "name": "n", "role": "x"}).status_code
        == 400
    )
    pid, (d, m) = _room(client)
    r = client.post(
        "/v1/messages", headers=auth(d["peer_token"]), json=_body(client_msg_id="c" * 129)
    )
    assert r.status_code == 400
    r = client.post("/v1/messages", headers=auth(d["peer_token"]), json=_body(to="t" * 65))
    assert r.status_code == 400


def test_request_body_over_limit_is_413(client):
    r = client.post(
        "/v1/messages", headers=auth("x"), content=b"a" * (256 * 1024 + 1)
    )
    assert r.status_code == 413 and r.json() == {"error": "payload_too_large"}


def test_wait_timeout_nan_and_negative_do_not_hang(client):
    pid, (d, m) = _room(client)
    for value in ("nan", "-5", "-inf"):
        r = client.get(f"/v1/messages/wait?timeout={value}", headers=auth(d["peer_token"]))
        assert r.status_code == 200 and r.json() == []


def test_duplicate_send_does_not_renotify_room(client):
    pid, (d, m) = _room(client)
    body = _body()
    with _spectate(client, pid, [d]) as resp:
        events = iter_sse(resp)
        assert next(events)["event"] == "roster"
        first = client.post("/v1/messages", headers=auth(d["peer_token"]), json=body)
        again = client.post("/v1/messages", headers=auth(d["peer_token"]), json=body)
        assert again.status_code == 201 and again.json()["msg_id"] == first.json()["msg_id"]
        second = client.post("/v1/messages", headers=auth(d["peer_token"]), json=_body()).json()
        assert json.loads(next(events)["data"])["seq"] == first.json()["seq"]
        assert json.loads(next(events)["data"])["seq"] == second["seq"]


def test_admin_delete_room_closes_spectators_and_wakes_members(admin_client):
    pid, (d, m) = _room(admin_client)
    with _spectate(admin_client, pid, [d]) as spectator:
        spec = iter_sse(spectator)
        next(spec)
        with admin_client.stream("GET", "/v1/stream", headers=auth(m["peer_token"])) as member:
            events = iter_sse(member)
            admin_client.delete(f"/v1/admin/pairings/{pid}", headers=admin_auth())
            assert next(events)["event"] == "unpaired"
        assert next(spec)["event"] == "closed"


def test_admin_remove_peer_wakes_the_removed_peer(admin_client):
    pid, (d, m) = _room(admin_client)
    with admin_client.stream("GET", "/v1/stream", headers=auth(m["peer_token"])) as member:
        events = iter_sse(member)
        admin_client.delete(f"/v1/admin/peers/{m['peer_id']}", headers=admin_auth())
        assert next(events)["event"] == "unpaired"


def test_unpair_wakes_self_and_closes_room_spectators(client):
    pid, (d, m) = _room(client)
    with _spectate(client, pid, [d]) as spectator:
        spec = iter_sse(spectator)
        next(spec)
        with client.stream("GET", "/v1/stream", headers=auth(d["peer_token"])) as own:
            events = iter_sse(own)
            client.delete("/v1/me/pairing", headers=auth(d["peer_token"]))
            assert next(events)["event"] == "unpaired"
        assert next(spec)["event"] == "roster"
        assert next(spec)["event"] == "closed"


def test_room_queue_overflow_drops_subscriber():
    async def go():
        q = stream.subscribe_room("room-x")
        for i in range(stream.ROOM_QUEUE_MAX):
            stream.publish_room("room-x", {"event": "message", "data": str(i)})
        assert not q.dropped
        stream.publish_room("room-x", {"event": "message", "data": "overflow"})
        assert q.dropped
        assert "room-x" not in stream._room_subs

    asyncio.run(go())


def test_idle_events_are_swept_but_open_streams_kept():
    async def go():
        stream.event_for("idle-peer")
        stream.event_for("busy-peer")
        stream.open_stream("busy-peer")
        stream.sweep_events(now=stream._events_touched["idle-peer"] + stream.IDLE_SECONDS + 1)
        assert "idle-peer" not in stream._events
        assert "busy-peer" in stream._events
        stream.close_stream("busy-peer")
        stream._events.pop("busy-peer")
        stream._events_touched.pop("busy-peer")

    asyncio.run(go())
