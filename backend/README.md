# Handoff Hub relay (backend)

Python/FastAPI relay server. It stores pairings and messages in SQLite and
streams them to connectors over HTTP and SSE.

## Environment variables

Every variable the code reads (`backend/src/hh_relay/main.py`):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8787` | TCP port uvicorn listens on. Platforms usually inject this. |
| `HH_DB_PATH` | `./relay.db` | Path to the SQLite database file. Must be on persistent storage in deploys. The Dockerfile sets `/data/relay.db`. |
| `HH_RATE_PER_HOUR` | `20` | Max message sends per sender in a rolling 3600 s window. |

The server binds `0.0.0.0` on `PORT`. It serves plain HTTP. TLS is the job of
the platform edge (see below).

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

The image runs `uv run handoff-hub-relay`. It sets `HH_DB_PATH=/data/relay.db`.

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
