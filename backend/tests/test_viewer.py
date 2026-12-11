import importlib.util
from pathlib import Path

import pytest

from hh_relay.db import open_db
from hh_relay.store import Store

VIEW_PY = Path(__file__).resolve().parents[2] / "frontend" / "view.py"


@pytest.fixture
def view():
    spec = importlib.util.spec_from_file_location("hh_view", VIEW_PY)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def conn():
    c = open_db(":memory:")
    yield c
    c.close()


@pytest.fixture
def two_rooms(conn):
    store = Store(conn)
    a = store.create_pairing("Dhruv", "lead")
    store.join_pairing(a["code"], "Manish", "x")
    b = store.create_pairing("Other", "y")
    return a, b


def test_resolve_view_token_returns_peer_for_correct_pairing(view, conn, two_rooms):
    a, _ = two_rooms
    got = view.resolve_view_token(conn, a["pairing_id"], a["view_token"])
    assert got == {"peer_id": a["peer_id"], "name": "Dhruv"}


def test_resolve_view_token_rejects_token_from_another_pairing(view, conn, two_rooms):
    a, b = two_rooms
    assert view.resolve_view_token(conn, a["pairing_id"], b["view_token"]) is None
    assert view.resolve_view_token(conn, a["pairing_id"], "garbage") is None


def test_send_proxy_returns_403_for_bad_token(view, conn, two_rooms, monkeypatch):
    a, _ = two_rooms
    monkeypatch.setattr(view, "ADMIN_TOKEN", "adm")
    calls = []
    status, body = view.handle_send(
        a["pairing_id"], {"as": "nope", "to": "*", "text": "hi"}, conn, lambda *x: calls.append(x)
    )
    assert (status, body) == (403, {"error": "bad_view_token"})
    assert calls == []


def test_send_proxy_503_without_admin_token(view, conn, two_rooms, monkeypatch):
    a, _ = two_rooms
    monkeypatch.setattr(view, "ADMIN_TOKEN", None)
    status, body = view.handle_send(
        a["pairing_id"], {"as": a["view_token"], "text": "hi"}, conn, lambda *x: (201, {})
    )
    assert (status, body) == (503, {"error": "admin_disabled"})


def test_send_proxy_forwards_admin_header_and_body_with_generated_client_msg_id(
    view, conn, two_rooms, monkeypatch
):
    a, _ = two_rooms
    monkeypatch.setattr(view, "ADMIN_TOKEN", "adm")
    monkeypatch.setattr(view, "RELAY_URL", "http://relay.test")
    seen = {}

    def fake_post(url, headers, body):
        seen.update(url=url, headers=headers, body=body)
        return 201, {"msg_id": "m1"}

    status, body = view.handle_send(
        a["pairing_id"],
        {"as": a["view_token"], "to": "PEER9", "text": "ping", "type": "handoff"},
        conn,
        fake_post,
    )
    assert (status, body) == (201, {"msg_id": "m1"})
    assert seen["url"] == f"http://relay.test/v1/rooms/{a['pairing_id']}/peers/{a['peer_id']}/send"
    assert seen["headers"]["X-Admin-Token"] == "adm"
    assert seen["body"]["type"] == "handoff"
    assert seen["body"]["feature_id"] == "room"
    assert seen["body"]["text"] == "ping"
    assert seen["body"]["to"] == "PEER9"
    assert len(seen["body"]["client_msg_id"]) >= 20


def test_send_proxy_defaults_type_and_omits_to_for_everyone(view, conn, two_rooms, monkeypatch):
    a, _ = two_rooms
    monkeypatch.setattr(view, "ADMIN_TOKEN", "adm")
    seen = {}
    view.handle_send(
        a["pairing_id"],
        {"as": a["view_token"], "to": "*", "text": "hello"},
        conn,
        lambda url, headers, body: seen.update(body=body) or (201, {}),
    )
    assert seen["body"]["type"] == "update"
    assert "to" not in seen["body"]


