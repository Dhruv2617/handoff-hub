import time

from conftest import auth, iter_sse


def test_replays_missed_then_live_no_duplicates_in_order(client, d_token, m_token, send):
    for t in ["a", "b", "c"]:
        send(client, d_token, t)
    with client.stream("GET", "/v1/stream?after_seq=1", headers=auth(m_token)) as resp:
        events = iter_sse(resp)
        send(client, d_token, "d")
        assert [next(events)["id"] for _ in range(3)] == ["2", "3", "4"]


def test_unpair_event_reaches_partner(client, d_token, m_token):
    with client.stream("GET", "/v1/stream", headers=auth(m_token)) as resp:
        events = iter_sse(resp)
        client.delete("/v1/me/pairing", headers=auth(d_token))
        assert next(events)["event"] == "unpaired"


def test_partner_online_flips(client, d_token, m_token):
    with client.stream("GET", "/v1/stream", headers=auth(m_token)) as resp:
        assert client.get("/v1/me", headers=auth(d_token)).json()["partner_online"] is True
    time.sleep(0.2)
    assert client.get("/v1/me", headers=auth(d_token)).json()["partner_online"] is False


def test_long_poll_counts_as_online_with_grace(client, d_token, m_token, monkeypatch):
    # Sessions without the push channel listen by long-polling /wait in
    # chunks. They must read as online, including the gap between chunks.
    from hh_relay import stream

    assert client.get("/v1/me", headers=auth(d_token)).json()["partner_online"] is False
    client.get("/v1/messages/wait?timeout=0", headers=auth(m_token))
    assert client.get("/v1/me", headers=auth(d_token)).json()["partner_online"] is True
    monkeypatch.setattr(stream, "WAIT_GRACE_SECONDS", 0.0)
    assert client.get("/v1/me", headers=auth(d_token)).json()["partner_online"] is False


def test_pending_pairing_sse_does_not_fire_false_unpaired(client, send):
    # C1: a pairing stays 'pending' (no partner) until someone joins. The
    # creator's own SSE stream must not treat "no partner yet" as "unpaired"
    # -- it must just keep waiting. Confirmed here by opening the creator's
    # stream *before* anyone joins, then joining, then having the new partner
    # send a message and confirming the creator's stream delivers it (proof
    # the loop never exited on a bogus 'unpaired' event).
    created = client.post("/v1/pairings", json={"name": "Dhruv", "role": "backend"}).json()
    d_token = created["peer_token"]
    with client.stream("GET", "/v1/stream", headers=auth(d_token)) as resp:
        events = iter_sse(resp)
        joined = client.post(
            "/v1/pairings/join",
            json={"code": created["code"], "name": "Manish", "role": "frontend"},
        ).json()
        # I6: the creator's stream also emits a 'paired' event the first time
        # it discovers its new partner, ahead of any 'message' event.
        paired_ev = next(events)
        assert paired_ev["event"] == "paired"
        import json as _json

        assert _json.loads(paired_ev["data"])["name"] == "Manish"
        send(client, joined["peer_token"], "hello from new partner")
        ev = next(events)
        assert ev["event"] == "message"


def test_join_lets_creator_discover_partner(client):
    # The creator's stream has no separate "joined" payload to read off of,
    # but after a join it must be able to discover its new partner via the
    # ordinary GET /v1/me call (whether or not its stream woke in between).
    created = client.post("/v1/pairings", json={"name": "Dhruv", "role": "backend"}).json()
    d_token = created["peer_token"]
    assert client.get("/v1/me", headers=auth(d_token)).json()["partner"] is None
    client.post(
        "/v1/pairings/join",
        json={"code": created["code"], "name": "Manish", "role": "frontend"},
    )
    me = client.get("/v1/me", headers=auth(d_token)).json()
    assert me["partner"] is not None and me["partner"]["name"] == "Manish"
