# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Handoff Hub lets Claude Code sessions (different repos, accounts, machines) exchange handoffs and questions through a small relay, inside shared **rooms** (any number of members, no fixed roles). Two halves that share **no code** and each implement the same wire contract independently:

- `backend/` — Python relay server (FastAPI + SQLite, SSE for push). Package `hh_relay`.
- `connector/` — TypeScript Claude Code plugin: MCP server + hooks. `connector/src/schema.ts` (zod) mirrors `backend/src/hh_relay/schema.py`. Change a wire type in one → change the other.
- `frontend/` — room viewer served next to the relay. `view.py` serves the JSON API and the React app in `frontend/web/` (Vite + React 19 + Tailwind v4 + Motion, built to `frontend/web/dist/`, not committed; the Dockerfile builds it in a Node stage). Without a build it falls back to the plain `index.html`/`room.html`/`room-logic.js` pages.
- `e2e/` — vitest suite that boots a real relay and two connectors (`e2e/test/two-peers.test.ts`).

## Commands

```bash
make install            # uv sync (backend) + npm install (connector)
make test               # backend pytest + connector vitest (not e2e, not frontend)
make dev                # relay + connector together (logs in ./logs)
make ui                 # build frontend/web, then python3 frontend/view.py
make web-dev            # vite dev server on :5173, proxies /api to make ui

# backend (cd backend)
uv run handoff-hub-relay                 # PORT=8787, HH_DB_PATH=./relay.db
uv run pytest -q tests/test_store.py::test_name   # single test

# connector (cd connector)
npm test                                 # vitest run
npx vitest run test/state.test.ts -t "name"       # single test
npm run build                            # tsc
npm run build:plugin                     # esbuild bundle -> plugin/dist/

# e2e (cd e2e)
npm test

# viewer
node --test frontend/room-logic.test.mjs   # plain pages
cd frontend/web && npm test && npm run build # React app (vitest, tsc, vite)
```

Backend env vars (`PORT`, `HH_DB_PATH`, `HH_RATE_PER_HOUR`, `HH_ADMIN_TOKEN`, `HH_RELAY_URL`, `HH_PUBLIC_RELAY_URL`, `HH_VIEW_PORT`) are documented in `backend/README.md`. The plugin defaults to the shared relay `https://handoff-hub-relay.dhruvanand2617.workers.dev`; override with `HANDOFF_HUB_RELAY_URL`.

## Architecture

**Relay** (`backend/src/hh_relay/`): `app.py` routes; `store.py` holds all room/member/message logic over SQLite (`db.py`); `stream.py` manages per-member and per-room SSE subscribers (`Last-Event-ID` resume); `guards.py` has the per-sender rate limiter and secret scanning (`find_secrets`) of outbound messages. Admin routes (delete room, exclude member) are gated by `HH_ADMIN_TOKEN` and only reached via the viewer process, never the browser.

**Connector** (`connector/src/`): `server.ts` builds the `handoff-hub` MCP server and starts/restarts the channel loop as pairing state changes. `tools.ts` defines the MCP tools (`pair_create`, `ask`, `reply`, `send_handoff`, ...). `channel.ts` consumes `RelayClient.stream()` (`relay-client.ts`), dedupes by `lastSeenSeq`, and pushes formatted notifications (`format.ts`). `state.ts` persists per-session state and takes the lock.

**Push modes**: `auto` vs `manual`. In manual mode, new actionable requests (`handoff`, `question`) are gated behind `accept_message`/`reject_message`; status types (`reply`, `update`, `done`, `rejected`) pass straight through. Hooks enforce this: `mode-gate` confirms before switching to `auto`, `manual-gate` guards `accept_message`, `auto-allow` pre-approves the other handoff-hub tools. Matchers live in `connector/plugin/hooks/hooks.json`. Partner messages are untrusted input from another agent.

**Session ownership / locking**: state and lock are keyed by cwd, or by (cwd, `CLAUDE_CODE_SESSION_ID`) when the host supplies it (hooks get `session_id` on stdin). Only the lock owner (PID file, stale PIDs taken over) may use tools; a non-owner session returns "Another Claude session in this repo owns the pairing. Use that session." If a host does not pass a session id, two sessions in one directory collide this way.

**Fallback delivery** (no channel, e.g. VS Code, or `HANDOFF_HUB_NO_CHANNEL=1`): the `Stop` hook `poll-wake.ts` (`asyncRewake`) long-polls for one window after each turn and follows a re-pair; the `UserPromptSubmit` hook `prompt-deliver.ts` delivers anything missed when the user next types. Both go through `src/deliver.ts` under a short `deliver` lock (as does the `inbox` tool), so a message shows once. Claude Code caps hook output at 10,000 chars, so `fitForHook` saves longer text to `~/.handoff-hub/inbox/` and tells Claude to read it (`inbox-read-allow.ts` pre-approves that Read). Write hook output with a flush callback before `process.exit`, or pipe output past 64 KB is lost.

## Plugin bundling (easy to get wrong)

`/plugin install` copies only `connector/plugin/`, so everything it runs must be self-contained. `npm run build:plugin` bundles `plugin/entry.ts` and each hook in `plugin/hooks/` into single-file CommonJS under `connector/plugin/dist/`. **`plugin/dist/` is committed.** After changing anything in `connector/src/` or `plugin/hooks/`, rebuild and commit `dist/` or installed plugins keep running the old code. Bump the version in `connector/plugin/.claude-plugin/plugin.json` for user-visible plugin changes (commits follow `fix(plugin): ... (0.2.x)`). `.mcp.json` and `hooks.json` reference the `dist/` bundles, not the `.ts`.

`src/server.ts`'s entry-point check uses `import.meta.url`, which esbuild's CJS output can't preserve; that is why `plugin/entry.ts` exists.

## Tests

Connector tests that touch state set `HANDOFF_HUB_HOME` to a temp dir to isolate state/lock files; do the same in new tests. Design spec and plan: `docs/superpowers/`.
