#!/usr/bin/env python3
"""Read-only dashboard for the Handoff Hub relay's sqlite db, plus a thin
admin proxy for the viewer's delete-room/exclude-member buttons.

Not part of the product (the spec explicitly scopes out a dashboard). The
dashboard itself does no writes -- token_hash is already hashed, nothing
secret is exposed by reading the db. The admin proxy below is the one
exception: it forwards DELETE requests to the relay's own admin routes,
attaching HH_ADMIN_TOKEN itself (read from this process's environment --
the same container as the relay, via backend/entrypoint.sh, so the same
Fly secret reaches both).

The global dump (/api/state) and the admin proxy are open by the operator's
choice: no login. The admin proxy refuses only when HH_ADMIN_TOKEN is unset
(there is then nothing to forward with). A room page is
authorised by that room's view token (X-View-Token header, or the legacy
?as= query) and only ever sees its own room.
"""

import hashlib
import json
import os
import re
import sqlite3
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

DB_PATH = os.environ.get("HH_DB_PATH", str(Path(__file__).resolve().parent.parent / "backend" / "relay.db"))
PORT = int(os.environ.get("HH_VIEW_PORT", "8788"))
RELAY_URL = os.environ.get("HH_RELAY_URL", "http://localhost:8787")
ADMIN_TOKEN = os.environ.get("HH_ADMIN_TOKEN")
# The relay URL the *browser* should use for the room's live SSE stream. The
# server-side RELAY_URL may be an internal address (localhost inside the
# container); the public one is what a visitor's browser can actually reach.
PUBLIC_RELAY_URL = os.environ.get("HH_PUBLIC_RELAY_URL", RELAY_URL)
HERE = Path(__file__).resolve().parent
INDEX_HTML = HERE / "index.html"
ROOM_HTML = HERE / "room.html"
STATIC_FILES = {"/room-logic.js": ("room-logic.js", "application/javascript")}
# The React app (frontend/web), built by `npm run build`. When it is present it
# replaces index.html/room.html; without a build the plain pages above serve.
WEB_DIST = HERE / "web" / "dist"
ASSET_RE = re.compile(r"^/assets/([A-Za-z0-9_.-]{1,128})$")
ASSET_TYPES = {
    ".js": "application/javascript",
    ".css": "text/css",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".svg": "image/svg+xml",
    ".png": "image/png",
}


def web_build() -> Path | None:
    """The built React app's index.html, or None when there is no build."""
    index = WEB_DIST / "index.html"
    return index if index.is_file() else None
SEND_TYPES = ("update", "handoff", "question")
MAX_BODY = 65536
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def parse_content_length(raw: str | None) -> int | None:
    """Content-Length clamped to 0..MAX_BODY, or None when invalid/negative."""
    if raw is None:
        return 0
    try:
        length = int(raw)
    except ValueError:
        return None
    if length < 0:
        return None
    return min(length, MAX_BODY)


def resolve_view_token(conn, pairing_id: str, view_token: str) -> dict | None:
    """Map a room-page view token to the peer it speaks as, or None.

    The token must belong to *this* pairing: a valid token from another room
    resolves to nothing.
    """
    if not view_token:
        return None
    digest = hashlib.sha256(view_token.encode()).hexdigest()
    row = conn.execute(
        "SELECT id, name FROM peers WHERE view_token_hash = ? AND pairing_id = ?",
        (digest, pairing_id),
    ).fetchone()
    if row is None:
        return None
    return {"peer_id": row[0], "name": row[1]}


def handle_whoami(pairing_id: str, view_token: str, conn) -> tuple[int, dict]:
    """Who does this room page speak as? Lets the page highlight the 'you' seat
    and decide whether to show the compose bar (no/invalid token = spectator)."""
    peer = resolve_view_token(conn, pairing_id, view_token)
    if peer is None:
        return 403, {"error": "bad_view_token"}
    row = conn.execute("SELECT mode FROM peers WHERE id = ?", (peer["peer_id"],)).fetchone()
    return 200, {**peer, "mode": row[0] if row else "manual"}


