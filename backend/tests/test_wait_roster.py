"""A long-poll /wait ends early (empty) when someone joins or leaves the
room, so a connector that re-reads the roster on an empty wait sees the
change at once instead of after the whole timeout."""

import asyncio
import time

from hh_relay.app import create_app
from hh_relay.db import open_db
from hh_relay.store import Store
from hh_relay.stream import notify_joined, notify_unpaired


def _wait_endpoint(app):
    return next(r for r in app.routes if getattr(r, "path", None) == "/v1/messages/wait").endpoint


def test_wait_returns_early_when_someone_joins():
    async def main():
        store = Store(open_db(":memory:"))
        app = create_app(store, rate_per_hour=100)
        a = store.create_pairing("Alice", "be")
        peer_a = store.authenticate_read(a["peer_token"])
        task = asyncio.create_task(_wait_endpoint(app)(after_seq=0, timeout=30, peer=peer_a))
        await asyncio.sleep(0.05)
        assert not task.done()
        started = time.monotonic()
        store.join_pairing(a["code"], "Bob", "fe")
        notify_joined(a["peer_id"])
        result = await asyncio.wait_for(task, timeout=2)
        return result, time.monotonic() - started

    result, elapsed = asyncio.run(main())
    assert result == []
    assert elapsed < 1


def test_wait_returns_early_when_a_member_leaves_an_open_room():
    async def main():
        store = Store(open_db(":memory:"))
        app = create_app(store, rate_per_hour=100)
        a = store.create_pairing("Alice", "be")
        b = store.join_pairing(a["code"], "Bob", "fe")
        store.join_pairing(a["code"], "Cara", "x")
        peer_a = store.authenticate_read(a["peer_token"])
        task = asyncio.create_task(_wait_endpoint(app)(after_seq=0, timeout=30, peer=peer_a))
        await asyncio.sleep(0.05)
        store.unpair(b["peer_id"])
        notify_unpaired(a["peer_id"])
        return await asyncio.wait_for(task, timeout=2)

    assert asyncio.run(main()) == []


def test_wait_without_roster_change_still_times_out():
    async def main():
        store = Store(open_db(":memory:"))
        app = create_app(store, rate_per_hour=100)
        a = store.create_pairing("Alice", "be")
        store.join_pairing(a["code"], "Bob", "fe")
        peer_a = store.authenticate_read(a["peer_token"])
        started = time.monotonic()
        result = await _wait_endpoint(app)(after_seq=0, timeout=0.3, peer=peer_a)
        return result, time.monotonic() - started

    result, elapsed = asyncio.run(main())
    assert result == []
    assert elapsed >= 0.25


# --- listening path: channel (SSE stream) vs hook (long-poll) ---------------


def test_listening_via_channel_hook_or_none():
    from hh_relay.stream import close_stream, close_wait, listening_via, open_stream, open_wait

    assert listening_via("nobody") is None
    open_wait("h1")
    assert listening_via("h1") == "hook"
    close_wait("h1")
    assert listening_via("h1") == "hook"  # grace period between two polls
    open_stream("c1")
    assert listening_via("c1") == "channel"
    close_stream("c1")
    assert listening_via("c1") is None


def test_touch_last_seen_records_delivery_and_viewer_reports_listening():
    import sys
    from pathlib import Path

    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "frontend"))
    import view

    store = Store(open_db(":memory:"))
    a = store.create_pairing("Alice", "be")
    b = store.join_pairing(a["code"], "Bob", "fe")
    store.join_pairing(a["code"], "Cara", "x")
    store.touch_last_seen({a["peer_id"]: "channel", b["peer_id"]: "hook"})
    peers = {p["name"]: p for p in view.fetch_room_state(store.db, a["pairing_id"])["peers"]}
    assert peers["Alice"]["listening"] == "channel"
    assert peers["Bob"]["listening"] == "hook"
    assert peers["Cara"]["listening"] is None
