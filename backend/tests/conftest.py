import pytest

from hh_relay.db import open_db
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