def post_json(url: str, headers: dict, body: dict, method: str = "POST") -> tuple[int, dict]:
    """Send JSON, returning (status, parsed body) for any HTTP status."""
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode(),
        method=method,
        headers={"Content-Type": "application/json", **headers},
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as exc:
        try:
            return exc.code, json.loads(exc.read() or b"{}")
        except ValueError:
            return exc.code, {"error": "relay_rejected"}
    except urllib.error.URLError as exc:
        return 502, {"error": "relay_unreachable", "detail": str(exc.reason)}
    except (OSError, ValueError) as exc:
        # Read timeouts and dropped connections are not URLErrors, and a 2xx
        # body may not be JSON: answer instead of killing the handler thread.
        # The relay may have stored a send that timed out, so say so.
        return 504, {"error": "relay_timeout", "detail": f"{type(exc).__name__}; it may still have been delivered"}


def handle_send(pairing_id: str, payload: dict, conn, post_fn) -> tuple[int, dict]:
    """Core of POST /api/room/<id>/send: send a message as the member who owns
    the page's view token. Returns (status, body); no sockets of its own."""
    if not ID_RE.match(pairing_id):
        return 400, {"error": "bad_id"}
    peer = resolve_view_token(conn, pairing_id, str(payload.get("as", "")))
    if peer is None:
        return 403, {"error": "bad_view_token"}
    if not ADMIN_TOKEN:
        return 503, {"error": "admin_disabled"}
    msg_type = payload.get("type") or "update"
    if msg_type not in SEND_TYPES:
        return 400, {"error": "bad_type"}
    body = {
        "type": msg_type,
        "feature_id": "room",
        "text": payload.get("text", ""),
        "client_msg_id": uuid.uuid4().hex,
    }
    to = payload.get("to")
    if to and to != "*":
        body["to"] = to
    url = f"{RELAY_URL}/v1/rooms/{pairing_id}/peers/{peer['peer_id']}/send"
    return post_fn(url, {"X-Admin-Token": ADMIN_TOKEN}, body)


def put_json(url: str, headers: dict, body: dict) -> tuple[int, dict]:
    return post_json(url, headers, body, method="PUT")


def handle_set_mode(pairing_id: str, payload: dict, conn, put_fn) -> tuple[int, dict]:
    """Core of POST /api/room/<id>/mode: switch the page owner between manual
    (ask before acting) and auto (accept immediately). The relay stores it and
    the member's connector reads it back."""
    if not ID_RE.match(pairing_id):
        return 400, {"error": "bad_id"}
    peer = resolve_view_token(conn, pairing_id, str(payload.get("as", "")))
    if peer is None:
        return 403, {"error": "bad_view_token"}
    if not ADMIN_TOKEN:
        return 503, {"error": "admin_disabled"}
    mode = payload.get("mode")
    if mode not in ("auto", "manual"):
        return 400, {"error": "bad_mode"}
    url = f"{RELAY_URL}/v1/rooms/{pairing_id}/peers/{peer['peer_id']}/mode"
    status, body = put_fn(url, {"X-Admin-Token": ADMIN_TOKEN}, {"mode": mode})
    # The relay answers 204 (no body); a 204 must not carry one, so report 200.
    return (200, {"mode": mode}) if status == 204 else (status, body)


# The relay stamps last_seen every 20 s (app.PRESENCE_INTERVAL) for members
# who are listening: two missed stamps plus slack means they stopped.
# index.html and room.html use the same window (they read p.online from here).
ONLINE_WINDOW_SECONDS = 45


def mark_online(peers: list[dict], now: float | None = None) -> None:
    now = time.time() if now is None else now
    for p in peers:
        p["online"] = bool(p["last_seen"]) and now - float(p["last_seen"]) < ONLINE_WINDOW_SECONDS
        # How a listening member gets messages: 'channel' (instant push) or
        # 'hook' (Stop-hook long-poll); None when not listening.
        via = p.get("delivery")
        p["listening"] = (via if via in ("channel", "hook") else "hook") if p["online"] else None


