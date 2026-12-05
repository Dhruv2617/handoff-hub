# handoff-hub frontend

TypeScript side of Handoff Hub: an MCP server and supporting client/state
modules that let a Claude Code session exchange handoffs and questions with
a paired partner session through the relay (see `../backend`).

## MCP SDK version / protocol negotiation (Task 8 spike)

`@modelcontextprotocol/sdk` is pinned at the version that `npm install
@modelcontextprotocol/sdk` resolved in this repo on 2026-12-05:

- **Installed package version:** `1.32.2` (see `frontend/package.json` /
  `package-lock.json`).
- **`LATEST_PROTOCOL_VERSION`** exported by this version's `types.js`:
  `2025-11-25`.
- **`SUPPORTED_PROTOCOL_VERSIONS`**: `['2025-11-25', '2025-06-18',
  '2025-03-26', '2024-11-05', '2024-10-07']`.
- Confirmed by an actual `Server`/`Client` handshake over an in-memory
  transport pair (not just reading the constant): the connection completed
  and a `server.notification({ method: 'notifications/claude/channel',
  params: {...} })` call with an arbitrary method name and params object was
  received intact on the client side. This confirms `notification()` is not
  restricted to the SDK's built-in notification types.

`2025-11-25` is older than the plan's `2026-07-28` cutoff, so **no explicit
pin via `supportedProtocolVersions`/`versionNegotiation` was needed** for
this version. If a future `npm update` moves the installed SDK to a version
whose `LATEST_PROTOCOL_VERSION` reaches or passes `2026-07-28`, this must be
re-checked and an explicit older version pinned in `package.json` (or the
SDK's protocol-version config used, once confirmed against its actual API at
that time).

## Capabilities

The server declares:

```ts
{ tools: {}, experimental: { 'claude/channel': {} } }
```

It never declares `'claude/channel/permission'` — this would let the server
silently defer tool-permission prompts to the paired partner session, which
is explicitly forbidden by the project's safety design. `channel.test.ts`
asserts this directly.

## Modules

- `src/schema.ts` — zod schemas mirroring the relay's wire types.
- `src/ids.ts` — ULID generation.
- `src/state.ts` — `SessionState` persistence (`loadState`/`saveState`) and
  single-owner locking (`acquireLock`) per repo working directory.
- `src/relay-client.ts` — `RelayClient`: HTTP + SSE client to the relay,
  including `stream()` (reconnecting SSE subscription with backoff and
  `Last-Event-ID` resume).
- `src/format.ts` — `formatPush`: formats a pushed message for auto/manual
  push modes; never leaks raw message text in manual mode.
- `src/tools.ts` — `buildTools`: the MCP tool definitions (`pair_create`,
  `ask`, `reply`, `accept_message`, etc.).
- `src/channel.ts` — `startChannel`: consumes `RelayClient.stream`, updates
  `SessionState` (dedupes by `lastSeenSeq`, tracks `pending`/`waits`), and
  pushes a `formatPush`-formatted notification for each new message.
- `src/server.ts` — builds the `handoff-hub` MCP `Server` (tools, capabilities,
  instructions), wires `buildTools`'s tools into `ListTools`/`CallTool`, and
  starts/restarts the channel loop as pairing state changes. Actually running
  it from a plugin entry point (`connect()` over `StdioServerTransport`) is
  wired but not invoked anywhere yet — that's Task 9 (plugin packaging).
- `plugin/hooks/poll-wake.ts` — `Stop` hook (`asyncRewake: true`), fallback
  long-poll used only when `HANDOFF_HUB_NO_CHANNEL=1`; see "Fallback mode"
  below.

## Tests

```bash
npm test
```

## Fallback mode

`plugin/hooks/poll-wake.ts` is a fallback long-poll hook for when the
experimental MCP channel feature (Task 8, `claude/channel` notifications) is
unavailable or not enabled in the installed Claude Code version. It is
strictly opt-in: it no-ops (exits 0 immediately, no network call) unless the
environment variable `HANDOFF_HUB_NO_CHANNEL=1` is set.

**Step 1 spike finding.** Source: the official Claude Code hooks reference,
<https://code.claude.com/docs/en/hooks>, as fetched by a research agent this
session:

