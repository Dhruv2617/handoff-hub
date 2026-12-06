"""Per-peer "new message" signal, shared by GET /v1/messages/wait (long poll)
and GET /v1/stream (SSE).

Everything here is plain asyncio state (asyncio.Event, plain dicts) with no
locking and no threads: it is only ever touched from the single asyncio event
loop thread that also owns the Store's sqlite connection, so there is no
cross-thread access to guard against.
"""

import asyncio
from collections import defaultdict

from hh_relay.schema import Message

_events: dict[str, asyncio.Event] = {}
_open_streams: dict[str, int] = defaultdict(int)


def event_for(peer_id: str) -> asyncio.Event:
    """Return the current wait/wake Event for peer_id, creating one if needed."""
    ev = _events.get(peer_id)
    if ev is None:
        ev = asyncio.Event()
        _events[peer_id] = ev
    return ev


def _wake(peer_id: str) -> None:
    ev = _events.get(peer_id)
    if ev is not None:
        ev.set()
    # Replace with a fresh, unset Event so a later call to event_for() does not
    # hand out an Event that is already (stale-)set.
    _events[peer_id] = asyncio.Event()


def notify(peer_id: str, msg: Message) -> None:
    """Wake peer_id's long-poll/SSE waiters: a new message is available for them."""
    _wake(peer_id)


def notify_unpaired(peer_id: str) -> None:
    """Wake peer_id's long-poll/SSE waiters: their partner just unpaired."""
    _wake(peer_id)


def notify_joined(peer_id: str) -> None:
    """Wake peer_id's long-poll/SSE waiters: a partner just joined their
    (previously partner-less, 'pending') pairing. This lets a stream that is
    blocked in its live loop re-check and discover the new partner on its next
    iteration, instead of waiting for an unrelated message/heartbeat."""
    _wake(peer_id)


def open_stream(peer_id: str) -> None:
    _open_streams[peer_id] += 1


def close_stream(peer_id: str) -> None:
    _open_streams[peer_id] -= 1
    if _open_streams[peer_id] <= 0:
        _open_streams.pop(peer_id, None)


def is_online(peer_id: str) -> bool:
    """True while peer_id has at least one open SSE stream."""
    return _open_streams.get(peer_id, 0) > 0
