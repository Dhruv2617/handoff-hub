#!/usr/bin/env python3
"""Read-only dashboard for the Handoff Hub relay's sqlite db, plus a thin
admin proxy for the viewer's delete-room/exclude-member buttons.

Not part of the product (the spec explicitly scopes out a dashboard). The
dashboard itself does no writes -- token_hash is already hashed, nothing
secret is exposed by reading the db. The admin proxy below is the one
exception: it forwards DELETE requests to the relay's own admin routes,
attaching HH_ADMIN_TOKEN itself (read from this process's environment --
the same container as the relay, via backend/entrypoint.sh, so the same
Fly secret reaches both). The browser making that request never sees or
stores the token: it's a plain same-origin fetch with no header of its
own. That also means anyone who can load this page can now trigger those
deletes -- acceptable for a dev-only, not-publicly-linked viewer, but
worth knowing if that assumption changes.
"""

import hashlib
import json
import os
import sqlite3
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
SEND_TYPES = ("update", "handoff", "question")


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


def handle_send(pairing_id: str, payload: dict, conn, post_fn) -> tuple[int, dict]:
    """Core of POST /api/room/<id>/send: send a message as the member who owns
    the page's view token. Returns (status, body); no sockets of its own."""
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


def fetch_state() -> dict:
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        pairings = [dict(r) for r in conn.execute("SELECT * FROM pairings ORDER BY created_at DESC")]
        peers = [dict(r) for r in conn.execute("SELECT id, pairing_id, name, role, prefix, mode, last_seen, delivery FROM peers")]
        names = {p["id"]: p["name"] for p in peers}

        messages = [
            dict(r)
            for r in conn.execute(
                "SELECT msg_id, pairing_id, feature_id, from_peer, to_peer, seq, type, "
                "text, question_id, in_reply_to, status, created_at FROM messages "
                "ORDER BY created_at DESC LIMIT 200"
            )
        ]
        for m in messages:
            m["from_name"] = names.get(m["from_peer"], m["from_peer"])
            m["to_name"] = names.get(m["to_peer"], m["to_peer"])

        questions = [dict(r) for r in conn.execute("SELECT * FROM questions")]
        for q in questions:
            q["asked_by_name"] = names.get(q["asked_by"], q["asked_by"])

        return {"pairings": pairings, "peers": peers, "messages": messages, "questions": questions}
    finally:
        conn.close()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        if self.path == "/api/state":
            try:
                body = json.dumps(fetch_state()).encode()
                status = 200
            except sqlite3.OperationalError as exc:
                body = json.dumps({"error": str(exc)}).encode()
                status = 503
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        if self.path in ("/", "/index.html"):
            self._file_response(INDEX_HTML, "text/html")
            return
        path_only = self.path.split("?", 1)[0]
        if path_only == "/api/config":
            self._json_response(200, {"relay_url": PUBLIC_RELAY_URL})
            return
        parts = path_only.strip("/").split("/")
        if len(parts) == 4 and parts[:2] == ["api", "room"] and parts[3] == "whoami":
            query = urllib.parse.parse_qs(self.path.partition("?")[2])
            token = (query.get("as") or [""])[0]
            conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
            try:
                status, body = handle_whoami(parts[2], token, conn)
            except sqlite3.OperationalError as exc:
                status, body = 503, {"error": str(exc)}
            finally:
                conn.close()
            self._json_response(status, body)
            return
        if len(parts) == 2 and parts[0] == "room":
            self._file_response(ROOM_HTML, "text/html")
            return
        if path_only in STATIC_FILES:
            name, ctype = STATIC_FILES[path_only]
            self._file_response(HERE / name, ctype)
            return
        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        # /api/room/<pairing_id>/send -> relay POST /v1/rooms/<id>/peers/<peer>/send
        parts = self.path.split("?", 1)[0].strip("/").split("/")
        if len(parts) == 4 and parts[:2] == ["api", "room"] and parts[3] in ("send", "mode"):
            try:
                length = int(self.headers.get("Content-Length", "0"))
                payload = json.loads(self.rfile.read(length) or b"{}")
                if not isinstance(payload, dict):
                    raise ValueError("not an object")
            except ValueError:
                self._json_response(400, {"error": "schema_invalid"})
                return
            conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
            try:
                if parts[3] == "mode":
                    status, body = handle_set_mode(parts[2], payload, conn, put_json)
                else:
                    status, body = handle_send(parts[2], payload, conn, post_json)
            except sqlite3.OperationalError as exc:
                status, body = 503, {"error": str(exc)}
            finally:
                conn.close()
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
        parts = self.path.strip("/").split("/")
        if len(parts) == 4 and parts[:2] == ["api", "admin"] and parts[2] in ("pairings", "peers"):
            self._forward_admin_delete(parts[2], parts[3])
            return
        self.send_response(404)
        self.end_headers()

    def _forward_admin_delete(self, kind: str, resource_id: str) -> None:
        if not ADMIN_TOKEN:
            self._json_response(503, {"error": "admin_disabled"})
            return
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