def test_send_proxy_rejects_unsupported_type(view, conn, two_rooms, monkeypatch):
    a, _ = two_rooms
    monkeypatch.setattr(view, "ADMIN_TOKEN", "adm")
    status, body = view.handle_send(
        a["pairing_id"],
        {"as": a["view_token"], "text": "x", "type": "done"},
        conn,
        lambda *x: (201, {}),
    )
    assert status == 400 and body == {"error": "bad_type"}


def test_whoami_resolves_page_owner_and_403s_otherwise(view, conn, two_rooms):
    a, b = two_rooms
    assert view.handle_whoami(a["pairing_id"], a["view_token"], conn) == (
        200,
        {"peer_id": a["peer_id"], "name": "Dhruv", "mode": "manual"},
    )
    assert view.handle_whoami(a["pairing_id"], b["view_token"], conn) == (403, {"error": "bad_view_token"})
    assert view.handle_whoami(a["pairing_id"], "", conn) == (403, {"error": "bad_view_token"})


def test_public_relay_url_defaults_to_relay_url(view):
    assert view.PUBLIC_RELAY_URL == view.RELAY_URL


def test_mode_proxy_403_for_bad_token_and_400_for_bad_mode(view, conn, two_rooms, monkeypatch):
    a, b = two_rooms
    monkeypatch.setattr(view, "ADMIN_TOKEN", "adm")
    calls = []
    fake = lambda *x: calls.append(x) or (204, {})
    assert view.handle_set_mode(a["pairing_id"], {"as": b["view_token"], "mode": "auto"}, conn, fake) == (
        403,
        {"error": "bad_view_token"},
    )
    assert view.handle_set_mode(a["pairing_id"], {"as": a["view_token"], "mode": "x"}, conn, fake) == (
        400,
        {"error": "bad_mode"},
    )
    assert calls == []


def test_mode_proxy_forwards_admin_put_for_the_page_owner(view, conn, two_rooms, monkeypatch):
    a, _ = two_rooms
    monkeypatch.setattr(view, "ADMIN_TOKEN", "adm")
    monkeypatch.setattr(view, "RELAY_URL", "http://relay.test")
    seen = {}

    def fake_put(url, headers, body):
        seen.update(url=url, headers=headers, body=body)
        return 204, {}

    status, body = view.handle_set_mode(a["pairing_id"], {"as": a["view_token"], "mode": "auto"}, conn, fake_put)
    assert (status, body) == (200, {"mode": "auto"})
    assert seen["url"] == f"http://relay.test/v1/rooms/{a['pairing_id']}/peers/{a['peer_id']}/mode"
    assert seen["headers"]["X-Admin-Token"] == "adm"
    assert seen["body"] == {"mode": "auto"}


def test_parse_content_length(view):
    assert view.parse_content_length(None) == 0
    assert view.parse_content_length("12") == 12
    assert view.parse_content_length("999999999") == 65536
    assert view.parse_content_length("-1") is None
    assert view.parse_content_length("abc") is None


def test_room_state_is_scoped_to_one_room_and_needs_its_token(view, conn, two_rooms):
    a, b = two_rooms
    store = Store(conn)
    store.join_pairing(b["code"], "Quinn", "z")
    for room in (a, b):
        store.send(
            room["peer_id"],
            __import__("hh_relay.schema", fromlist=["SendInput"]).SendInput(
                type="update", feature_id="f", text=f"in {room['pairing_id']}", client_msg_id=room["peer_id"]
            ),
        )
    status, body = view.handle_room_state(a["pairing_id"], a["view_token"], conn)
    assert status == 200
    assert {m["pairing_id"] for m in body["messages"]} == {a["pairing_id"]}
    assert {p["pairing_id"] for p in body["peers"]} == {a["pairing_id"]}
    assert all("view_token_hash" not in p and "token_hash" not in p for p in body["peers"])
    assert view.handle_room_state(a["pairing_id"], b["view_token"], conn)[0] == 403
    assert view.handle_room_state(a["pairing_id"], "", conn)[0] == 403


