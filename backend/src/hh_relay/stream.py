"""Per-peer "new message" signal, shared by GET /v1/messages/wait (long poll)
and GET /v1/stream (SSE).

Everything here is plain asyncio state (asyncio.Event, plain dicts) with no
locking and no threads: it is only ever touched from the single asyncio event
loop thread that also owns the Store's sqlite connection, so there is no
cross-thread access to guard against.
"""

import asyncio
import time
from collections import defaultdict

from hh_relay.schema import Message

ROOM_QUEUE_MAX = 1000
IDLE_SECONDS = 3600.0

_events: dict[str, asyncio.Event] = {}
_events_touched: dict[str, float] = {}
_open_streams: dict[str, int] = defaultdict(int)


def event_for(peer_id: str) -> asyncio.Event:
    """Return the current wait/wake Event for peer_id, creating one if needed."""
    _events_touched[peer_id] = time.monotonic()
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
    _events_touched[peer_id] = time.monotonic()


def sweep_events(now: float | None = None) -> None:
    """Drop wake Events idle for over an hour whose peer has no open stream
    (long polls are capped well under that, so nothing can still be waiting)."""
    now = time.monotonic() if now is None else now
    for peer_id in [p for p, t in _events_touched.items() if now - t > IDLE_SECONDS]:
        if _open_streams.get(peer_id, 0) > 0:
            continue
        _events.pop(peer_id, None)
        _events_touched.pop(peer_id, None)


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


class RoomQueue(asyncio.Queue):
    """Bounded spectator queue; `dropped` is set when a slow reader overflowed
    it and was cut loose, telling its stream to end."""

    def __init__(self) -> None:
        super().__init__(maxsize=ROOM_QUEUE_MAX)
        self.dropped = False


_room_subs: dict[str, set[RoomQueue]] = defaultdict(set)


def subscribe_room(pairing_id: str) -> RoomQueue:
    """Register a browser listener for a room; events arrive on the queue."""
    q = RoomQueue()
    _room_subs[pairing_id].add(q)
    return q


def unsubscribe_room(pairing_id: str, q: asyncio.Queue) -> None:
    subs = _room_subs.get(pairing_id)
    if subs is None:
        return
    subs.discard(q)
    if not subs:
        _room_subs.pop(pairing_id, None)


def publish_room(pairing_id: str, event: dict) -> None:
    """Fan an event ({"event": ..., "data": ...}) out to every room listener."""
    for q in list(_room_subs.get(pairing_id, ())):
        try:
            q.put_nowait(event)
        except asyncio.QueueFull:
            q.dropped = True
            unsubscribe_room(pairing_id, q)


def close_room(pairing_id: str) -> None:
    """Tell every spectator the room is gone and detach them; each stream ends
    after delivering the 'closed' event."""
    publish_room(pairing_id, {"event": "closed", "data": ""})
    _room_subs.pop(pairing_id, None)


def notify_all(peer_ids, msg: Message) -> None:
    """Wake every listed peer's long-poll/SSE waiters (broadcast delivery)."""
    for pid in peer_ids:
        notify(pid, msg)


def open_stream(peer_id: str) -> None:
    _open_streams[peer_id] += 1


def close_stream(peer_id: str) -> None:
    _open_streams[peer_id] -= 1
    if _open_streams[peer_id] <= 0:
        _open_streams.pop(peer_id, None)


# Sessions without the push channel (e.g. the VS Code extension) listen by
# long-polling /v1/messages/wait in chunks, not by holding a stream. Count an
# open wait as online too, plus a short grace period after one ends so the gap
# between two chunks does not read as offline.
_open_waits: dict[str, int] = defaultdict(int)
_last_wait_end: dict[str, float] = {}
WAIT_GRACE_SECONDS = 90.0


def open_wait(peer_id: str) -> None:
    _open_waits[peer_id] += 1


def close_wait(peer_id: str) -> None:
    _open_waits[peer_id] -= 1
    if _open_waits[peer_id] <= 0:
        _open_waits.pop(peer_id, None)
    now = time.monotonic()
    _last_wait_end[peer_id] = now
    # Drop stale entries so the map stays bounded by recently active peers.
    if len(_last_wait_end) > 1000:
        for pid, t in list(_last_wait_end.items()):
            if now - t > WAIT_GRACE_SECONDS:
                del _last_wait_end[pid]


def is_online(peer_id: str) -> bool:
    """True while peer_id is listening: an open SSE stream, an open long-poll,
    or a long-poll that ended within the last WAIT_GRACE_SECONDS."""
    if _open_streams.get(peer_id, 0) > 0 or _open_waits.get(peer_id, 0) > 0:
        return True
    ended = _last_wait_end.get(peer_id)
    return ended is not None and time.monotonic() - ended < WAIT_GRACE_SECONDS


def listening_via(peer_id: str) -> str | None:
    """How peer_id is listening: 'channel' (an open SSE stream, the MCP push
    channel), 'hook' (the Stop-hook long-poll, e.g. VS Code), or None."""
    if _open_streams.get(peer_id, 0) > 0:
        return "channel"
    if is_online(peer_id):
        return "hook"
    return None


def online_peer_ids() -> set[str]:
    """Every peer currently counted online by is_online()."""
    candidates = set(_open_streams) | set(_open_waits) | set(_last_wait_end)
    return {pid for pid in candidates if is_online(pid)}
