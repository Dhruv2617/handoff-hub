import pytest

from hh_relay.db import open_db
from hh_relay.ids import new_ulid
from hh_relay.schema import SendInput
from hh_relay.store import Store


class FakeClock:
    """Mutable clock: call it to read now(), advance() to move time forward."""

    def __init__(self, start: float = 1_000_000.0):
        self.t = start

    def __call__(self) -> float:
        return self.t

    def advance(self, seconds: float) -> None:
        self.t += seconds


@pytest.fixture
def clock() -> FakeClock:
    return FakeClock()


@pytest.fixture
def db():
    conn = open_db(":memory:")
    yield conn
    conn.close()


@pytest.fixture
def store(db, clock) -> Store:
    return Store(db, now=clock)


@pytest.fixture
def pairing(store) -> dict:
    """Create and join a pairing: Dhruv (backend) + Manish (frontend)."""
    a = store.create_pairing("Dhruv", "backend")
    j = store.join_pairing(a["code"], "Manish", "frontend")
    return {"pairing_id": a["pairing_id"], "d": a["peer_id"], "m": j["peer_id"]}


@pytest.fixture
def paired(pairing) -> tuple:
    """(dhruv_peer_id, manish_peer_id) for an already-joined pairing."""
    return pairing["d"], pairing["m"]


@pytest.fixture
def pairing_id(pairing) -> str:
    return pairing["pairing_id"]


@pytest.fixture
def ask(store):
    def _ask(peer_id: str, text: str, feature_id: str = "f"):
        return store.send(
            peer_id,
            SendInput(type="question", feature_id=feature_id, text=text, client_msg_id=new_ulid()),
        )

    return _ask


@pytest.fixture
def reply(store):
    def _reply(peer_id: str, in_reply_to: str, text: str, feature_id: str = "f", supersedes: str | None = None):
        return store.send(
            peer_id,
            SendInput(
                type="reply",
                feature_id=feature_id,
                text=text,
                in_reply_to=in_reply_to,
                supersedes=supersedes,
                client_msg_id=new_ulid(),
            ),
        )

    return _reply


@pytest.fixture
def handoff(store):
    def _handoff(peer_id: str, text: str = "handoff", feature_id: str = "f"):
        return store.send(
            peer_id,
            SendInput(type="handoff", feature_id=feature_id, text=text, client_msg_id=new_ulid()),
        )

    return _handoff


@pytest.fixture
def update(store):
    def _update(peer_id: str, text: str = "update", feature_id: str = "f"):
        return store.send(
            peer_id,
            SendInput(type="update", feature_id=feature_id, text=text, client_msg_id=new_ulid()),
        )

    return _update


@pytest.fixture
def mark_done(store):
    def _mark_done(peer_id: str, feature_id: str = "f"):
        return store.send(
            peer_id,
            SendInput(type="done", feature_id=feature_id, text="done", client_msg_id=new_ulid()),
        )

    return _mark_done


@pytest.fixture
def status_of(db):
    def _status_of(msg) -> str:
        row = db.execute("SELECT status FROM messages WHERE msg_id = ?", (msg.msg_id,)).fetchone()
        return row["status"]

    return _status_of
