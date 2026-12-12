import hashlib
import json
import secrets
import sqlite3
import time
from collections.abc import Callable
from datetime import datetime, timezone
from typing import Literal

from hh_relay.ids import new_pair_code, new_ulid, prefix_for, question_id as make_question_id
from hh_relay.schema import BROADCAST, Message, Role, SendInput

PAIR_CODE_TTL_SECONDS = 86400
CLOSED_MARK = "__closed__"  # sentinel in features.done_by: feature finished


class StoreError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _row_to_message(row: sqlite3.Row) -> Message:
    return Message(
        msg_id=row["msg_id"],
        pairing_id=row["pairing_id"],
        from_peer=row["from_peer"],
        to_peer=row["to_peer"],
        feature_id=row["feature_id"],
        type=row["type"],
        text=row["text"],
        seq=row["seq"],
        question_id=row["question_id"],
        in_reply_to=row["in_reply_to"],
        ref_msg_id=row["ref_msg_id"],
        wait=bool(row["wait"]) if row["wait"] is not None else None,
        supersedes=row["supersedes"],
        status=row["status"],
        created_at=row["created_at"],
    )


class Store:
    def __init__(self, db: sqlite3.Connection, now: Callable[[], float] = time.time):
        self.db = db
        self.now = now

    def create_pairing(self, name: str, role: Role) -> dict:
        pairing_id = new_ulid()
        peer_id = new_ulid()
        code = new_pair_code()
        token = secrets.token_urlsafe(32)
        view_token = secrets.token_urlsafe(24)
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
            # last_seen stays NULL until the relay sees this member listening
            # (touch_last_seen), so a member who never connects is not shown online.
            self.db.execute(
                "INSERT INTO peers (id, pairing_id, name, role, prefix, token_hash, view_token_hash, mode, last_seen)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', NULL)",
                (peer_id, pairing_id, name, role, prefix, _hash_token(token), _hash_token(view_token)),
            )
        return {
            "pairing_id": pairing_id,
            "code": code,
            "expires_at": now + PAIR_CODE_TTL_SECONDS,
            "peer_id": peer_id,
            "peer_token": token,
            "view_token": view_token,
            "prefix": prefix,
        }

    def join_pairing(self, code: str, name: str, role: Role) -> dict:
        # Codes are generated upper-case (ids.PAIR_CODE_ALPHABET); accept them
        # as typed, in any case and with stray surrounding whitespace.
        code = code.strip().upper()
        row = self.db.execute(
            "SELECT pc.pairing_id AS pairing_id, pc.expires_at AS expires_at, pa.status AS status"
            " FROM pair_codes pc JOIN pairings pa ON pa.id = pc.pairing_id WHERE pc.code = ?",
            (code,),
        ).fetchone()
        if row is None:
            raise StoreError("code_not_found")
        pairing_id = row["pairing_id"]
        # The code stays valid for any number of joins until it expires or the
        # room is closed (it is no longer consumed by the first join).
        if row["status"] == "closed":
            raise StoreError("code_expired_or_used")
        token = secrets.token_urlsafe(32)
        view_token = secrets.token_urlsafe(24)
        peer_id = new_ulid()
        with self.db:
            others = [
                dict(r)
                for r in self.db.execute(
                    "SELECT id, name, role, prefix FROM peers WHERE pairing_id = ? ORDER BY rowid",
                    (pairing_id,),
                )
            ]
            # Members are told apart by name on the room page, so a name that is
            # already taken in this room gets a number ("Amber Fox 2").
            taken = {o["name"].lower() for o in others}
            if name.lower() in taken:
                n = 2
                while f"{name} {n}".lower() in taken:
                    n += 1
                name = f"{name} {n}"
            prefix = prefix_for(name, *[o["prefix"] for o in others])
            # last_seen stays NULL until the relay sees this member listening
            # (touch_last_seen), so a member who never connects is not shown online.
            self.db.execute(
                "INSERT INTO peers (id, pairing_id, name, role, prefix, token_hash, view_token_hash, mode, last_seen)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', NULL)",
                (peer_id, pairing_id, name, role, prefix, _hash_token(token), _hash_token(view_token)),
            )
            self.db.execute(
                "UPDATE pairings SET status = 'active' WHERE id = ?", (pairing_id,)
            )
            last_seq = self.db.execute(
                "SELECT COALESCE(MAX(seq), 0) AS m FROM messages WHERE pairing_id = ?",
                (pairing_id,),
            ).fetchone()["m"]
        return {
            "pairing_id": pairing_id,
            "last_seq": last_seq,
            "peer_id": peer_id,
            "peer_token": token,
            "view_token": view_token,
            "prefix": prefix,
            "peers": others,
            "partner": others[0] if others else None,
        }

    def peers_of(self, pairing_id: str) -> list[sqlite3.Row]:
        return self.db.execute(
            "SELECT * FROM peers WHERE pairing_id = ? ORDER BY rowid", (pairing_id,)
        ).fetchall()

    def member_count(self, pairing_id: str) -> int:
        return self.db.execute(
            "SELECT COUNT(*) FROM peers WHERE pairing_id = ?", (pairing_id,)
        ).fetchone()[0]

    def others_of(self, peer_id: str) -> list[sqlite3.Row]:
        """Every other member of peer_id's room, but only while the room is
        'active' (a 'pending' or 'closed' room has no live counterparts)."""
        return self.db.execute(
            "SELECT other.* FROM peers me"
            " JOIN pairings pa ON pa.id = me.pairing_id"
            " JOIN peers other ON other.pairing_id = me.pairing_id AND other.id != me.id"
            " WHERE me.id = ? AND pa.status = 'active' ORDER BY other.rowid",
            (peer_id,),
        ).fetchall()

    def peer_by_view_token(self, view_token: str) -> sqlite3.Row | None:
        return self.db.execute(
            "SELECT * FROM peers WHERE view_token_hash = ?", (_hash_token(view_token),)
        ).fetchone()

    def authenticate(self, token: str) -> sqlite3.Row | None:
        return self.db.execute(
            "SELECT p.* FROM peers p JOIN pairings pa ON pa.id = p.pairing_id"
            " WHERE p.token_hash = ? AND pa.status != 'closed'",
            (_hash_token(token),),
        ).fetchone()

    def authenticate_read(self, token: str) -> sqlite3.Row | None:
        """Like authenticate, but also accepts a member of a closed room whose
        peer row still exists (its partner left, it did not). Only for the
        read routes and acks: it lets that member collect messages sent just
        before the room closed. A member who left itself has no row and is
        refused."""
        return self.db.execute(
            "SELECT p.*, pa.status AS pairing_status FROM peers p JOIN pairings pa ON pa.id = p.pairing_id"
            " WHERE p.token_hash = ?",
            (_hash_token(token),),
        ).fetchone()

    def pairing_status_for_peer(self, peer_id: str) -> str | None:
        """The pairing's status ('pending'/'active'/'closed') for peer_id's own
        pairing, or None if peer_id is unknown. Distinct from partner_of: a
        'pending' pairing has no partner yet but is not closed/unpaired --
        callers must not conflate "no partner" with "closed"."""
        row = self.db.execute(
            "SELECT pa.status AS status FROM peers me"
            " JOIN pairings pa ON pa.id = me.pairing_id"
            " WHERE me.id = ?",
            (peer_id,),
        ).fetchone()
        return row["status"] if row is not None else None

    def unpair(self, peer_id: str) -> list[Message]:
        """Remove just this peer from its room. With fewer than 2 members left
        the room is closed (so a 2-person room still ends for the other side);
        otherwise it stays active for everyone else. Returns the 'rejected'
        messages sent to askers whose direct questions to this peer are now
        unanswerable (the caller notifies them)."""
        with self.db:
            row = self.db.execute("SELECT pairing_id FROM peers WHERE id = ?", (peer_id,)).fetchone()
            if row is None:
                return []
            pairing_id = row["pairing_id"]
            self._withdraw_questions(peer_id)
            released = self._release_questions_to(peer_id)
            self.db.execute("DELETE FROM peers WHERE id = ?", (peer_id,))
            remaining = self.db.execute(
                "SELECT COUNT(*) AS n FROM peers WHERE pairing_id = ?", (pairing_id,)
            ).fetchone()["n"]
            if remaining < 2:
                self.db.execute("UPDATE pairings SET status = 'closed' WHERE id = ?", (pairing_id,))
        return released

    def _release_questions_to(self, peer_id: str) -> list[Message]:
        """Open questions addressed directly to peer_id can never be answered
        once peer_id leaves: mark them withdrawn and send each asker a
        'rejected' message (in_reply_to = question_id, ref_msg_id = the
        question's msg_id, the shape set_status uses) so its wait resolves.
        Runs inside the caller's transaction, before peer_id's row is deleted."""
        me = self.db.execute("SELECT name FROM peers WHERE id = ?", (peer_id,)).fetchone()
        name = me["name"] if me is not None else "The recipient"
        rows = self.db.execute(
            "SELECT q.*, qm.from_peer AS asker FROM questions q JOIN messages qm ON qm.msg_id = q.msg_id"
            " WHERE qm.to_peer = ? AND q.status = 'open'",
            (peer_id,),
        ).fetchall()
        out: list[Message] = []
        for q in rows:
            self.db.execute(
                "UPDATE questions SET status = 'withdrawn' WHERE pairing_id = ? AND question_id = ?",
                (q["pairing_id"], q["question_id"]),
            )
            new_id = new_ulid()
            self.db.execute(
                "INSERT INTO messages (msg_id, pairing_id, feature_id, from_peer, to_peer, seq, type, text,"
                " question_id, in_reply_to, ref_msg_id, wait, supersedes, client_msg_id, status, reason, created_at)"
                " VALUES (?, ?, ?, ?, ?, ?, 'rejected', ?, NULL, ?, ?, NULL, NULL, ?, 'delivered', NULL, ?)",
                (
                    new_id,
                    q["pairing_id"],
                    q["feature_id"],
                    peer_id,
                    q["asker"],
                    self._next_seq(q["pairing_id"]),
                    f"{name} left the room before answering {q['question_id']}",
                    q["question_id"],
                    q["msg_id"],
                    new_ulid(),
                    self._now_iso(),
                ),
            )
            out.append(
                _row_to_message(self.db.execute("SELECT * FROM messages WHERE msg_id = ?", (new_id,)).fetchone())
            )
        return out

    def _withdraw_questions(self, peer_id: str) -> None:
        """A member who leaves can no longer receive answers: mark their open
        questions withdrawn so a reply is refused with a clear asker_left
        instead of being stored for nobody."""
        self.db.execute(
            "UPDATE questions SET status = 'withdrawn' WHERE asked_by = ? AND status = 'open'",
            (peer_id,),
        )

    def admin_delete_pairing(self, pairing_id: str) -> bool:
        """Permanently delete a pairing and everything under it (messages,
        questions, features, pair codes, peers). Unlike unpair() -- which
        just marks a pairing closed, keeping history -- this is for an
        operator cleaning up stray/test data from the viewer. Returns False
        if the pairing didn't exist."""
        with self.db:
            existed = self.db.execute("SELECT 1 FROM pairings WHERE id = ?", (pairing_id,)).fetchone()
            if existed is None:
                return False
            self.db.execute("DELETE FROM messages WHERE pairing_id = ?", (pairing_id,))
            self.db.execute("DELETE FROM questions WHERE pairing_id = ?", (pairing_id,))
            self.db.execute("DELETE FROM features WHERE pairing_id = ?", (pairing_id,))
            self.db.execute("DELETE FROM pair_codes WHERE pairing_id = ?", (pairing_id,))
            self.db.execute("DELETE FROM peers WHERE pairing_id = ?", (pairing_id,))
            self.db.execute("DELETE FROM pairings WHERE id = ?", (pairing_id,))
            return True

    def admin_remove_peer(self, peer_id: str) -> list[Message] | None:
        """Remove one peer from its pairing ('exclude a member'): that
        peer's token stops authenticating immediately. If no peers remain
        in the pairing afterward, delete the whole pairing too; with one
        left the room closes, exactly as when a member unpairs (pair codes
        never expire, so reopening it would let the old code in forever).
        Returns None if the peer didn't exist, else the 'rejected' messages
        sent to askers of questions addressed to the removed peer."""
        with self.db:
            row = self.db.execute("SELECT pairing_id FROM peers WHERE id = ?", (peer_id,)).fetchone()
            if row is None:
                return None
            pairing_id = row["pairing_id"]
            self._withdraw_questions(peer_id)
            released = self._release_questions_to(peer_id)
            self.db.execute("DELETE FROM peers WHERE id = ?", (peer_id,))
            remaining = self.db.execute(
                "SELECT COUNT(*) AS n FROM peers WHERE pairing_id = ?", (pairing_id,)
            ).fetchone()["n"]
        if remaining == 0:
            self.admin_delete_pairing(pairing_id)
        elif remaining == 1:
            with self.db:
                self.db.execute("UPDATE pairings SET status = 'closed' WHERE id = ?", (pairing_id,))
        return released

    def touch_last_seen(self, peers: "set[str] | dict[str, str]") -> None:
        """Record that these peers are listening now (read by the viewer).
        A dict maps each peer to how it listens ('channel' or 'hook'), kept in
        the delivery column; a plain set only refreshes last_seen."""
        if not peers:
            return
        now = self.now()
        with self.db:
            if isinstance(peers, dict):
                self.db.executemany(
                    "UPDATE peers SET last_seen = ?, delivery = ? WHERE id = ?",
                    [(now, via, pid) for pid, via in peers.items()],
                )
            else:
                self.db.executemany(
                    "UPDATE peers SET last_seen = ? WHERE id = ?", [(now, pid) for pid in peers]
                )

    def pairing_id_of_peer(self, peer_id: str) -> str | None:
        row = self.db.execute("SELECT pairing_id FROM peers WHERE id = ?", (peer_id,)).fetchone()
        return row["pairing_id"] if row is not None else None

    def pairing_status(self, pairing_id: str) -> str | None:
        row = self.db.execute("SELECT status FROM pairings WHERE id = ?", (pairing_id,)).fetchone()
        return row["status"] if row is not None else None

    def purge_closed(self, retention_days: float) -> list[tuple[str, list[str]]]:
        """Delete closed rooms, and rooms nobody ever joined (pending), with
        everything under them, whose last activity is older than retention_days, plus pair codes orphaned by a deleted
        room. Returns (room id, member ids) for each room deleted, so the
        caller can close their streams."""
        cutoff = self.now() - retention_days * 86400
        stale = []
        for row in self.db.execute(
            "SELECT p.id AS id, p.created_at AS created_at,"
            " (SELECT MAX(created_at) FROM messages m WHERE m.pairing_id = p.id) AS last_msg"
            " FROM pairings p WHERE p.status IN ('closed', 'pending')"
        ).fetchall():
            last = row["created_at"]
            if row["last_msg"]:
                last = max(last, datetime.fromisoformat(row["last_msg"]).timestamp())
            if last < cutoff:
                stale.append(row["id"])
        deleted: list[tuple[str, list[str]]] = []
        for pairing_id in stale:
            members = [p["id"] for p in self.peers_of(pairing_id)]
            if self.admin_delete_pairing(pairing_id):
                deleted.append((pairing_id, members))
        with self.db:
            self.db.execute(
                "DELETE FROM pair_codes WHERE pairing_id NOT IN (SELECT id FROM pairings)"
            )
        return deleted

    def _now_iso(self) -> str:
        return datetime.fromtimestamp(self.now(), tz=timezone.utc).isoformat()

    def _next_seq(self, pairing_id: str) -> int:
        # One counter per room (not per sender): every reader's cursor is then a
        # single number that cannot skip or repeat another sender's messages.
        row = self.db.execute(
            "SELECT COALESCE(MAX(seq), 0) AS m FROM messages WHERE pairing_id = ?",
            (pairing_id,),
        ).fetchone()
        return row["m"] + 1

    def peek_duplicate(self, from_peer: str, client_msg_id: str) -> Message | None:
        """Return the already-stored message for (from_peer, client_msg_id), if
        any, without inserting anything. Used by callers (the rate limiter in
        particular) that need to know *before* calling send() whether this
        call is a genuinely new send or an idempotent retry."""
        row = self.db.execute(
            "SELECT * FROM messages WHERE from_peer = ? AND client_msg_id = ?",
            (from_peer, client_msg_id),
        ).fetchone()
        return _row_to_message(row) if row is not None else None

    def send(self, from_peer: str, input: SendInput) -> Message:
        try:
            return self._send(from_peer, input)
        except sqlite3.IntegrityError:
            # A genuine constraint violation that slipped past our own checks
            # (e.g. a question_id/prefix collision -- see ids.prefix_for) must
            # become a clean 409, never an unhandled 500.
            raise StoreError("conflict")

    def _send(self, from_peer: str, input: SendInput) -> Message:
        with self.db:
            me = self.db.execute(
                "SELECT me.*, pa.status AS pairing_status FROM peers me"
                " JOIN pairings pa ON pa.id = me.pairing_id"
                " WHERE me.id = ?",
                (from_peer,),
            ).fetchone()
            if me is None:
                raise StoreError("not_paired")
            # An idempotent retry returns the stored message before any other
            # check: if the room changed since (a recipient left), the first
            # attempt still landed and must not be reported as failed.
            existing = self.db.execute(
                "SELECT * FROM messages WHERE from_peer = ? AND client_msg_id = ?",
                (from_peer, input.client_msg_id),
            ).fetchone()
            if existing is not None:
                return _row_to_message(existing)
            if me["pairing_status"] != "active":
                raise StoreError("not_paired")
            pairing_id = me["pairing_id"]
            roster = [
                r["id"]
                for r in self.db.execute("SELECT id FROM peers WHERE pairing_id = ?", (pairing_id,))
            ]
            others = [pid for pid in roster if pid != from_peer]
            if not others:
                raise StoreError("not_paired")
            if input.to is None:
                to_peer = BROADCAST
            elif input.to in others:
                to_peer = input.to
            else:
                raise StoreError("unknown_recipient")


            msg_id = new_ulid()
            question_id_value: str | None = None
            answered_question_id: str | None = None
            # A reply belongs to its question's feature, whatever feature the
            # replier is on now (theirs may be closed while the question is not).
            feature_id = input.feature_id

            if input.type == "reply":
                qrow = self.db.execute(
                    "SELECT q.*, qm.to_peer AS q_to FROM questions q JOIN messages qm ON qm.msg_id = q.msg_id"
                    " WHERE q.pairing_id = ? AND q.question_id = ? AND q.asked_by != ?"
                    " AND qm.to_peer IN (?, ?)",
                    (pairing_id, input.in_reply_to, from_peer, BROADCAST, from_peer),
                ).fetchone()
                if qrow is not None:
                    if qrow["status"] == "withdrawn" or qrow["asked_by"] not in roster:
                        raise StoreError("asker_left")
                    to_peer = qrow["asked_by"]
                    feature_id = qrow["feature_id"]
                    if qrow["status"] == "answered" and input.supersedes is None:
                        # A question to the whole room of 3+ can get one answer
                        # per member; only a second answer from the same member
                        # needs supersedes.
                        mine = self.db.execute(
                            "SELECT 1 FROM messages WHERE pairing_id = ? AND type = 'reply'"
                            " AND from_peer = ? AND in_reply_to = ?",
                            (pairing_id, from_peer, qrow["question_id"]),
                        ).fetchone()
                        if qrow["q_to"] != BROADCAST or len(roster) <= 2 or mine is not None:
                            raise StoreError("already_answered")
                    answered_question_id = qrow["question_id"]
                else:
                    ref = self.db.execute(
                        "SELECT * FROM messages WHERE msg_id = ?", (input.in_reply_to,)
                    ).fetchone()
                    if ref is not None:
                        if ref["type"] == "done":
                            raise StoreError("reply_to_done")
                        raise StoreError("unknown_question")
                    raise StoreError("unknown_question")

            feat_row = self.db.execute(
                "SELECT done_by FROM features WHERE pairing_id = ? AND feature_id = ?",
                (pairing_id, feature_id),
            ).fetchone()
            done_by: list[str] = json.loads(feat_row["done_by"]) if feat_row is not None else []
            if CLOSED_MARK in done_by or (len(roster) >= 2 and set(roster) <= set(done_by)):
                raise StoreError("feature_closed")

            if input.type == "question":
                count_row = self.db.execute(
                    "SELECT COUNT(*) AS n FROM questions WHERE pairing_id = ? AND question_id LIKE ?",
                    (pairing_id, me["prefix"] + "-Q%"),
                ).fetchone()
                question_id_value = make_question_id(me["prefix"], count_row["n"] + 1)

            seq = self._next_seq(pairing_id)
            now_iso = self._now_iso()

            self.db.execute(
                "INSERT INTO messages (msg_id, pairing_id, feature_id, from_peer, to_peer, seq, type, text,"
                " question_id, in_reply_to, ref_msg_id, wait, supersedes, client_msg_id, status, reason, created_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'delivered', NULL, ?)",
                (
                    msg_id,
                    pairing_id,
                    feature_id,
                    from_peer,
                    to_peer,
                    seq,
                    input.type,
                    input.text,
                    question_id_value,
                    input.in_reply_to,
                    1 if input.wait else (0 if input.wait is False else None),
                    input.supersedes,
                    input.client_msg_id,
                    now_iso,
                ),
            )

            if input.type == "question":
                self.db.execute(
                    "INSERT INTO questions (pairing_id, question_id, feature_id, asked_by, msg_id, status, answer_msg_id)"
                    " VALUES (?, ?, ?, ?, ?, 'open', NULL)",
                    (pairing_id, question_id_value, feature_id, from_peer, msg_id),
                )

            if answered_question_id is not None:
                self.db.execute(
                    "UPDATE questions SET status = 'answered', answer_msg_id = ?"
                    " WHERE pairing_id = ? AND question_id = ?",
                    (msg_id, pairing_id, answered_question_id),
                )

            if input.type == "done":
                if from_peer not in done_by:
                    done_by = [*done_by, from_peer]
                if set(roster) <= set(done_by) and CLOSED_MARK not in done_by:
                    # Every current member is done: remember that, so members who
                    # join later do not reopen the feature.
                    done_by = [*done_by, CLOSED_MARK]
                if feat_row is None:
                    self.db.execute(
                        "INSERT INTO features (pairing_id, feature_id, done_by) VALUES (?, ?, ?)",
                        (pairing_id, feature_id, json.dumps(done_by)),
                    )
                else:
                    self.db.execute(
                        "UPDATE features SET done_by = ? WHERE pairing_id = ? AND feature_id = ?",
                        (json.dumps(done_by), pairing_id, feature_id),
                    )

            row = self.db.execute("SELECT * FROM messages WHERE msg_id = ?", (msg_id,)).fetchone()
            return _row_to_message(row)

    def list_for(
        self, peer_id: str, after_seq: int, limit: int = 100, include_own: bool = False
    ) -> list[Message]:
        """Messages addressed to peer_id (directly or to the room). With
        include_own, also the ones peer_id sent, so an inbox can show them."""
        if include_own:
            rows = self.db.execute(
                "SELECT * FROM messages WHERE (to_peer IN (?, ?) OR from_peer = ?) AND seq > ?"
                " AND pairing_id = (SELECT pairing_id FROM peers WHERE id = ?)"
                " ORDER BY seq ASC LIMIT ?",
                (peer_id, BROADCAST, peer_id, after_seq, peer_id, limit),
            ).fetchall()
            return [_row_to_message(r) for r in rows]
        rows = self.db.execute(
            "SELECT * FROM messages WHERE to_peer IN (?, ?) AND from_peer != ? AND seq > ?"
            " AND pairing_id = (SELECT pairing_id FROM peers WHERE id = ?)"
            " ORDER BY seq ASC LIMIT ?",
            (peer_id, BROADCAST, peer_id, after_seq, peer_id, limit),
        ).fetchall()
        return [_row_to_message(r) for r in rows]

    def set_status(
        self,
        peer_id: str,
        msg_id: str,
        status: Literal["accepted", "rejected"],
        reason: str | None = None,
    ) -> Message | None:
        with self.db:
            row = self.db.execute(
                "SELECT * FROM messages WHERE msg_id = ? AND to_peer IN (?, ?) AND from_peer != ?"
                " AND pairing_id = (SELECT pairing_id FROM peers WHERE id = ?)",
                (msg_id, peer_id, BROADCAST, peer_id, peer_id),
            ).fetchone()
            if row is None:
                return None
            members = self.db.execute(
                "SELECT COUNT(*) AS n FROM peers WHERE pairing_id = ?", (row["pairing_id"],)
            ).fetchone()["n"]
            # A broadcast with 3+ recipients-worth of room: one status column
            # cannot hold every member's decision, so it stays untouched. An
            # accept is a no-op, and each reject just tells the sender (once
            # per rejecting member). With a single possible recipient the
            # decision is theirs alone and terminal, as for a direct message.
            shared = row["to_peer"] == BROADCAST and members > 2
            if shared:
                if status == "accepted":
                    # One member's accept is not everyone's: leave the shared
                    # status alone so the sender does not read it as accepted
                    # by the whole room.
                    return _row_to_message(
                        self.db.execute("SELECT * FROM messages WHERE msg_id = ?", (msg_id,)).fetchone()
                    )
                dup =self.db.execute(
                    "SELECT * FROM messages WHERE type = 'rejected' AND ref_msg_id = ? AND from_peer = ?",
                    (msg_id, peer_id),
                ).fetchone()
                if dup is not None:
                    return _row_to_message(dup)
            elif row["to_peer"] == BROADCAST and status == "accepted" and row["status"] == "accepted":
                return _row_to_message(row)
            elif row["status"] != "delivered":
                # Terminal once accepted or rejected: a reject after an accept
                # (or vice versa) and a double reject/accept must not silently
                # send another 'rejected' message or overwrite an
                # already-answered question's status.
                raise StoreError("already_set")
            if not shared:
                self.db.execute(
                    "UPDATE messages SET status = ?, reason = ? WHERE msg_id = ?",
                    (status, reason, msg_id),
                )
            if status != "rejected":
                updated = self.db.execute(
                    "SELECT * FROM messages WHERE msg_id = ?", (msg_id,)
                ).fetchone()
                return _row_to_message(updated)

            pairing_id = row["pairing_id"]
            from_peer = peer_id
            to_peer = row["from_peer"]
            text = reason or "rejected"
            seq = self._next_seq(pairing_id)
            new_id = new_ulid()
            now_iso = self._now_iso()
            self.db.execute(
                "INSERT INTO messages (msg_id, pairing_id, feature_id, from_peer, to_peer, seq, type, text,"
                " question_id, in_reply_to, ref_msg_id, wait, supersedes, client_msg_id, status, reason, created_at)"
                " VALUES (?, ?, ?, ?, ?, ?, 'rejected', ?, NULL, ?, ?, NULL, NULL, ?, 'delivered', NULL, ?)",
                (
                    new_id,
                    pairing_id,
                    row["feature_id"],
                    from_peer,
                    to_peer,
                    seq,
                    text,
                    # A rejected question names its question_id here, the id the
                    # asker's wait_for/ask(wait) is keyed on (ref_msg_id is the
                    # question's msg_id, which the asker never waits on).
                    row["question_id"],
                    msg_id,
                    new_ulid(),
                    now_iso,
                ),
            )
            if not shared:
                self.db.execute(
                    "UPDATE questions SET status = 'rejected' WHERE pairing_id = ? AND msg_id = ?",
                    (pairing_id, msg_id),
                )
            new_row = self.db.execute("SELECT * FROM messages WHERE msg_id = ?", (new_id,)).fetchone()
            return _row_to_message(new_row)

    def questions(self, pairing_id: str, feature_id: str | None = None) -> list[dict]:
        if feature_id is not None:
            rows = self.db.execute(
                "SELECT * FROM questions WHERE pairing_id = ? AND feature_id = ?",
                (pairing_id, feature_id),
            ).fetchall()
        else:
            rows = self.db.execute(
                "SELECT * FROM questions WHERE pairing_id = ?", (pairing_id,)
            ).fetchall()
        return [dict(r) for r in rows]