- `Stop` (not `SessionStart`) is the correct event to register this hook
  under. `Stop` fires every time Claude's turn ends, so it is re-armed
  automatically after each turn with no self-rescheduling needed.
  `SessionStart` only fires once, at session start or resume — it would not
  re-run the long-poll after every subsequent turn, so it cannot drive a
  per-turn fallback poller.
- The hook is registered with `asyncRewake: true`. Combined with exiting
  code `2`, this wakes the (possibly idle) Claude session immediately: the
  hook's stderr (or stdout if stderr is empty) is delivered to Claude as a
  system reminder. This is why `poll-wake.ts` writes each
  `formatPush(...).content` to stderr before exiting 2.
- Exit `0` on timeout (nothing to report) delivers any async hook output on
  the *next* conversation turn; with no output at all (the timeout case),
  nothing is delivered and the session simply stays idle until the next
  `Stop` re-arms the hook.
- Unlike plain `async` hooks, `timeout` *is* enforced on `asyncRewake` hooks:
  Claude Code kills the hook process if it runs past the configured
  `timeout`. Since the relay-side long-poll itself uses a 600s timeout
  (`/v1/messages/wait?after_seq={lastSeenSeq}&timeout=600`), the hook's own
  registered `timeout` in `hooks.json` is set well above that (`630` seconds)
  so Claude Code never kills the poll before the relay's own timeout can
  fire first.
- The per-event `asyncRewake` support list isn't published anywhere; this
  was empirically confirmed (not assumed) by actually registering a `Stop`
  hook with `asyncRewake: true` in `plugin/hooks/hooks.json` and running the
  test suite's real subprocess invocations of it successfully (see
  `test/hooks.test.ts`'s `poll-wake.ts` tests) — local validation accepted
  this combination without error.
- Background/non-goal note: `claude -p` (headless mode) kills still-running
  async hooks at teardown; not directly relevant to this implementation.

Overlapping-poll guard: since `Stop` re-arms the hook every turn, two polls
could in principle overlap if a previous one hasn't returned yet.
`poll-wake.ts` guards against this with `acquireLock(cwd)` from
`src/state.ts` (the same single-owner lock file used elsewhere): if another
poll already owns the lock for this cwd, the new invocation exits 0
immediately rather than racing on `lastSeenSeq`.

## Verified behaviour

Steps 2–4 of the brief (the automatable `poll-wake.ts` unit test) are
covered by `test/hooks.test.ts` and pass under `npm test`.

Step 5 of the brief is a **live, two-terminal manual check** against a real
backend relay and two real Claude Code sessions. This requires spawning
interactive Claude Code sessions and driving `/pair` by hand — it cannot be
done by an automated agent in this environment, and the results below have
**not** been fabricated or simulated. This section is the checklist a human
operator should run through and fill in; none of it has been executed yet:

1. **NOT VERIFIED** — requires a human running two real Claude Code sessions
   against a live backend relay; see steps above. (`cd backend && uv run
   handoff-hub-relay` starts the relay.)
2. **NOT VERIFIED** — requires a human running two real Claude Code sessions
   against a live backend relay; see steps above. (Terminal A: launch Claude
   Code with the dev-channel flag the current docs require — record the
   exact flag/form that worked here once run — then `/pair`.)
3. **NOT VERIFIED** — requires a human running two real Claude Code sessions
   against a live backend relay; see steps above. (Terminal B: same launch,
   then `/pair CODE`.)
4. **NOT VERIFIED** — requires a human running two real Claude Code sessions
   against a live backend relay; see steps above. (A sends a handoff.
   Expected: B, idle with nothing typed, wakes and starts work (auto) or
   shows the permission prompt (manual).)
5. **NOT VERIFIED** — requires a human running two real Claude Code sessions
   against a live backend relay; see steps above. (While B is busy on a long
   task, A sends a question. Expected: delivered after B's current turn, not
   mid-tool-call.)
6. **NOT VERIFIED** — requires a human running two real Claude Code sessions
   against a live backend relay; see steps above. (Both call `ask(wait=true)`
   at the same time. Expected: each wakes on the other's question, answers
   it, both finish — no deadlock.)
7. **NOT VERIFIED** — requires a human running two real Claude Code sessions
   against a live backend relay; see steps above. (Close B, send 3 messages
   from A, reopen B. Expected: `SessionStart` lists 3 unread, each pushed
   exactly once.)
