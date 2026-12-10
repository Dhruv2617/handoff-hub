import json
import threading
import time

import pytest
from conftest import admin_auth, auth, iter_sse

from hh_relay.ids import new_ulid


def _room(client, extra: int = 2) -> dict:
    """Create a room with `extra` joiners (so 1 + extra members) over the API."""
    created = client.post("/v1/pairings", json={"name": "Dhruv", "role": "lead"}).json()
    peers = [{"id": created["peer_id"], "token": created["peer_token"], "view": created["view_token"]}]
    for name in ["Manish", "Priya", "Quinn"][:extra]:
        j = client.post(
            "/v1/pairings/join", json={"code": created["code"], "name": name, "role": ""}
        ).json()
        peers.append({"id": j["peer_id"], "token": j["peer_token"], "view": j["view_token"]})
    return {"pairing_id": created["pairing_id"], "code": created["code"], "peers": peers}


def _post(client, token, text, **overrides):
    body = {"type": "update", "feature_id": "f", "text": text, "client_msg_id": new_ulid()}
    body.update(overrides)
    return client.post("/v1/messages", headers=auth(token), json=body)


def test_join_third_peer_via_api_returns_peers_and_view_token(client):
    room = _room(client, extra=2)
    third = client.post(
        "/v1/pairings/join", json={"code": room["code"], "name": "Quinn", "role": "x"}
    ).json()
    assert len(third["peers"]) == 3
    assert third["view_token"]


def test_me_lists_roster(client):
    room = _room(client, extra=2)
    me = client.get("/v1/me", headers=auth(room["peers"][0]["token"])).json()
    assert {p["name"] for p in me["peers"]} == {"Manish", "Priya"}
    assert me["partner"]["name"] == "Manish"
    assert me["online"] == []  # nobody has an open stream yet


def test_direct_message_via_api_only_reaches_addressee(client):
    room = _room(client, extra=2)
    d, m, p = (x["token"] for x in room["peers"])
    assert _post(client, d, "for m", to=room["peers"][1]["id"]).status_code == 201
    assert len(client.get("/v1/messages", headers=auth(m)).json()) == 1
    assert client.get("/v1/messages", headers=auth(p)).json() == []


def test_unknown_recipient_is_409(client):
    room = _room(client, extra=1)
    r = _post(client, room["peers"][0]["token"], "x", to="nobody")
    assert r.status_code == 409 and r.json() == {"error": "unknown_recipient"}


def test_broadcast_wakes_all_other_peers(client):
    room = _room(client, extra=2)
    d, m, p = (x["token"] for x in room["peers"])
    results: dict = {}

    def waiter(name, token):
        start = time.time()
        results[name] = (
            client.get("/v1/messages/wait?after_seq=0&timeout=5", headers=auth(token)).json(),
            time.time() - start,
        )

    threads = [threading.Thread(target=waiter, args=(n, t)) for n, t in (("m", m), ("p", p))]
    for t in threads:
        t.start()
    time.sleep(0.3)
    _post(client, d, "hello all")
    for t in threads:
        t.join(timeout=10)
    for name in ("m", "p"):
        msgs, elapsed = results[name]
        assert len(msgs) == 1 and msgs[0]["to_peer"] == "*"
        assert elapsed < 4


def test_stream_emits_paired_for_each_joiner(client):
    created = client.post("/v1/pairings", json={"name": "Dhruv", "role": "a"}).json()
    with client.stream("GET", "/v1/stream", headers=auth(created["peer_token"])) as resp:
        events = iter_sse(resp)
        for name in ("Manish", "Priya"):
            client.post("/v1/pairings/join", json={"code": created["code"], "name": name, "role": "b"})
        names = []
        for _ in range(2):
            ev = next(events)
            assert ev["event"] == "paired"
            names.append(json.loads(ev["data"])["name"])
        assert names == ["Manish", "Priya"]


def test_stream_emits_left_when_one_member_leaves_a_trio(client):
    room = _room(client, extra=2)
    d, m, p = room["peers"]
    with client.stream("GET", "/v1/stream", headers=auth(m["token"])) as resp:
        events = iter_sse(resp)
        client.delete("/v1/me/pairing", headers=auth(p["token"]))
        ev = next(events)
        assert ev["event"] == "left"
        assert ev["data"] == p["id"]
    assert client.get("/v1/me", headers=auth(d["token"])).status_code == 200


def test_room_stream_emits_roster_then_message(client):
    room = _room(client, extra=1)
    d, m = room["peers"]
    with client.stream("GET", f"/v1/rooms/{room['pairing_id']}/stream?as={room['peers'][0]['view']}") as resp:
        events = iter_sse(resp)
        first = next(events)
        assert first["event"] == "roster"
        assert {p["name"] for p in json.loads(first["data"])["peers"]} == {"Dhruv", "Manish"}
        sent = _post(client, d["token"], "hi", to=m["id"]).json()
        ev = next(events)
        assert ev["event"] == "message"
        data = json.loads(ev["data"])
        assert data == {
            "msg_id": sent["msg_id"],
            "from_peer": d["id"],
            "to_peer": m["id"],
            "type": "update",
            "seq": sent["seq"],
        }
        assert "text" not in data


