import sqlite3

SCHEMA = """
CREATE TABLE pairings (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    created_at REAL NOT NULL
);

CREATE TABLE pair_codes (
    code TEXT PRIMARY KEY,
    pairing_id TEXT NOT NULL,
    expires_at REAL NOT NULL,
    used_at REAL
);

CREATE TABLE peers (
    id TEXT PRIMARY KEY,
    pairing_id TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    prefix TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'manual',
    last_seen REAL,
    delivery TEXT NOT NULL DEFAULT 'unknown',
    view_token_hash TEXT
);

CREATE TABLE messages (
    msg_id TEXT PRIMARY KEY,
    pairing_id TEXT NOT NULL,
    feature_id TEXT NOT NULL,
    from_peer TEXT NOT NULL,
    to_peer TEXT NOT NULL,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    text TEXT NOT NULL,
    question_id TEXT,
    in_reply_to TEXT,
    ref_msg_id TEXT,
    wait INTEGER,
    supersedes TEXT,
    client_msg_id TEXT NOT NULL,
    status TEXT NOT NULL,
    reason TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(from_peer, client_msg_id)
);

CREATE TABLE questions (
    pairing_id TEXT NOT NULL,
    question_id TEXT NOT NULL,
    feature_id TEXT NOT NULL,
    asked_by TEXT NOT NULL,
    msg_id TEXT NOT NULL,
    status TEXT NOT NULL,
    answer_msg_id TEXT,
    PRIMARY KEY(pairing_id, question_id)
);

CREATE TABLE features (
    pairing_id TEXT NOT NULL,
    feature_id TEXT NOT NULL,
    done_by TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY(pairing_id, feature_id)
);
"""


def open_db(path: str) -> sqlite3.Connection:
    """Open a SQLite connection with Row access and create the schema if missing."""
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    exists = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pairings'"
    ).fetchone()
    if exists is None:
        conn.executescript(SCHEMA)
    else:
        _migrate(conn)
    return conn


def _migrate(conn: sqlite3.Connection) -> None:
    """Additive, idempotent migrations for a pre-existing db file (e.g. the
    already-deployed Fly.io volume), which skips SCHEMA entirely above."""
    columns = {row["name"] for row in conn.execute("PRAGMA table_info(peers)")}
    if "delivery" not in columns:
        with conn:
            conn.execute("ALTER TABLE peers ADD COLUMN delivery TEXT NOT NULL DEFAULT 'unknown'")
    if "view_token_hash" not in columns:
        with conn:
            conn.execute("ALTER TABLE peers ADD COLUMN view_token_hash TEXT")
