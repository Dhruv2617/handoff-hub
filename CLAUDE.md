# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Handoff Hub lets Claude Code sessions (different repos, accounts, machines) exchange handoffs and questions through a small relay, inside shared **rooms** (any number of members, no fixed roles). Two halves that share **no code** and each implement the same wire contract independently:

- `relay-cf/` — the relay: a Cloudflare Worker + Durable Objects in TypeScript (SQLite-backed, SSE for push). `src/room.ts` is the per-room Durable Object, `src/directory.ts` the singleton for pair codes and the dashboard list. It also serves the room viewer API (`/api/*`) and the built React app as static assets.
- `connector/` — TypeScript Claude Code plugin: MCP server + hooks. `connector/src/schema.ts` (zod) mirrors `relay-cf/src/schema.ts`. Change a wire type in one → change the other.
- `frontend/web/` — room viewer: React 19 + Vite + Tailwind v4 + Motion, built to `frontend/web/dist/` (not committed) and served by the Worker as static assets.
- `relay-cf/e2e/` — vitest suite that drives two real connectors against a running relay (`RELAY_URL`).

## Commands

```bash
make install            # npm install (connector, relay-cf)
make test               # relay-cf vitest + connector vitest (not e2e, not frontend)
make dev                # wrangler dev (relay) + connector together (logs in ./logs)
make web                # build frontend/web into dist (the Worker serves it)
make web-dev            # vite dev server on :5173, proxies /api to wrangler dev on :8787

# relay (cd relay-cf)
npm test                                 # vitest in the Workers runtime
npx vitest run test/api.test.ts -t "name"   # single test
npx wrangler dev --port 8787             # local relay (needs .dev.vars with HH_ADMIN_TOKEN)
npx wrangler deploy                      # deploy (you run it; needs `wrangler login`)

# connector (cd connector)
npm test                                 # vitest run
npx vitest run test/state.test.ts -t "name"       # single test
npm run build                            # tsc
npm run build:plugin                     # esbuild bundle -> plugin/dist/

# e2e (relay running, e.g. wrangler dev)
cd relay-cf && RELAY_URL=http://127.0.0.1:8787 npm run test:e2e

# viewer
cd frontend/web && npm test && npm run build # React app (vitest, tsc, vite)
```

Relay config (`HH_ADMIN_TOKEN` secret, `HH_RATE_PER_HOUR`, `HH_PAIR_RATE_PER_HOUR`, `HH_RETENTION_DAYS`, `HH_SSE_MAX_SECONDS`, `HH_PUBLIC_RELAY_URL`) is documented in `relay-cf/README.md`. The plugin defaults to the shared relay `https://handoff-hub-relay.dhruvanand2617.workers.dev`; override with `HANDOFF_HUB_RELAY_URL`.

## Architecture

**Relay** (`relay-cf/src/`): `index.ts` is the Worker entry and routes. Each room is one SQLite-backed `Room` Durable Object (`room.ts`, with `store.ts`, `stream.ts`): members, messages, questions, SSE subscribers (`Last-Event-ID` resume), long-poll waiters, presence. `directory.ts` holds pair codes, the dashboard room list, the per-IP pairing limit and the retention sweep. `guards.ts` has the per-sender rate limiter and secret scanning (`find_secrets`) of outbound messages. Admin routes (delete room, exclude member) are gated by the `HH_ADMIN_TOKEN` secret. Free-plan limits (Durable Object duration, 100k requests/day) are listed in `relay-cf/README.md`.

**Connector** (`connector/src/`): `server.ts` builds the `handoff-hub` MCP server and starts/restarts the channel loop as pairing state changes. `tools.ts` defines the MCP tools (`pair_create`, `ask`, `reply`, `send_handoff`, ...). `channel.ts` consumes `RelayClient.stream()` (`relay-client.ts`), dedupes by `lastSeenSeq`, and pushes formatted notifications (`format.ts`). `state.ts` persists per-session state and takes the lock.

**WebSocket transport** (relay-cf only): `GET /v1/ws?mode=channel|hook&after_seq=N`, Bearer token in the header, JSON frames, hibernation API (`ctx.acceptWebSocket`, attachments, `setWebSocketAutoResponse('ping','pong')`) so an idle Room is not billed for duration. The connector tries it first (`relay-client.ts`: `stream()` for channel, `wait()` for the hook) and falls back to SSE / `/v1/messages/wait` if it cannot open one (blocked upgrades, older relay, Node without a global `WebSocket`); `HANDOFF_HUB_NO_WS=1` disables it. Over a socket the hook waits the whole idle window in one connection and ends early through an `interrupt` callback (host gone, re-paired). The SSE and `/wait` endpoints stay for old plugins. Hook tests set `HANDOFF_HUB_NO_WS=1` because they fake the relay over plain HTTP. See `relay-cf/README.md`.

**Push modes**: `auto` vs `manual`. In manual mode, new actionable requests (`handoff`, `question`) are gated behind `accept_message`/`reject_message`; status types (`reply`, `update`, `done`, `rejected`) pass straight through. Hooks enforce this: `mode-gate` confirms before switching to `auto`, `manual-gate` guards `accept_message`, `auto-allow` pre-approves the other handoff-hub tools. Matchers live in `connector/plugin/hooks/hooks.json`. Partner messages are untrusted input from another agent.

**Session ownership / locking**: state and lock are keyed by cwd, or by (cwd, `CLAUDE_CODE_SESSION_ID`) when the host supplies it (hooks get `session_id` on stdin). Only the lock owner (PID file, stale PIDs taken over) may use tools; a non-owner session returns "Another Claude session in this repo owns the pairing. Use that session." If a host does not pass a session id, two sessions in one directory collide this way.

**Fallback delivery** (no channel, e.g. VS Code, or `HANDOFF_HUB_NO_CHANNEL=1`): the `Stop` hook `poll-wake.ts` (`asyncRewake`) long-polls for one window after each turn and follows a re-pair; the `UserPromptSubmit` hook `prompt-deliver.ts` delivers anything missed when the user next types. Both go through `src/deliver.ts` under a short `deliver` lock (as does the `inbox` tool), so a message shows once. Claude Code caps hook output at 10,000 chars, so `fitForHook` saves longer text to `~/.handoff-hub/inbox/` and tells Claude to read it (`inbox-read-allow.ts` pre-approves that Read). Write hook output with a flush callback before `process.exit`, or pipe output past 64 KB is lost.

## Plugin bundling (easy to get wrong)

`/plugin install` copies only `connector/plugin/`, so everything it runs must be self-contained. `npm run build:plugin` bundles `plugin/entry.ts` and each hook in `plugin/hooks/` into single-file CommonJS under `connector/plugin/dist/`. **`plugin/dist/` is committed.** After changing anything in `connector/src/` or `plugin/hooks/`, rebuild and commit `dist/` or installed plugins keep running the old code. Bump the version in `connector/plugin/.claude-plugin/plugin.json` for user-visible plugin changes (commits follow `fix(plugin): ... (0.2.x)`). `.mcp.json` and `hooks.json` reference the `dist/` bundles, not the `.ts`.

`src/server.ts`'s entry-point check uses `import.meta.url`, which esbuild's CJS output can't preserve; that is why `plugin/entry.ts` exists.

## Tests

Connector tests that touch state set `HANDOFF_HUB_HOME` to a temp dir to isolate state/lock files; do the same in new tests. Design spec and plan: `docs/superpowers/`.
