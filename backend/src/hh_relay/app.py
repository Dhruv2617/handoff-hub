import asyncio
import hmac
import json
import math
from contextlib import asynccontextmanager
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, ValidationError
from sse_starlette.event import ServerSentEvent
from sse_starlette.sse import EventSourceResponse

from hh_relay.db import open_db
from hh_relay.guards import RateLimiter, find_secrets
from hh_relay.schema import BROADCAST, Mode, Role, SendInput
from hh_relay.store import Store, StoreError
from hh_relay.stream import (
    close_room,
    close_stream,
    close_wait,
    event_for,
    is_online,
    listening_via,
    notify,
    notify_all,
    notify_joined,
    notify_unpaired,
    open_stream,
    online_peer_ids,
    open_wait,
    publish_room,
    subscribe_room,
    sweep_events,
    unsubscribe_room,
)

MAX_TEXT_LENGTH = 32000
MAX_WAIT_TIMEOUT = 600
MAX_BODY_BYTES = 256 * 1024
MAINTENANCE_INTERVAL = 300
PRESENCE_INTERVAL = 20
RETENTION_EVERY = 12


class _PairingCreateBody(BaseModel):
    name: str = Field(max_length=80)
    role: Role


class _PairingJoinBody(BaseModel):
    code: str = Field(max_length=64)
    name: str = Field(max_length=80)
    role: Role


class _ModeBody(BaseModel):
    mode: Mode


class _DeliveryBody(BaseModel):
    delivery: Literal["channel", "poll"]


class _StatusBody(BaseModel):
    status: Literal["accepted", "rejected"]
    reason: str | None = Field(default=None, max_length=MAX_TEXT_LENGTH)


class _TooLarge(Exception):
    pass


class _BodyLimit:
    """Pure-ASGI request body cap: 413 once a body exceeds `limit` bytes."""

    def __init__(self, app, limit: int):
        self.app = app
        self.limit = limit

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        declared = dict(scope["headers"]).get(b"content-length", b"")
        if declared.isdigit() and int(declared) > self.limit:
            await self._reject(send)
            return
        total = 0
        started = False

        async def limited_receive():
            nonlocal total
            message = await receive()
            if message["type"] == "http.request":
                total += len(message.get("body", b""))
                if total > self.limit:
                    raise _TooLarge
            return message

        async def tracking_send(message):
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
            await send(message)

        try:
            await self.app(scope, limited_receive, tracking_send)
        except _TooLarge:
            if not started:
                await self._reject(send)

    async def _reject(self, send):
        await JSONResponse(status_code=413, content={"error": "payload_too_large"})(
            {"type": "http"}, None, send
        )


def _client_ip(request: Request) -> str:
    fly = request.headers.get("x-fly-client-ip")
    if fly:
        return fly.strip()
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def _peer_public(row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "role": row["role"],
        "prefix": row["prefix"],
        "mode": row["mode"],
        "delivery": row["delivery"],
    }


def _store_error_status(code: str) -> int:
    # Per the plan's Global Constraints: unknown_question is 404, every other
    # send/status StoreError code is 409.
    if code == "unknown_question":
        return 404
    return 409