def fetch_room_state(conn, pairing_id: str) -> dict:
    """Everything one room page needs, scoped to that single room."""
    conn.row_factory = sqlite3.Row
    peers = [
        dict(r)
        for r in conn.execute(
            "SELECT id, pairing_id, name, role, prefix, mode, last_seen, delivery FROM peers"
            " WHERE pairing_id = ? ORDER BY rowid",
            (pairing_id,),
        )
    ]
    names = {p["id"]: p["name"] for p in peers}
    messages = [
        dict(r)
        for r in conn.execute(
            "SELECT msg_id, pairing_id, feature_id, from_peer, to_peer, seq, type, "
            "text, question_id, in_reply_to, status, created_at FROM messages "
            "WHERE pairing_id = ? ORDER BY seq DESC LIMIT 200",
            (pairing_id,),
        )
    ]
    for m in messages:
        m["from_name"] = names.get(m["from_peer"], m["from_peer"])
        m["to_name"] = names.get(m["to_peer"], m["to_peer"])
    mark_online(peers)
    return {"peers": peers, "messages": messages}


def handle_room_state(pairing_id: str, view_token: str, conn) -> tuple[int, dict]:
    if resolve_view_token(conn, pairing_id, view_token) is None:
        return 403, {"error": "bad_view_token"}
    return 200, fetch_room_state(conn, pairing_id)


def fetch_state_from(conn) -> dict:
    """The open dashboard's data: rooms and members only. It is served to
    anyone, so no message text or question content is included (index.html
    renders neither); room pages fetch their own room with a view token."""
    conn.row_factory = sqlite3.Row
    pairings = [
        dict(r)
        for r in conn.execute(
            "SELECT p.id AS id, p.status AS status, p.created_at AS created_at,"
            " (SELECT COUNT(*) FROM messages m WHERE m.pairing_id = p.id) AS message_count,"
            " (SELECT MAX(created_at) FROM messages m WHERE m.pairing_id = p.id) AS last_activity"
            " FROM pairings p ORDER BY p.created_at DESC"
        )
    ]
    peers = [
        dict(r)
        for r in conn.execute(
            "SELECT id, pairing_id, name, role, prefix, mode, last_seen, delivery FROM peers ORDER BY rowid"
        )
    ]
    mark_online(peers)
    return {"pairings": pairings, "peers": peers}


def fetch_state() -> dict:
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
    try:
        return fetch_state_from(conn)
    finally:
        conn.close()


