#!/usr/bin/env python3
"""Read-only dashboard for the Handoff Hub relay's sqlite db.

Not part of the product (the spec explicitly scopes out a dashboard).
This is a dev convenience: a single stdlib-only HTTP server that reads
backend/relay.db directly and serves a static page showing current
pairings, peers, messages and questions. No writes, no auth needed --
token_hash is already hashed, nothing secret is exposed.
"""

import json
import os
import sqlite3
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

DB_PATH = os.environ.get("HH_DB_PATH", str(Path(__file__).resolve().parent.parent / "backend" / "relay.db"))
PORT = int(os.environ.get("HH_VIEW_PORT", "8788"))
# Where the browser should send admin actions (delete room / remove member):
# the relay's own HTTP API, a different origin from this viewer (different
# port, or in production no port at all) -- see /api/config below.
RELAY_URL = os.environ.get("HH_RELAY_URL", "http://localhost:8787")
INDEX_HTML = Path(__file__).resolve().parent / "index.html"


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
        if self.path == "/api/config":
            body = json.dumps({"relay_url": RELAY_URL}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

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
            body = INDEX_HTML.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        self.send_response(404)
        self.end_headers()


def run() -> None:
    print(f"Handoff Hub viewer: http://localhost:{PORT}  (reading {DB_PATH})")
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()


if __name__ == "__main__":
    run()
