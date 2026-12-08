import pytest
from fastapi.testclient import TestClient

from hh_relay.app import create_app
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
    return {
        "pairing_id": a["pairing_id"],
        "d": a["peer_id"],
        "m": j["peer_id"],
        "d_token": a["peer_token"],
        "m_token": j["peer_token"],
    }


@pytest.fixture
def trio(store) -> dict:
    """Three peers in one room: Dhruv (d), Manish (m), Priya (p)."""
    a = store.create_pairing("Dhruv", "backend")
    j1 = store.join_pairing(a["code"], "Manish", "frontend")
    j2 = store.join_pairing(a["code"], "Priya", "designer")
    return {
        "pairing_id": a["pairing_id"],
        "d": a["peer_id"],
        "m": j1["peer_id"],
        "p": j2["peer_id"],
    }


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


# --- HTTP API / SSE fixtures (Task 4) ---------------------------------------


@pytest.fixture
def client():
    """A TestClient over a fresh app/store.

    The Store here is built with db=None: sqlite3 connections are
    check_same_thread=True, and starlette's TestClient drives the whole ASGI
    app from its own background portal thread (spun up by `__enter__`, below)
    rather than this fixture's thread. So the connection must be opened from
    inside that thread, not here -- create_app's lifespan does that lazily on
    first startup, which happens on the portal thread. Every later request
    (even one issued from a separately-spawned Python thread, as in the
    long-poll test) funnels through that same one portal thread, so the
    connection is never touched from more than one OS thread.
    """
    store = Store(db=None)
    app = create_app(store, rate_per_hour=20)
    with TestClient(app) as c:
        yield c


@pytest.fixture
def admin_client():
    """Like `client`, but with the admin routes enabled (HH_ADMIN_TOKEN set
    to 'test-admin-token')."""
    store = Store(db=None)
    app = create_app(store, rate_per_hour=20, admin_token="test-admin-token")
    with TestClient(app) as c:
        yield c


def auth(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


def admin_auth(token: str = "test-admin-token") -> dict:
    return {"X-Admin-Token": token}


@pytest.fixture
def _api_pairing(client) -> dict:
    """Create and join a pairing over the real HTTP API: Dhruv (backend) + Manish (frontend).

    Deliberately goes through `client` (not direct Store calls) so all sqlite
    access happens on the TestClient's portal thread -- see the `client`
    fixture's docstring.
    """
    created = client.post("/v1/pairings", json={"name": "Dhruv", "role": "backend"}).json()
    joined = client.post(
        "/v1/pairings/join",
        json={"code": created["code"], "name": "Manish", "role": "frontend"},
    ).json()
    return {"d_token": created["peer_token"], "m_token": joined["peer_token"]}


@pytest.fixture
def d_token(_api_pairing) -> str:
    return _api_pairing["d_token"]


@pytest.fixture
def m_token(_api_pairing) -> str:
    return _api_pairing["m_token"]


@pytest.fixture
def x_token(client) -> str:
    """A stranger: paired with someone else entirely, not with d/m."""
    created = client.post("/v1/pairings", json={"name": "Xavier", "role": "other"}).json()
    client.post(
        "/v1/pairings/join",
        json={"code": created["code"], "name": "Yara", "role": "other"},
    )
    return created["peer_token"]


@pytest.fixture
def send(client):
    """send(client, token, text, **overrides) -> httpx.Response, posting a handoff."""

    def _send(client, token, text, **overrides):
        body = {
            "type": "handoff",
            "feature_id": "f",
            "text": text,
            "client_msg_id": new_ulid(),
        }
        body.update(overrides)
        return client.post("/v1/messages", headers=auth(token), json=body)

    return _send


def iter_sse(resp):
    """Parse an open SSE httpx streaming response into a generator of
    {"id": ..., "event": ..., "data": ...} dicts, one per event block.
    Comment-only lines (heartbeats, starting with ':') are skipped."""
    event: dict = {}
    for raw_line in resp.iter_lines():
        line = raw_line if isinstance(raw_line, str) else raw_line.decode()
        if line == "":
            if event:
                yield event
                event = {}
            continue
        if line.startswith(":"):
            continue
        field, _, value = line.partition(":")
        if value.startswith(" "):
            value = value[1:]
        if field == "data":
            event["data"] = event.get("data", "") + value
        else:
            event[field] = value
