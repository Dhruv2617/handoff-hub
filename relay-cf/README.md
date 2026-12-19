# relay-cf: Handoff Hub relay on Cloudflare Workers

The relay and the room viewer API, as a Worker plus Durable Objects. The plugin
defaults to the shared deployment; to use another, set `HANDOFF_HUB_RELAY_URL`
to the Worker URL.

## Layout

- `src/index.ts` Worker entry: relay routes, viewer routes (`/api/*`), admin routes, static viewer via assets.
- `src/room.ts` `Room` Durable Object (SQLite): one per room. Members, messages, questions, SSE, long-poll, presence.
- `src/directory.ts` `Directory` singleton DO: pair code lookup, room listing for the dashboard, per-IP pairing limit, hourly retention sweep.
- `src/store.ts`, `guards.ts`, `ids.ts`, `schema.ts`, `stream.ts`, `http.ts`: the relay's store, guards, ids, schema, stream and HTTP helpers.
- `test/` vitest (workers pool). `e2e/two-peers.cf.test.ts` drives two real connectors against a running relay.

Peer tokens and peer ids embed the room id, so the Worker routes to the right
Room DO without a lookup. Only pair codes need the Directory.

## Config

| Name | Kind | Default | Meaning |
| --- | --- | --- | --- |
| `HH_ADMIN_TOKEN` | secret | unset (admin routes disabled, 503) | Bearer token for `/v1/admin/*` |
| `HH_RATE_PER_HOUR` | var | 300 | Per-sender send limit |
| `HH_PAIR_RATE_PER_HOUR` | var | 30 | Per-IP pairing limit |
| `HH_RETENTION_DAYS` | var | 30 | Rooms idle longer are purged |
| `HH_SSE_MAX_SECONDS` | var | 300 | Max lifetime of one SSE stream (0 = unlimited). Clients reconnect with Last-Event-ID. |
| `HH_PUBLIC_RELAY_URL` | var | Worker origin | Optional SSE base for the room page |

Never put the admin token in a file. Local dev reads `.dev.vars` (gitignored).

## Deploy (you run these; nothing here deploys for you)

```bash
cd relay-cf
npm install
(cd ../frontend/web && npm install && npm run build)   # viewer, served as static assets
npx wrangler login
npx wrangler secret put HH_ADMIN_TOKEN                 # paste a long random value
npx wrangler deploy
```

Then point the plugin at the printed `https://handoff-hub-relay.<account>.workers.dev`:
`export HANDOFF_HUB_RELAY_URL=https://handoff-hub-relay.<account>.workers.dev`.

## Develop and test

```bash
npm run types && npm run typecheck
npm test                                   # 233 tests in the Workers runtime
npx wrangler dev --port 8799               # needs .dev.vars with HH_ADMIN_TOKEN
RELAY_URL=http://127.0.0.1:8799 npm run test:e2e
```

## Design notes (differences from the retired Python relay)

- Peer ids and tokens embed the room id (still opaque to clients).
- Rate limiters are in memory per Durable Object and reset when it is evicted.
- The per-IP pairing limiter lives in the Directory. Client IP: `cf-connecting-ip`, then `x-forwarded-for`.
- Presence is alarm based (about 60s tick while anyone listens). The 90s hook grace is persisted so it survives eviction.
- Dashboard `online` comes from a room heartbeat (150s window). The Directory is updated asynchronously, so it is eventually consistent.
- SSE streams are capped at `HH_SSE_MAX_SECONDS`, because local `wrangler dev` did not surface client disconnects to the Worker (see below).
- `wait` accepts only a real boolean (pydantic coerced strings).
- Secret-scan regexes use JS semantics: `\b` and `\w` are ASCII only; `$` in multiline mode also matches U+2028/2029.
- No access-log URL redaction: the Worker does not log request URLs.
- Unknown `/assets/*` returns the SPA HTML with 200, not 404.
- Static asset cache headers are Cloudflare defaults (no `immutable`). Only HTML gets `no-store`.
- Retention: the hourly Directory alarm purges stale rooms (batch of 40 per sweep).
- Security note: `/api/admin/*` (delete room, exclude member) is open (no operator login, by design), because the viewer is the admin UI. It returns 503 if `HH_ADMIN_TOKEN` is unset. Do not expose it more widely than you accept for the Python viewer; consider Cloudflare Access in front of `/api/admin/*`.

## Free plan limits that can bite

- Durable Object duration: 13,000 GB-s per day (128 MB) is about 29 DO-active hours a day in total. An open SSE stream or long-poll keeps a Room DO active, so one room connected around the clock nearly uses the budget. Expect trouble with more than one or two always-on rooms.
- Requests: 100k per day across Workers and DOs. Hook-mode long-polls (30s) cost about 2,880 requests a day per peer. Alarms count too. The 300s SSE cap adds a reconnect every 5 minutes per stream (about 288 a day).
- SQLite DO: 5M rows read and 100k rows written per day.
- 10 ms CPU per request, 50 subrequests per invocation (the retention sweep is capped at 40 rooms).
- The Directory is one DO, so it is a single hot spot.

## Known uncertainty

In `wrangler dev`, an SSE client that disconnects was not detected by the Worker
(`request.signal` never fired), so presence stayed online until the stream cap.
In vitest, cancelling the reader works. Production behaviour is untested here.
The `enable_request_signal` flag and the lifetime cap are the mitigations.