def create_app(
    store: Store,
    rate_per_hour: int,
    admin_token: str | None = None,
    pair_rate_per_hour: int = 30,
    retention_days: float = 30,
) -> FastAPI:
    rate_limiter = RateLimiter(per_hour=rate_per_hour)
    pair_limiter = RateLimiter(per_hour=pair_rate_per_hour)
    ack_limiter = RateLimiter(per_hour=max(rate_per_hour * 10, 1000))

    def run_maintenance(run_retention: bool) -> None:
        rate_limiter.sweep()
        pair_limiter.sweep()
        ack_limiter.sweep()
        sweep_events()
        if run_retention:
            # Same wake-up as the admin delete route: a member still parked on
            # a deleted room's stream or wait must hear that it is gone.
            for pairing_id, member_ids in store.purge_closed(retention_days):
                for member_id in member_ids:
                    notify_unpaired(member_id)
                close_room(pairing_id)

    async def maintenance_loop() -> None:
        tick = 0
        while True:
            run_maintenance(tick % RETENTION_EVERY == 0)
            tick += 1
            await asyncio.sleep(MAINTENANCE_INTERVAL)

    # Presence for the viewer: the room page learns who is listening from
    # roster events, the dashboard from peers.last_seen. Neither changes on
    # its own when a member starts or stops listening, so refresh both here.
    last_online: dict[str, str] = {}

    def refresh_presence() -> None:
        nonlocal last_online
        now_online = {pid: listening_via(pid) or "hook" for pid in online_peer_ids()}
        store.touch_last_seen(now_online)
        # Started or stopped listening, or switched between channel and hook.
        changed = {pid for pid in now_online.keys() | last_online.keys() if now_online.get(pid) != last_online.get(pid)}
        last_online = now_online
        rooms = {store.pairing_id_of_peer(pid) for pid in changed}
        for pairing_id in rooms:
            if pairing_id and store.pairing_status(pairing_id) not in (None, "closed"):
                _publish_roster(pairing_id)

    async def presence_loop() -> None:
        while True:
            await asyncio.sleep(PRESENCE_INTERVAL)
            try:
                refresh_presence()
            except Exception:  # noqa: BLE001 -- presence is best-effort
                pass

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if store.db is None:
            # Lazily open here, inside the ASGI app's own startup, so the
            # sqlite3.Connection (check_same_thread=True) is created on
            # whichever thread is actually driving this event loop -- the
            # uvicorn/asyncio-run thread in production, or a test runner's
            # background portal thread (see tests/conftest.py's `client`
            # fixture docstring). Never opened eagerly at import/call time.
            store.db = open_db(":memory:")
        task = asyncio.create_task(maintenance_loop())
        presence = asyncio.create_task(presence_loop())
        try:
            yield
        finally:
            task.cancel()
            presence.cancel()

    app = FastAPI(lifespan=lifespan)
    app.add_middleware(_BodyLimit, limit=MAX_BODY_BYTES)

    @app.get("/healthz")
    async def healthz_route():
        return {"ok": True}

    def _roster_event(pairing_id: str) -> dict:
        peers = store.peers_of(pairing_id)
        return {
            "event": "roster",
            "data": json.dumps(
                {
                    "peers": [_peer_public(p) for p in peers],
                    "online": [p["id"] for p in peers if is_online(p["id"])],
                    # peer id -> 'channel' | 'hook', for members listening now.
                    "listening": {p["id"]: via for p in peers if (via := listening_via(p["id"]))},
                }
            ),
        }

    def _publish_roster(pairing_id: str) -> None:
        publish_room(pairing_id, _roster_event(pairing_id))

    def _notify_recipients(sender_id: str, message) -> None:
        """Wake whoever should now see `message` (the one addressed peer, or
        every other member for a broadcast) and tell the room's browsers."""
        if message.to_peer == BROADCAST:
            notify_all(
                [p["id"] for p in store.peers_of(message.pairing_id) if p["id"] != sender_id],
                message,
            )
        else:
            notify(message.to_peer, message)
        publish_room(
            message.pairing_id,
            {
                "event": "message",
                "data": json.dumps(
                    {
                        "msg_id": message.msg_id,
                        "from_peer": message.from_peer,
                        "to_peer": message.to_peer,
                        "type": message.type,
                        "seq": message.seq,
                    }
                ),
            },
        )

    @app.exception_handler(HTTPException)
    async def _http_exception_handler(_request: Request, exc: HTTPException) -> JSONResponse:
        # Every error body is {"error": "<code>", ...extra} per the plan's
        # Global Constraints, not FastAPI's default {"detail": ...} envelope.
        if isinstance(exc.detail, dict):
            return JSONResponse(status_code=exc.status_code, content=exc.detail)
        return JSONResponse(status_code=exc.status_code, content={"error": str(exc.detail)})

    @app.exception_handler(RequestValidationError)
    async def _validation_exception_handler(
        _request: Request, _exc: RequestValidationError
    ) -> JSONResponse:
        # FastAPI raises this itself (before our route ever runs) for a
        # malformed body/query/path -- e.g. a pydantic model param with a
        # missing field or bad enum value. Map it to the same {"error":
        # "schema_invalid"} 400 shape POST /v1/messages already uses for its
        # own manual validation, per the plan's Global Constraints.
        return JSONResponse(status_code=400, content={"error": "schema_invalid"})

    async def require_admin(request: Request):
        """Gates the destructive admin routes below (delete a room, exclude
        a member). Off by default: if HH_ADMIN_TOKEN isn't set, these routes
        refuse everyone, including a valid-looking header, rather than
        silently accepting an empty/missing expected value."""
        if not admin_token:
            raise HTTPException(status_code=503, detail={"error": "admin_disabled"})
        supplied = request.headers.get("x-admin-token", "")
        if not hmac.compare_digest(supplied.encode(), admin_token.encode()):
            raise HTTPException(status_code=401, detail={"error": "unauthorized"})

    async def auth(request: Request):
        """Bearer-token auth dependency. async def so it runs on the event loop
        thread, never FastAPI's worker threadpool, keeping every sqlite access
        on the single thread that owns the connection."""
        authorization = request.headers.get("authorization", "")
        scheme, _, token = authorization.partition(" ")
        if scheme.lower() != "bearer" or not token:
            raise HTTPException(status_code=401, detail={"error": "unauthorized"})
        peer = store.authenticate(token)
        if peer is None:
            raise HTTPException(status_code=401, detail={"error": "unauthorized"})
        return peer

    async def auth_read(request: Request):
        """Read-only auth for the routes that hand out messages (list, wait,
        stream) and for acks. Unlike auth it also accepts a member of a closed
        room whose row still exists, so a member whose stream was down when
        its partner sent a last message and left can still collect it. Those
        routes then report unpaired/401 once nothing is left to hand out."""
        authorization = request.headers.get("authorization", "")
        scheme, _, token = authorization.partition(" ")
        if scheme.lower() != "bearer" or not token:
            raise HTTPException(status_code=401, detail={"error": "unauthorized"})
        peer = store.authenticate_read(token)
        if peer is None:
            raise HTTPException(status_code=401, detail={"error": "unauthorized"})
        return peer

    def _limit_pairing_rate(request: Request) -> None:
        ok, retry_after = pair_limiter.hit(_client_ip(request))
        if not ok:
            raise HTTPException(
                status_code=429, detail={"error": "rate_limited", "retry_after": retry_after}
            )

    @app.post("/v1/pairings", status_code=201)
    async def create_pairing_route(body: _PairingCreateBody, request: Request):
        _limit_pairing_rate(request)
        return store.create_pairing(body.name, body.role)

    @app.post("/v1/pairings/join")
    async def join_pairing_route(body: _PairingJoinBody, request: Request):
        _limit_pairing_rate(request)
        try:
            result = store.join_pairing(body.code, body.name, body.role)
        except StoreError as e:
            if e.code == "code_not_found":
                raise HTTPException(status_code=404, detail={"error": e.code})
            if e.code == "code_expired_or_used":
                raise HTTPException(status_code=410, detail={"error": e.code})
            raise
        # Wake the creator's blocked SSE/long-poll stream: their pairing just
        # went from 'pending' (no partner) to 'active', so a stream parked in
        # the live loop below can re-check and discover the new partner on its
        # next iteration rather than sitting until an unrelated event fires.
        for other in result["peers"]:
            notify_joined(other["id"])
        _publish_roster(result["pairing_id"])
        return result

    @app.get("/v1/me")
    async def get_me_route(peer=Depends(auth)):
        others = store.others_of(peer["id"])
        partner = others[0] if others else None
        return {
            "peer": _peer_public(peer),
            "partner": _peer_public(partner) if partner is not None else None,
            "partner_online": is_online(partner["id"]) if partner is not None else False,
            "peers": [_peer_public(o) for o in others],
            "online": [o["id"] for o in others if is_online(o["id"])],
        }

    @app.put("/v1/me/mode", status_code=204)
    async def set_mode_route(body: _ModeBody, peer=Depends(auth)):
        with store.db:
            store.db.execute("UPDATE peers SET mode = ? WHERE id = ?", (body.mode, peer["id"]))
        _publish_roster(peer["pairing_id"])  # the room page shows each member's mode
        return Response(status_code=204)

    @app.put("/v1/rooms/{pairing_id}/peers/{peer_id}/mode", status_code=204)
    async def set_mode_as_route(
        pairing_id: str, peer_id: str, body: _ModeBody, _admin=Depends(require_admin)
    ):
        """Set a member's accept mode from the room page (proxied by the viewer,
        admin-token gated). The connector re-reads the mode from the relay."""
        if not any(p["id"] == peer_id for p in store.peers_of(pairing_id)):
            raise HTTPException(status_code=404, detail={"error": "peer_not_found"})
        with store.db:
            store.db.execute("UPDATE peers SET mode = ? WHERE id = ?", (body.mode, peer_id))
        _publish_roster(pairing_id)
        return Response(status_code=204)

    @app.put("/v1/me/delivery", status_code=204)
    async def set_delivery_route(body: _DeliveryBody, peer=Depends(auth)):
        # Self-reported by the connector once it knows which path it's using
        # (MCP channel push vs. the Stop-hook poll fallback) -- purely
        # informational, shown on the viewer so a human can see which mode
        # a peer ended up in.
        with store.db:
            store.db.execute("UPDATE peers SET delivery = ? WHERE id = ?", (body.delivery, peer["id"]))
        return Response(status_code=204)

    async def _read_json_object(request: Request) -> dict:
        try:
            raw_body = await request.json()
        except Exception:
            raise HTTPException(status_code=400, detail={"error": "schema_invalid"})
        if not isinstance(raw_body, dict):
            raise HTTPException(status_code=400, detail={"error": "schema_invalid"})
        return raw_body

    @app.post("/v1/messages", status_code=201)
    async def send_message_route(request: Request, peer=Depends(auth)):
        return _do_send(peer, await _read_json_object(request))

    @app.post("/v1/rooms/{pairing_id}/peers/{peer_id}/send", status_code=201)
    async def send_as_route(
        pairing_id: str, peer_id: str, request: Request, _admin=Depends(require_admin)
    ):
        """Send a message *as* a room member (the room page's compose box,
        proxied by the viewer). Admin-token gated: no peer token is ever
        recoverable from the relay."""
        peer = next((p for p in store.peers_of(pairing_id) if p["id"] == peer_id), None)
        if peer is None:
            raise HTTPException(status_code=404, detail={"error": "peer_not_found"})
        return _do_send(peer, await _read_json_object(request))

    def _do_send(peer, raw_body: dict) -> dict:
        # Order required by the plan: rate limit -> size -> secrets -> schema -> store call.
        ok, retry_after = rate_limiter.hit(peer["id"])
        if not ok:
            raise HTTPException(
                status_code=429, detail={"error": "rate_limited", "retry_after": retry_after}
            )

        # From here on, any early return/raise must refund the hit() above
        # unless the send is a genuinely new, successful one: idempotent
        # retries and failed (4xx/409) sends must not consume rate-limit
        # budget.
        text = raw_body.get("text")
        if isinstance(text, str):
            if len(text) > MAX_TEXT_LENGTH:
                rate_limiter.refund(peer["id"])
                raise HTTPException(status_code=413, detail={"error": "text_too_long"})
            found = find_secrets(text)
            if found:
                rate_limiter.refund(peer["id"])
                raise HTTPException(
                    status_code=422, detail={"error": "secret_detected", "patterns": found}
                )

        try:
            send_input = SendInput(**raw_body)
        except (ValidationError, TypeError):
            rate_limiter.refund(peer["id"])
            raise HTTPException(status_code=400, detail={"error": "schema_invalid"})

        is_duplicate = store.peek_duplicate(peer["id"], send_input.client_msg_id) is not None
        if is_duplicate:
            # Idempotent retry of an already-landed send: don't charge it
            # against the budget again.
            rate_limiter.refund(peer["id"])

        try:
            message = store.send(peer["id"], send_input)
        except StoreError as e:
            if not is_duplicate:  # already refunded above; a second pop drops a real hit
                rate_limiter.refund(peer["id"])
            raise HTTPException(status_code=_store_error_status(e.code), detail={"error": e.code})

        if not is_duplicate:
            _notify_recipients(peer["id"], message)
        return message.model_dump()

    @app.get("/v1/messages")
    async def list_messages_route(
        after_seq: int = 0,
        limit: int = Query(default=100, ge=1, le=1000),
        include_own: bool = False,
        peer=Depends(auth_read),
    ):
        msgs = store.list_for(peer["id"], after_seq, limit, include_own)
        if not msgs and peer["pairing_status"] == "closed":
            # Room closed and nothing left to collect: answer as auth would.
            raise HTTPException(status_code=401, detail={"error": "unauthorized"})
        return [m.model_dump() for m in msgs]

    @app.get("/v1/messages/wait")
    async def wait_messages_route(after_seq: int = 0, timeout: float = 30, peer=Depends(auth_read)):
        timeout = 0 if math.isnan(timeout) else max(0, min(timeout, MAX_WAIT_TIMEOUT))
        loop = asyncio.get_event_loop()
        deadline = loop.time() + timeout
        peer_id = peer["id"]
        pairing_id = peer["pairing_id"]
        # Room size when the wait began. A join or leave is not a message, but
        # the waiter must hear of it at once (the connector re-reads the roster
        # whenever a wait comes back empty), so a change ends the wait early.
        start_members = store.member_count(pairing_id)
        open_wait(peer_id)
        try:
            while True:
                msgs = store.list_for(peer_id, after_seq)
                if msgs:
                    # Even if the room closed meanwhile: a last message sent
                    # just before the partner unpaired must still be handed out.
                    return [m.model_dump() for m in msgs]
                # Unpaired (by this peer, its partner, or an operator) since the
                # wait began, with nothing left to hand out: answer as auth would
                # now, instead of holding a dead token's wait open until timeout.
                if store.pairing_status_for_peer(peer_id) in (None, "closed"):
                    raise HTTPException(status_code=401, detail={"error": "unauthorized"})
                if store.member_count(pairing_id) != start_members:
                    return []
                remaining = deadline - loop.time()
                if remaining <= 0:
                    return []
                ev = event_for(peer_id)
                try:
                    await asyncio.wait_for(ev.wait(), timeout=remaining)
                except asyncio.TimeoutError:
                    pass
        finally:
            close_wait(peer_id)

    @app.post("/v1/messages/{msg_id}/status", status_code=204)
    async def set_status_route(msg_id: str, body: _StatusBody, peer=Depends(auth_read)):
        # In a closed room only an accept (the connector's ack of a final
        # message it just collected) is allowed; a reject would send a new
        # message into a room that is gone.
        if peer["pairing_status"] == "closed" and body.status != "accepted":
            raise HTTPException(status_code=401, detail={"error": "unauthorized"})
        # Accepting is how a receiver acknowledges what it was sent: it must
        # never share the sender budget, or a busy receiver hits 429 on acks
        # and its incoming stream stalls redelivering the same message. Only a
        # rejection (which sends a new message back) is charged.
        # Accepts get their own, much larger bucket (one per message received),
        # so they never compete with sends but still cannot flood the database.
        limiter = rate_limiter if body.status == "rejected" else ack_limiter
        ok, retry_after = limiter.hit(peer["id"])
        if not ok:
            raise HTTPException(
                status_code=429, detail={"error": "rate_limited", "retry_after": retry_after}
            )

        def refund() -> None:
            limiter.refund(peer["id"])

        if body.reason:
            found = find_secrets(body.reason)
            if found:
                refund()
                raise HTTPException(
                    status_code=422, detail={"error": "secret_detected", "patterns": found}
                )
        try:
            result = store.set_status(peer["id"], msg_id, body.status, body.reason)
        except StoreError as e:
            refund()
            raise HTTPException(status_code=_store_error_status(e.code), detail={"error": e.code})
        if result is None:
            refund()
            raise HTTPException(status_code=404, detail={"error": "message_not_found"})
        if body.status == "rejected":
            _notify_recipients(peer["id"], result)
        return Response(status_code=204)

    @app.get("/v1/questions")
    async def list_questions_route(
        feature_id: str | None = Query(default=None, max_length=64), peer=Depends(auth)
    ):
        return store.questions(peer["pairing_id"], feature_id)

    @app.delete("/v1/me/pairing", status_code=204)
    async def unpair_route(peer=Depends(auth)):
        others = store.others_of(peer["id"])
        released = store.unpair(peer["id"])
        # Askers whose direct questions to this peer can no longer be
        # answered get a 'rejected' message, before any unpaired signal.
        for message in released:
            _notify_recipients(peer["id"], message)
        for other in others:
            notify_unpaired(other["id"])
        notify_unpaired(peer["id"])
        _publish_roster(peer["pairing_id"])
        if store.pairing_status(peer["pairing_id"]) == "closed":
            close_room(peer["pairing_id"])
        return Response(status_code=204)

    @app.get("/v1/rooms/{pairing_id}/stream")
    async def room_stream_route(
        request: Request, pairing_id: str, view_token: str | None = Query(default=None, alias="as")
    ):
        """Spectator SSE for the browser room page: roster + message metadata
        (never bodies or tokens). Needs a view token of a member of this room,
        in the `as` query (EventSource cannot set headers) or X-View-Token."""
        token = request.headers.get("x-view-token") or view_token or ""
        member = store.peer_by_view_token(token) if token else None
        if member is None or member["pairing_id"] != pairing_id:
            raise HTTPException(status_code=403, detail={"error": "bad_view_token"})

        async def room_generator():
            if store.pairing_status(pairing_id) in (None, "closed"):
                # Closed before this page connected: its 'closed' event is gone.
                yield {"event": "closed", "data": ""}
                return
            q = subscribe_room(pairing_id)
            try:
                yield _roster_event(pairing_id)
                while True:
                    event = await q.get()
                    if q.dropped:
                        return
                    yield event
                    if event["event"] == "closed":
                        return
            finally:
                unsubscribe_room(pairing_id, q)

        return EventSourceResponse(
            room_generator(),
            ping=25,
            ping_message_factory=lambda: ServerSentEvent(comment="hb"),
            headers={"Access-Control-Allow-Origin": "*"},
        )

    @app.get("/v1/stream")
    async def stream_route(request: Request, after_seq: int = 0, peer=Depends(auth_read)):
        peer_id = peer["id"]
        last_event_id = request.headers.get("last-event-id")
        if last_event_id is not None:
            try:
                start_seq = int(last_event_id)
            except ValueError:
                raise HTTPException(status_code=400, detail={"error": "invalid_last_event_id"})
        else:
            start_seq = after_seq

        async def event_generator():
            # Subscribe before reading the replay: once open_stream/event_for are
            # in place, any send() that happens concurrently will be observed
            # either in the replay query below or in the live loop's own query
            # (never dropped), because both always re-derive from the store
            # rather than trusting the wake signal's payload.
            open_stream(peer_id)
            try:
                last_seq = start_seq
                for m in store.list_for(peer_id, last_seq):
                    last_seq = m.seq
                    yield {"event": "message", "id": str(m.seq), "data": m.model_dump_json()}

                # I6: the pairing creator's own stream has no partner at open
                # (the pairing is still 'pending'). Once a join fills it in
                # (notify_joined wakes this loop for that), tell the creator's
                # session about its new partner via a dedicated SSE event --
                # otherwise the creator's local SessionState.partner would
                # never get populated (session-start/poll-wake/push text all
                # read it). A peer that is already paired when it connects
                # (the joiner, or a creator reconnecting later) already knows
                # its partner, so this never fires for them.
                known = {o["id"] for o in store.others_of(peer_id)}

                # Live loop: every iteration re-derives from the store (never
                # trusts a stale wake signal) before deciding whether to wait,
                # so a notify() that lands anywhere between two iterations --
                # including during the replay's own chunk-sending awaits above
                # -- can never be lost. grabbing the Event, re-querying the
                # store and (if nothing is pending) awaiting the Event all
                # happen back to back with no `await` in between the query and
                # the wait, so nothing can slip through that gap either.
                while True:
                    # Grab the wake Event BEFORE any store query or yield: a
                    # notify() landing during a yield below sets this very
                    # Event, so the final wait() returns at once instead of
                    # missing it (e.g. a second joiner arriving mid-yield).
                    ev = event_for(peer_id)
                    # Only a genuinely 'closed' pairing (via /unpair or an
                    # equivalent explicit close) is reported as 'unpaired'. A
                    # 'pending' pairing -- created but not yet joined -- has no
                    # partner either, but is not unpaired: the stream must
                    # simply keep waiting for a partner to join (notify_joined
                    # wakes it when that happens) or for the pairing to close.
                    status = store.pairing_status_for_peer(peer_id)
                    closed = status == "closed" or status is None
                    if not closed:
                        current = store.others_of(peer_id)
                        current_ids = {o["id"] for o in current}
                        for o in current:
                            if o["id"] not in known:
                                known.add(o["id"])
                                yield {
                                    "event": "paired",
                                    "id": str(last_seq),
                                    "data": json.dumps(_peer_public(o)),
                                }
                        for gone in sorted(known - current_ids):
                            known.discard(gone)
                            yield {"event": "left", "id": str(last_seq), "data": gone}
                    # Hand out pending messages before reporting 'unpaired': a
                    # last message sent just before the partner left must not
                    # be lost (the wait route does the same).
                    pending = store.list_for(peer_id, last_seq)
                    if pending:
                        for m in pending:
                            last_seq = m.seq
                            yield {
                                "event": "message",
                                "id": str(m.seq),
                                "data": m.model_dump_json(),
                            }
                        continue
                    if closed:
                        yield {"event": "unpaired", "data": ""}
                        return
                    await ev.wait()
            finally:
                close_stream(peer_id)

        return EventSourceResponse(
            event_generator(),
            ping=25,
            ping_message_factory=lambda: ServerSentEvent(comment="hb"),
        )

    @app.delete("/v1/admin/pairings/{pairing_id}", status_code=204)
    async def admin_delete_pairing_route(pairing_id: str, _admin=Depends(require_admin)):
        members = store.peers_of(pairing_id)
        deleted = store.admin_delete_pairing(pairing_id)
        if not deleted:
            raise HTTPException(status_code=404, detail={"error": "pairing_not_found"})
        for member in members:
            notify_unpaired(member["id"])
        close_room(pairing_id)
        return Response(status_code=204)

    @app.delete("/v1/admin/peers/{peer_id}", status_code=204)
    async def admin_remove_peer_route(peer_id: str, _admin=Depends(require_admin)):
        pairing_id = store.pairing_id_of_peer(peer_id)
        members = store.peers_of(pairing_id) if pairing_id else []
        released = store.admin_remove_peer(peer_id)
        if released is None:
            raise HTTPException(status_code=404, detail={"error": "peer_not_found"})
        for message in released:
            _notify_recipients(peer_id, message)
        for member in members:
            notify_unpaired(member["id"])
        if store.pairing_status(pairing_id) in (None, "closed"):
            close_room(pairing_id)
        else:
            _publish_roster(pairing_id)
        return Response(status_code=204)

    return app
