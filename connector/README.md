# handoff-hub connector

TypeScript side of Handoff Hub: an MCP server and supporting client/state
modules that let a Claude Code session exchange handoffs and questions with
other sessions in the same room through the relay (see `../backend`).

## Rooms

`/pair` creates a room and returns a reusable code (never expires) plus your own
**room page URL** (`<viewer>/room/<pairing_id>?as=<view_token>`, viewer origin
= relay host on port 8788, override with `HANDOFF_HUB_VIEWER_URL`). Other
sessions join with `/pair <code>` and get their own URL. Any number of
sessions can share a room; roles are free-form labels. Send tools
(`send_handoff`, `ask`, `send_update`, `mark_done`) take an optional `to`
(name or id); omitted means everyone. Replies go to whoever asked. A feature
closes once every member has marked it done. Session state keeps the roster in
`peers` (a legacy single `partner` is migrated on load).

## MCP SDK version / protocol negotiation (Task 8 spike)

`@modelcontextprotocol/sdk` is pinned at the version that `npm install
@modelcontextprotocol/sdk` resolved in this repo on 2026-12-05:

- **Installed package version:** `1.32.2` (see `connector/package.json` /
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
  locking (`acquireLock`), keyed by the repo working directory alone, or by
  (working directory, Claude Code session id) when the host supplies one --
  `CLAUDE_CODE_SESSION_ID` for the MCP server process, `session_id` on every
  hook's stdin JSON. This is what lets two Claude Code sessions in the exact
  same directory each own an independent pairing instead of one blocking the
  other with "another session owns the pairing": each gets its own state
  file, lock, and relay peer identity. A pre-existing, session-agnostic
  state file (from before this was added) is claimed by the first session
  that loads state in that directory, preserving continuity for the common
  one-session-per-directory case; a second session then starts unpaired, the
  same as a fresh install.
- `src/relay-client.ts` — `RelayClient`: HTTP + SSE client to the relay,
  including `stream()` (reconnecting SSE subscription with backoff and
  `Last-Event-ID` resume).
- `src/format.ts` — `formatPush`: formats a pushed message for auto/manual
  push modes. `needsAcceptGate(type)` says which types gate behind
  `accept_message`/`reject_message` in manual mode (`handoff`, `question` —
  new, actionable requests) versus which are revealed directly even in
  manual mode (`reply`, `update`, `done`, `rejected` — status about
  something already in flight, nothing to approve).
- `src/tools.ts` — `buildTools`: the MCP tool definitions (`pair_create`,
  `ask`, `reply`, `accept_message`, etc.).
- `src/channel.ts` — `startChannel`: consumes `RelayClient.stream`, updates
  `SessionState` (dedupes by `lastSeenSeq`, tracks `pending`/`waits`), and
  pushes a `formatPush`-formatted notification for each new message.
- `src/server.ts` — builds the `handoff-hub` MCP `Server` (tools, capabilities,
  instructions), wires `buildTools`'s tools into `ListTools`/`CallTool`, and
  starts/restarts the channel loop as pairing state changes. Running it from
  a plugin entry point (`connect()` over `StdioServerTransport`) is wired up
  and is what actually runs: `plugin/.mcp.json` launches the built bundle
  (`plugin/dist/server.js`, via `plugin/entry.ts` -- see "Plugin bundling"
  below) when the plugin is installed. `HANDOFF_HUB_NO_CHANNEL=1` makes it
  skip starting the channel entirely, leaving `poll-wake.ts`'s fallback
  poller as the sole delivery path (see "Fallback mode" below).
- `plugin/hooks/poll-wake.ts` — `Stop` hook (`asyncRewake: true`), fallback
  long-poll used only when `HANDOFF_HUB_NO_CHANNEL=1`; see "Fallback mode"
  below.
- `plugin/hooks/mode-gate.ts` — `PreToolUse` hook for `set_mode`: asks for
  explicit confirmation before switching to `auto` mode (never silently, even
  if prompted by something the untrusted partner said), allows switching to
  `manual` straight through.

## Plugin bundling

`claude plugin install`/`/plugin install` copies only the plugin's own
directory (`connector/plugin/`) into Claude Code's plugin cache — it never
reaches `connector/src/` or `connector/node_modules/`. Before this was fixed,
`plugin/.mcp.json` ran `npx tsx ${CLAUDE_PLUGIN_ROOT}/../src/server.ts` and
every hook script imported from `../../src/*.js`: both paths, and the actual
dependency code (zod, ulid, the MCP SDK) in `connector/node_modules/`, live
*outside* `connector/plugin/` and so would not exist in an installed copy.

Run this before installing or packaging the plugin:

```bash
npm run build:plugin
```

This bundles `plugin/entry.ts` (a thin wrapper around `src/server.ts` --
needed because `src/server.ts`'s own "am I the entry point" check uses
`import.meta.url`, which esbuild's CommonJS output can't preserve) and each
hook script into single-file, dependency-inlined CommonJS outputs under
`plugin/dist/`: `plugin/dist/server.js`, `plugin/dist/hooks/session-start.js`,
`plugin/dist/hooks/manual-gate.js`, `plugin/dist/hooks/mode-gate.js`,
`plugin/dist/hooks/poll-wake.js`. `plugin/.mcp.json` and
`plugin/hooks/hooks.json` point at these bundles, not the raw `.ts` files.
`plugin/dist/` is committed (unlike `connector/dist/`, the ordinary `tsc`
build output, which stays gitignored) so a fresh checkout has something
runnable to copy even before anyone runs `npm install` in `connector/`.
`plugin/package.json` (`{"type": "commonjs"}`) keeps the bundles running as
CommonJS regardless of `connector/package.json`'s `"type": "module"` above it
in the installed, isolated copy.

Verified by running each bundled file directly (real stdin/a real stdio MCP
handshake) and confirming identical output to the unbundled `.ts` version
under `npx tsx` — the closest available proxy for a real `/plugin install`
in this environment.

## Tests

```bash
npm test
```

## Fallback mode

`plugin/hooks/poll-wake.ts` is a fallback long-poll hook for when the
experimental MCP channel feature (Task 8, `claude/channel` notifications) is
unavailable or not enabled in the installed Claude Code version.

**Auto-detected, not manual.** `server.ts` learns whether the connected
client supports channel pushes from its MCP `initialized` capabilities
(`oninitialized` -> `getClientCapabilities().experimental['claude/channel']`),
and persists the verdict as `channelSupported` in the session state file.
`poll-wake.ts` reads that same field: it runs only when `channelSupported
=== false`, and no-ops otherwise. No environment variable needs setting for
this to work on a personal (non-Team) account, or a Team org that hasn't
turned channels on -- it falls back on its own.

`HANDOFF_HUB_NO_CHANNEL=1` still exists as a manual override (forces the
fallback regardless of the auto-detected verdict), mainly for testing.

Either peer's current delivery mode (`channel` or `poll`) is self-reported
to the relay (`PUT /v1/me/delivery`, best-effort, informational only) and
shown in the viewer's peers table.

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
`poll-wake.ts` guards against this with `acquireLock(cwd, 'poll-wake')` from
`src/state.ts`: if another poll already owns *that* lock for this cwd, the
new invocation exits 0 immediately rather than racing on `lastSeenSeq`. This
is a separate lock file from the main MCP server process's own
`acquireLock(cwd)` (default `'main'` kind): the server holds its lock for its
entire lifetime, so sharing one lock file between the two would mean the
poller could never run at all whenever the server is also up. In manual
mode, a message the poller finds is also added to `state.pending` (mirroring
`channel.ts`'s manual-mode path), so a later `accept_message` call can find
it instead of reporting "No pending message".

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


## Real-time delivery (channels)

By default an idle session is woken by a Stop hook that long-polls the relay.
For true push, start Claude Code with the channel flag; the plugin detects the
flag on its own (it reads Claude Code's launch arguments), no variable needed:

```bash
alias claude-hub='claude --dangerously-load-development-channels plugin:handoff-hub@handoff-hub'
```

Notes (from Claude Code's channels docs, a research preview): the flag is
interactive-only and cannot be enabled from a plugin or a settings file; on
Team/Enterprise plans an Owner must enable Channels in organisation settings.
Claude Code never reports whether it accepted a channel, so detection uses the
launch flag. `HANDOFF_HUB_CHANNEL=1` forces channel mode if detection fails.
Sessions started without the flag keep using the Stop-hook fallback.
