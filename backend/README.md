# Handoff Hub relay (backend)

Python/FastAPI relay server. It stores pairings and messages in SQLite and
streams them to connectors over HTTP and SSE.

## Environment variables

Every variable the code reads (`backend/src/hh_relay/main.py`):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8787` | TCP port uvicorn listens on. Platforms usually inject this. |
| `HH_DB_PATH` | `./relay.db` | Path to the SQLite database file. Must be on persistent storage in deploys. The Dockerfile sets `/data/relay.db`. |
| `HH_RATE_PER_HOUR` | `300` | Max sends and status changes (accept/reject) per member in a rolling 3600 s window. A long message sent in parts costs one per part. |
| `HH_ADMIN_TOKEN` | unset | Enables the admin routes (delete a room, exclude a member) used by the viewer's 🗑/✕ buttons. Unset by default: those routes then refuse every request with 503. Set it to a random secret (`openssl rand -hex 24`); only the relay and the viewer process need to know it (they share a container, see below) -- the browser never does. |

The viewer (`frontend/view.py`, a separate process in the same container)
reads three more variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `HH_RELAY_URL` | `http://localhost:8787` | Where the viewer's server reaches the relay (admin deletes, send-as proxy). |
| `HH_PUBLIC_RELAY_URL` | `HH_RELAY_URL` | The relay address the visitor's *browser* uses for the room's live SSE stream. Set to the public URL in deploys (`fly.toml` does). |
| `HH_VIEW_PORT` | `8788` | Port the viewer listens on. |

The server binds `0.0.0.0` on `PORT`. It serves plain HTTP. TLS is the job of
the platform edge (see below).

### Admin routes (delete a room / exclude a member)

Gated by `HH_ADMIN_TOKEN` above, checked via the `X-Admin-Token` header (not
`Authorization`, which is peer auth):

- `DELETE /v1/admin/pairings/{pairing_id}` -- permanently deletes the
  pairing and everything under it (messages, questions, features, pair
  codes, peers). Unlike `/unpair` (peer self-service, just marks a pairing
  `closed` and keeps history), this is a hard delete, meant for an operator
  cleaning up stray/test rooms from the viewer.
- `DELETE /v1/admin/peers/{peer_id}` -- removes one peer; that peer's token
  stops authenticating immediately. If two or more peers remain the room
  stays `active`; with one left it goes back to `pending`; with none left
  it's deleted.
- `POST /v1/rooms/{pairing_id}/peers/{peer_id}/send` -- sends a message *as*
  that member (same body and checks as `POST /v1/messages`, including the
  rate limit and secret scan). Used only by the viewer's compose bar; no
  peer token ever leaves the relay.

The viewer's delete/exclude buttons hit the viewer's own server
(`frontend/view.py`), which forwards to these routes with `HH_ADMIN_TOKEN`.
The viewer itself now requires that same value as an operator credential
(HTTP Basic password or `Authorization: Bearer`) for `/api/state` and
`/api/admin/*`; with `HH_ADMIN_TOKEN` unset those routes answer 503. A room
page only needs its own view token (`X-View-Token` header, or the legacy
`?as=`) and sees only that room via `/api/room/<id>/state`.

### Other environment variables

- `HH_PAIR_RATE_PER_HOUR` (default 30): per-client-IP cap on
  `POST /v1/pairings` and `/join` (`429 rate_limited`). The IP comes from
  `X-Fly-Client-IP`, else the first `X-Forwarded-For` hop, else the socket peer.
- `HH_RETENTION_DAYS` (default 30): closed rooms with no activity for this long
  are deleted (peers, messages, questions, features, pair codes) by a background
  sweep that runs hourly.
- Request bodies over 256 KB get `413 payload_too_large`.

## Rooms

A pairing is a **room** of any number of sessions (roles are free-form
labels, at most 40 characters).

- `POST /v1/pairings` creates the room and returns a join `code` (never expires,
  reusable; the `expires_at` field in the response is kept for connector
  compatibility but is not enforced) plus the creator's `view_token`. `POST /v1/pairings/join` adds a
  member (any number) and returns their own `view_token` and the `peers`
  already inside. A closed room's code stops working.
- `POST /v1/messages` takes an optional `to` (a peer id). Omitted means
  everyone else in the room (stored as `to_peer = "*"`); an unknown id is
  `409 unknown_recipient`. A `reply` always goes to whoever asked. `seq` is
  per room, so one cursor covers every message a member can see.
- A feature closes (`409 feature_closed`) once **every** member has sent
  `done`.
- `GET /v1/me` returns `peer`, `peers` (everyone else) and `online`. The
  member stream `GET /v1/stream` emits `paired` per new member and `left`
  (data = peer id) per departure.
- `GET /v1/rooms/{pairing_id}/stream` is a spectator SSE for the browser room
  page: a `roster` event (members and who is online) first, then one `message`
  event per send with metadata only (`msg_id, from_peer, to_peer, type, seq`).
  No message bodies or tokens. It needs a view token of a member of that room
  (`?as=` query, since EventSource cannot set headers, or `X-View-Token`),
  otherwise `403 bad_view_token`; CORS `*`. A `closed` event ends the stream when
  the room is deleted or closed.
- A `view_token` is stored hashed and only identifies which member a room page
  speaks as. The viewer serves the page at `/room/<pairing_id>?as=<view_token>`.

## Run locally

From this directory (`backend/`):

```bash
uv sync
uv run handoff-hub-relay
```

This starts the relay on `http://0.0.0.0:8787` and writes the database to
`./relay.db` unless `HH_DB_PATH` is set. For example:

```bash
HH_DB_PATH=/tmp/hh-relay.db PORT=8787 uv run handoff-hub-relay
```

Run tests with `uv run pytest`.

## Docker

Build from `backend/`:

```bash
docker build -t handoff-hub-relay .
```

Run with a volume for the database:

```bash
docker run --rm -p 8787:8787 -v hh-data:/data handoff-hub-relay
```

The image runs as the non-root `app` user (the entrypoint fixes `/data` ownership,
then drops privileges) and exits if either the relay or the viewer dies. It sets
`HH_DB_PATH=/data/relay.db` and has a `HEALTHCHECK` on `GET /healthz`.

## Deploy notes

- **Persistent volume.** Mount a persistent volume at `/data` (or change
  `HH_DB_PATH` to a path on a volume). Without it, the SQLite database is lost
  on every redeploy. Pairings and messages are stored there.
- **Single instance.** Run exactly one replica. The SQLite file is local to one
  container, and the per-sender rate limiter is in memory.
- **TLS at the edge.** Terminate HTTPS at the platform load balancer or proxy.
  The relay URL that connectors use must be `https://`. Plain `http://` is only
  accepted for `localhost` and `127.0.0.1`.
- **Port.** Route the public HTTPS hostname to the container's `PORT`
  (default `8787`).

### Smoke check

After deploy, check that the relay answers and rejects unauthenticated calls:

```bash
curl -i https://<relay-host>/v1/me
```

Expected: HTTP `401`. `GET /v1/me` requires a valid `Authorization: Bearer <token>`
header, so a request without one gets `401`. A `401` confirms the app is up and
TLS is working. A `404`, `502`, `503`, or a connection error means the deploy is
not serving the relay yet.

Do not expect a `200` from this check.