class Handler(BaseHTTPRequestHandler):
    # Socket timeout per request: a client that declares a Content-Length and
    # sends fewer bytes would otherwise hold a server thread forever.
    timeout = 15

    def log_message(self, fmt, *args):
        pass

    # Set per response; hashed build assets can be cached for good.
    cache_control = "no-store"

    def end_headers(self):
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cache-Control", self.cache_control)
        self.cache_control = "no-store"
        super().end_headers()

    def _view_token(self, query: str = "") -> str:
        header = self.headers.get("X-View-Token")
        if header:
            return header
        return (urllib.parse.parse_qs(query).get("as") or [""])[0]

    def _with_conn(self, fn) -> tuple[int, dict]:
        try:
            conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
        except sqlite3.Error as exc:  # e.g. the database file does not exist yet
            return 503, {"error": str(exc)}
        try:
            return fn(conn)
        except sqlite3.Error as exc:
            return 503, {"error": str(exc)}
        finally:
            conn.close()

    def do_GET(self):
        path_only, _, query = self.path.partition("?")
        if path_only == "/api/state":
            try:
                self._json_response(200, fetch_state())
            except sqlite3.Error as exc:
                self._json_response(503, {"error": str(exc)})
            return

        if path_only in ("/", "/index.html"):
            self._file_response(web_build() or INDEX_HTML, "text/html")
            return
        asset = ASSET_RE.match(path_only)
        if asset and ".." not in asset.group(1):
            ctype = ASSET_TYPES.get(Path(asset.group(1)).suffix)
            target = WEB_DIST / "assets" / asset.group(1)
            if ctype and target.is_file():
                self.cache_control = "public, max-age=31536000, immutable"
                self._file_response(target, ctype)
                return
        if path_only == "/api/config":
            self._json_response(200, {"relay_url": PUBLIC_RELAY_URL})
            return
        parts = path_only.strip("/").split("/")
        if len(parts) == 4 and parts[:2] == ["api", "room"] and parts[3] in ("whoami", "state"):
            if not ID_RE.match(parts[2]):
                self._json_response(400, {"error": "bad_id"})
                return
            token = self._view_token(query)
            handler = handle_whoami if parts[3] == "whoami" else handle_room_state
            status, body = self._with_conn(lambda conn: handler(parts[2], token, conn))
            self._json_response(status, body)
            return
        if len(parts) == 2 and parts[0] == "room":
            self._file_response(web_build() or ROOM_HTML, "text/html")
            return
        if path_only in STATIC_FILES:
            name, ctype = STATIC_FILES[path_only]
            self._file_response(HERE / name, ctype)
            return
        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        # /api/room/<pairing_id>/send -> relay POST /v1/rooms/<id>/peers/<peer>/send
        path_only, _, query = self.path.partition("?")
        parts = path_only.strip("/").split("/")
        if len(parts) == 4 and parts[:2] == ["api", "room"] and parts[3] in ("send", "mode"):
            if not ID_RE.match(parts[2]):
                self._json_response(400, {"error": "bad_id"})
                return
            length = parse_content_length(self.headers.get("Content-Length"))
            if length is None:
                self._json_response(400, {"error": "bad_content_length"})
                return
            try:
                payload = json.loads(self.rfile.read(length) or b"{}")
                if not isinstance(payload, dict):
                    raise ValueError("not an object")
            except ValueError:
                self._json_response(400, {"error": "schema_invalid"})
                return
            token = self._view_token(query)
            if token:
                payload["as"] = token
            handler, relay_fn = (
                (handle_set_mode, put_json) if parts[3] == "mode" else (handle_send, post_json)
            )
            status, body = self._with_conn(lambda conn: handler(parts[2], payload, conn, relay_fn))
            self._json_response(status, body)
            return
        self.send_response(404)
        self.end_headers()

    def _file_response(self, path: Path, content_type: str) -> None:
        if not path.exists():
            self.send_response(404)
            self.end_headers()
            return
        body = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_DELETE(self):
        # /api/admin/pairings/<id> -> relay DELETE /v1/admin/pairings/<id>
        # /api/admin/peers/<id>    -> relay DELETE /v1/admin/peers/<id>
        parts = self.path.split("?", 1)[0].strip("/").split("/")
        if len(parts) == 4 and parts[:2] == ["api", "admin"] and parts[2] in ("pairings", "peers"):
            if not ADMIN_TOKEN:
                self._json_response(503, {"error": "admin_disabled"})
                return
            if not ID_RE.match(parts[3]):
                self._json_response(400, {"error": "bad_id"})
                return
            self._forward_admin_delete(parts[2], parts[3])
            return
        self.send_response(404)
        self.end_headers()

    def _forward_admin_delete(self, kind: str, resource_id: str) -> None:
        url = f"{RELAY_URL}/v1/admin/{kind}/{resource_id}"
        req = urllib.request.Request(url, method="DELETE", headers={"X-Admin-Token": ADMIN_TOKEN})
        try:
            with urllib.request.urlopen(req, timeout=10):
                self.send_response(204)
                self.end_headers()
        except urllib.error.HTTPError as exc:
            self._json_response(exc.code, {"error": "relay_rejected", "status": exc.code})
        except urllib.error.URLError as exc:
            self._json_response(502, {"error": "relay_unreachable", "detail": str(exc.reason)})
        except OSError as exc:  # read timeout / dropped connection
            self._json_response(504, {"error": "relay_timeout", "detail": type(exc).__name__})

    def _json_response(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def run() -> None:
    print(f"Handoff Hub viewer: http://localhost:{PORT}  (reading {DB_PATH})")
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()


if __name__ == "__main__":
    run()
