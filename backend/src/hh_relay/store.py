import hashlib
import secrets
import sqlite3
import time
from collections.abc import Callable

from hh_relay.ids import new_pair_code, new_ulid, prefix_for
from hh_relay.schema import Role

PAIR_CODE_TTL_SECONDS = 600


class StoreError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


class Store:
    def __init__(self, db: sqlite3.Connection, now: Callable[[], float] = time.time):
        self.db = db
        self.now = now

    def create_pairing(self, name: str, role: Role) -> dict:
        pairing_id = new_ulid()
        peer_id = new_ulid()
        code = new_pair_code()
        token = secrets.token_urlsafe(32)
        prefix = prefix_for(name)
        now = self.now()
        with self.db:
            self.db.execute(
                "INSERT INTO pairings (id, status, created_at) VALUES (?, 'pending', ?)",
                (pairing_id, now),
            )
            self.db.execute(
                "INSERT INTO pair_codes (code, pairing_id, expires_at, used_at) VALUES (?, ?, ?, NULL)",
                (code, pairing_id, now + PAIR_CODE_TTL_SECONDS),
            )
            self.db.execute(
                "INSERT INTO peers (id, pairing_id, name, role, prefix, token_hash, mode, last_seen)"
                " VALUES (?, ?, ?, ?, ?, ?, 'manual', ?)",
                (peer_id, pairing_id, name, role, prefix, _hash_token(token), now),
            )
        return {
            "pairing_id": pairing_id,
            "code": code,
            "expires_at": now + PAIR_CODE_TTL_SECONDS,
            "peer_id": peer_id,
            "peer_token": token,
            "prefix": prefix,
        }

    def join_pairing(self, code: str, name: str, role: Role) -> dict:
        row = self.db.execute(
            "SELECT pairing_id FROM pair_codes WHERE code = ?", (code,)
        ).fetchone()
        if row is None:
            raise StoreError("code_not_found")
        pairing_id = row["pairing_id"]
        now = self.now()
        token = secrets.token_urlsafe(32)
        peer_id = new_ulid()
        with self.db:
            # Single UPDATE claims the code atomically: it only matches while unused and unexpired.
            claimed = self.db.execute(
                "UPDATE pair_codes SET used_at = ?"
                " WHERE code = ? AND used_at IS NULL AND expires_at > ?",
                (now, code, now),
            ).rowcount
            if claimed == 0:
                raise StoreError("code_expired_or_used")
            partner_row = self.db.execute(
                "SELECT id, name, role, prefix FROM peers WHERE pairing_id = ?", (pairing_id,)
            ).fetchone()
            prefix = prefix_for(name, partner_row["prefix"])
            self.db.execute(
                "INSERT INTO peers (id, pairing_id, name, role, prefix, token_hash, mode, last_seen)"
                " VALUES (?, ?, ?, ?, ?, ?, 'manual', ?)",
                (peer_id, pairing_id, name, role, prefix, _hash_token(token), now),
            )
            self.db.execute(
                "UPDATE pairings SET status = 'active' WHERE id = ?", (pairing_id,)
            )
        return {
            "pairing_id": pairing_id,
            "peer_id": peer_id,
            "peer_token": token,
            "prefix": prefix,
            "partner": dict(partner_row),
        }

    def authenticate(self, token: str) -> sqlite3.Row | None:
        return self.db.execute(
            "SELECT p.* FROM peers p JOIN pairings pa ON pa.id = p.pairing_id"
            " WHERE p.token_hash = ? AND pa.status != 'closed'",
            (_hash_token(token),),
        ).fetchone()

    def partner_of(self, peer_id: str) -> sqlite3.Row | None:
        return self.db.execute(
            "SELECT other.* FROM peers me"
            " JOIN pairings pa ON pa.id = me.pairing_id"
            " JOIN peers other ON other.pairing_id = me.pairing_id AND other.id != me.id"
            " WHERE me.id = ? AND pa.status = 'active'",
            (peer_id,),
        ).fetchone()

    def unpair(self, peer_id: str) -> None:
        with self.db:
            self.db.execute(
                "UPDATE pairings SET status = 'closed'"
                " WHERE id = (SELECT pairing_id FROM peers WHERE id = ?)",
                (peer_id,),
            )