def test_room_stream_emits_roster_when_someone_joins(client):
    room = _room(client, extra=1)
    with client.stream("GET", f"/v1/rooms/{room['pairing_id']}/stream?as={room['peers'][0]['view']}") as resp:
        events = iter_sse(resp)
        next(events)
        client.post("/v1/pairings/join", json={"code": room["code"], "name": "Priya", "role": ""})
        ev = next(events)
        assert ev["event"] == "roster"
        assert len(json.loads(ev["data"])["peers"]) == 3


def test_room_stream_requires_a_view_token_of_that_room(client):
    room = _room(client, extra=1)
    other = _room(client, extra=1)
    base = f"/v1/rooms/{room['pairing_id']}/stream"
    assert client.get(base).status_code == 403
    assert client.get(base + "?as=garbage").status_code == 403
    assert client.get(base + f"?as={other['peers'][0]['view']}").status_code == 403
    assert client.get("/v1/rooms/nope/stream").status_code == 403


def test_room_stream_accepts_view_token_header(client):
    room = _room(client, extra=1)
    headers = {"X-View-Token": room["peers"][1]["view"]}
    with client.stream("GET", f"/v1/rooms/{room['pairing_id']}/stream", headers=headers) as resp:
        assert resp.status_code == 200


def test_room_stream_has_cors_header(client):
    room = _room(client, extra=1)
    with client.stream("GET", f"/v1/rooms/{room['pairing_id']}/stream?as={room['peers'][0]['view']}") as resp:
        assert resp.headers["access-control-allow-origin"] == "*"


def _send_as(client, room, peer_index, headers, **overrides):
    peer = room["peers"][peer_index]
    body = {"type": "update", "feature_id": "f", "text": "from ui", "client_msg_id": new_ulid()}
    body.update(overrides)
    return client.post(
        f"/v1/rooms/{room['pairing_id']}/peers/{peer['id']}/send", headers=headers, json=body
    )


def test_send_as_requires_admin_token(admin_client):
    room = _room(admin_client, extra=1)
    assert _send_as(admin_client, room, 0, {}).status_code == 401
    assert _send_as(admin_client, room, 0, admin_auth("wrong")).status_code == 401


def test_send_as_disabled_without_admin_token(client):
    room = _room(client, extra=1)
    assert _send_as(client, room, 0, admin_auth()).status_code == 503


def test_send_as_delivers_as_that_peer(admin_client):
    room = _room(admin_client, extra=2)
    r = _send_as(admin_client, room, 0, admin_auth(), to=room["peers"][1]["id"])
    assert r.status_code == 201
    assert r.json()["from_peer"] == room["peers"][0]["id"]
    got = admin_client.get("/v1/messages", headers=auth(room["peers"][1]["token"])).json()
    assert [m["text"] for m in got] == ["from ui"]


def test_send_as_wrong_pairing_404(admin_client):
    room = _room(admin_client, extra=1)
    other = _room(admin_client, extra=1)
    peer = other["peers"][0]
    r = admin_client.post(
        f"/v1/rooms/{room['pairing_id']}/peers/{peer['id']}/send",
        headers=admin_auth(),
        json={"type": "update", "feature_id": "f", "text": "x", "client_msg_id": new_ulid()},
    )
    assert r.status_code == 404 and r.json() == {"error": "peer_not_found"}


def test_send_as_still_blocks_secrets(admin_client):
    room = _room(admin_client, extra=1)
    r = _send_as(admin_client, room, 0, admin_auth(), text="key sk-ant-api03-" + "a" * 40)
    assert r.status_code in (422, 400)


def _set_mode_as(client, room, peer_index, headers, mode):
    peer = room["peers"][peer_index]
    return client.put(
        f"/v1/rooms/{room['pairing_id']}/peers/{peer['id']}/mode", headers=headers, json={"mode": mode}
    )


def test_set_mode_as_requires_admin_token(admin_client):
    room = _room(admin_client, extra=1)
    assert _set_mode_as(admin_client, room, 0, {}, "auto").status_code == 401


def test_set_mode_as_changes_the_peers_mode(admin_client):
    room = _room(admin_client, extra=1)
    assert _set_mode_as(admin_client, room, 0, admin_auth(), "auto").status_code == 204
    me = admin_client.get("/v1/me", headers=auth(room["peers"][0]["token"])).json()
    assert me["peer"]["mode"] == "auto"
    other = admin_client.get("/v1/me", headers=auth(room["peers"][1]["token"])).json()
    assert other["peer"]["mode"] == "manual"


def test_set_mode_as_rejects_bad_mode_and_wrong_pairing(admin_client):
    room = _room(admin_client, extra=1)
    other = _room(admin_client, extra=1)
    assert _set_mode_as(admin_client, room, 0, admin_auth(), "bogus").status_code == 400
    r = admin_client.put(
        f"/v1/rooms/{room['pairing_id']}/peers/{other['peers'][0]['id']}/mode",
        headers=admin_auth(),
        json={"mode": "auto"},
    )
    assert r.status_code == 404
