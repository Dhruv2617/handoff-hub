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
