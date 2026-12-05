import asyncio
from contextlib import asynccontextmanager
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ValidationError
from sse_starlette.event import ServerSentEvent
from sse_starlette.sse import EventSourceResponse

from hh_relay.db import open_db
from hh_relay.guards import RateLimiter, find_secrets
from hh_relay.schema import Mode, Role, SendInput
from hh_relay.store import Store, StoreError
from hh_relay.stream import (
    close_stream,
    event_for,
    is_online,
    notify,
    notify_unpaired,
    open_stream,
)

MAX_TEXT_LENGTH = 32000
MAX_WAIT_TIMEOUT = 600


class _PairingCreateBody(BaseModel):
    name: str
    role: Role


class _PairingJoinBody(BaseModel):
    code: str
    name: str
    role: Role


class _ModeBody(BaseModel):
    mode: Mode


class _StatusBody(BaseModel):
    status: Literal["accepted", "rejected"]
    reason: str | None = None


def _peer_public(row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "role": row["role"],
        "prefix": row["prefix"],
        "mode": row["mode"],
    }


def _store_error_status(code: str) -> int:
    # Per the plan's Global Constraints: unknown_question is 404, every other
    # send/status StoreError code is 409.
    if code == "unknown_question":
        return 404
    return 409


def create_app(store: Store, rate_per_hour: int) -> FastAPI:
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
        yield

    app = FastAPI(lifespan=lifespan)
    rate_limiter = RateLimiter(per_hour=rate_per_hour)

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

    @app.post("/v1/pairings", status_code=201)
    async def create_pairing_route(body: _PairingCreateBody):
        return store.create_pairing(body.name, body.role)

    @app.post("/v1/pairings/join")
    async def join_pairing_route(body: _PairingJoinBody):
        try:
            return store.join_pairing(body.code, body.name, body.role)
        except StoreError as e:
            if e.code == "code_not_found":
                raise HTTPException(status_code=404, detail={"error": e.code})
            if e.code == "code_expired_or_used":
                raise HTTPException(status_code=410, detail={"error": e.code})
            raise

    @app.get("/v1/me")
    async def get_me_route(peer=Depends(auth)):
        partner = store.partner_of(peer["id"])
        return {
            "peer": _peer_public(peer),
            "partner": _peer_public(partner) if partner is not None else None,
            "partner_online": is_online(partner["id"]) if partner is not None else False,
        }

    @app.put("/v1/me/mode", status_code=204)
    async def set_mode_route(body: _ModeBody, peer=Depends(auth)):
        with store.db:
            store.db.execute("UPDATE peers SET mode = ? WHERE id = ?", (body.mode, peer["id"]))
        return Response(status_code=204)

    @app.post("/v1/messages", status_code=201)
    async def send_message_route(request: Request, peer=Depends(auth)):
        # Order required by the plan: rate limit -> size -> secrets -> schema -> store call.
        ok, retry_after = rate_limiter.hit(peer["id"])
        if not ok:
            raise HTTPException(
                status_code=429, detail={"error": "rate_limited", "retry_after": retry_after}
            )

        try:
            raw_body = await request.json()
        except Exception:
            raise HTTPException(status_code=400, detail={"error": "schema_invalid"})
        if not isinstance(raw_body, dict):
            raise HTTPException(status_code=400, detail={"error": "schema_invalid"})

        text = raw_body.get("text")
        if isinstance(text, str):
            if len(text) > MAX_TEXT_LENGTH:
                raise HTTPException(status_code=413, detail={"error": "text_too_long"})
            found = find_secrets(text)
            if found:
                raise HTTPException(
                    status_code=422, detail={"error": "secret_detected", "patterns": found}
                )

        try:
            send_input = SendInput(**raw_body)
        except (ValidationError, TypeError):
            raise HTTPException(status_code=400, detail={"error": "schema_invalid"})

        try:
            message = store.send(peer["id"], send_input)
        except StoreError as e:
            raise HTTPException(status_code=_store_error_status(e.code), detail={"error": e.code})

        notify(message.to_peer, message)
        return message.model_dump()

    @app.get("/v1/messages")
    async def list_messages_route(after_seq: int = 0, limit: int = 100, peer=Depends(auth)):
        return [m.model_dump() for m in store.list_for(peer["id"], after_seq, limit)]

    @app.get("/v1/messages/wait")
    async def wait_messages_route(after_seq: int = 0, timeout: float = 30, peer=Depends(auth)):
        timeout = min(timeout, MAX_WAIT_TIMEOUT)
        loop = asyncio.get_event_loop()
        deadline = loop.time() + timeout
        peer_id = peer["id"]
        while True:
            msgs = store.list_for(peer_id, after_seq)
            if msgs:
                return [m.model_dump() for m in msgs]
            remaining = deadline - loop.time()
            if remaining <= 0:
                return []
            ev = event_for(peer_id)
            try:
                await asyncio.wait_for(ev.wait(), timeout=remaining)
            except asyncio.TimeoutError:
                pass

    @app.post("/v1/messages/{msg_id}/status", status_code=204)
    async def set_status_route(msg_id: str, body: _StatusBody, peer=Depends(auth)):
        result = store.set_status(peer["id"], msg_id, body.status, body.reason)
        if result is None:
            raise HTTPException(status_code=404, detail={"error": "message_not_found"})
        if body.status == "rejected":
            notify(result.to_peer, result)
        return Response(status_code=204)

    @app.get("/v1/questions")
    async def list_questions_route(feature_id: str | None = None, peer=Depends(auth)):
        return store.questions(peer["pairing_id"], feature_id)

    @app.delete("/v1/me/pairing", status_code=204)
    async def unpair_route(peer=Depends(auth)):
        partner = store.partner_of(peer["id"])
        store.unpair(peer["id"])
        if partner is not None:
            notify_unpaired(partner["id"])
        return Response(status_code=204)

    @app.get("/v1/stream")
    async def stream_route(request: Request, after_seq: int = 0, peer=Depends(auth)):
        peer_id = peer["id"]
        last_event_id = request.headers.get("last-event-id")
        start_seq = int(last_event_id) if last_event_id is not None else after_seq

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

                # Live loop: every iteration re-derives from the store (never
                # trusts a stale wake signal) before deciding whether to wait,
                # so a notify() that lands anywhere between two iterations --
                # including during the replay's own chunk-sending awaits above
                # -- can never be lost. grabbing the Event, re-querying the
                # store and (if nothing is pending) awaiting the Event all
                # happen back to back with no `await` in between the query and
                # the wait, so nothing can slip through that gap either.
                while True:
                    if store.partner_of(peer_id) is None:
                        yield {"event": "unpaired", "data": ""}
                        return
                    ev = event_for(peer_id)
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
                    await ev.wait()
            finally:
                close_stream(peer_id)

        return EventSourceResponse(
            event_generator(),
            ping=25,
            ping_message_factory=lambda: ServerSentEvent(comment="hb"),
        )

    return app
