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

## Tests

```bash
npm test
```