def test_send_and_mode_reject_malformed_pairing_id(view, conn, two_rooms, monkeypatch):
    a, _ = two_rooms
    monkeypatch.setattr(view, "ADMIN_TOKEN", "adm")
    assert view.handle_send("../x", {"as": a["view_token"]}, conn, None)[0] == 400
    assert view.handle_set_mode("a/b", {"as": a["view_token"]}, conn, None)[0] == 400
    assert not view.ID_RE.match("x" * 65)


def test_dashboard_state_has_no_message_text_or_questions(view, conn, two_rooms):
    from hh_relay.ids import new_ulid
    from hh_relay.schema import SendInput

    a, _ = two_rooms
    store = Store(conn)
    store.send(a["peer_id"], SendInput(type="question", feature_id="f", text="SECRET BODY", client_msg_id=new_ulid()))
    body = view.fetch_state_from(conn)
    assert set(body) == {"pairings", "peers"}
    assert "SECRET BODY" not in __import__("json").dumps(body)
    room = next(p for p in body["pairings"] if p["id"] == a["pairing_id"])
    assert room["message_count"] == 1 and room["last_activity"]
    assert all("token_hash" not in p and "view_token_hash" not in p for p in body["peers"])


def test_online_needs_a_recent_listen_stamp(view, conn, two_rooms):
    a, _ = two_rooms
    body = view.fetch_state_from(conn)
    # Never listened: last_seen NULL, so not online just for having joined.
    assert not any(p["online"] for p in body["peers"])
    store = Store(conn)
    store.touch_last_seen({a["peer_id"]})
    online = {p["id"] for p in view.fetch_state_from(conn)["peers"] if p["online"]}
    assert online == {a["peer_id"]}
    peers = [{"last_seen": 1000.0}]
    view.mark_online(peers, now=1000.0 + view.ONLINE_WINDOW_SECONDS + 1)
    assert peers[0]["online"] is False


def test_handler_has_socket_timeout(view):
    assert view.Handler.timeout == 15


def _serve(view):
    import threading
    from http.server import ThreadingHTTPServer

    server = ThreadingHTTPServer(("127.0.0.1", 0), view.Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_address[1]}"


def _get(url):
    import urllib.error
    import urllib.request

    try:
        with urllib.request.urlopen(url, timeout=5) as r:
            return r.status, dict(r.headers), r.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), b""


def test_serves_the_react_build_and_its_assets(view, tmp_path, monkeypatch):
    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text("<!doctype html><div id=root></div>")
    (dist / "assets" / "index-abc123.js").write_text("console.log(1)")
    (tmp_path / "secret.txt").write_text("nope")
    monkeypatch.setattr(view, "WEB_DIST", dist)
    server, base = _serve(view)
    try:
        for path in ("/", "/room/01ABC"):
            status, headers, body = _get(base + path)
            assert status == 200 and b"id=root" in body
            assert headers["Cache-Control"] == "no-store"
        status, headers, body = _get(base + "/assets/index-abc123.js")
        assert status == 200 and body == b"console.log(1)"
        assert headers["Content-Type"] == "application/javascript"
        assert "immutable" in headers["Cache-Control"]
        # The next response must not inherit the asset's cache header.
        assert _get(base + "/")[1]["Cache-Control"] == "no-store"
        for bad in ("/assets/../secret.txt", "/assets/..%2fsecret.txt", "/assets/missing.js", "/assets/x.txt"):
            assert _get(base + bad)[0] == 404
    finally:
        server.shutdown()


def test_falls_back_to_plain_pages_without_a_build(view, tmp_path, monkeypatch):
    monkeypatch.setattr(view, "WEB_DIST", tmp_path / "none")
    server, base = _serve(view)
    try:
        status, _, body = _get(base + "/")
        assert status == 200 and body == view.INDEX_HTML.read_bytes()
        status, _, body = _get(base + "/room/01ABC")
        assert status == 200 and body == view.ROOM_HTML.read_bytes()
    finally:
        server.shutdown()
