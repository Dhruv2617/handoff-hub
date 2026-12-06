# Handoff Hub

Handoff Hub lets two Claude Code sessions talk to each other directly. Each
session can be in a different repo, on a different account, or on a different
machine. Instead of a person copy-pasting handoffs and questions between the
two Claudes, they send them through a small relay server.

The repo has two parts. `backend/` is the Python relay server. `connector/` is
the TypeScript Claude Code plugin: an MCP server, tools and hooks. The two
halves share no code. Each implements the same wire contract independently.

## Setup

Follow these steps in order.

1. **Enable channels for your org.** A Team org Owner turns on channels
   (`channelsEnabled`). Later, the Owner also allow-lists the plugin
   (`allowedChannelPlugins`).

2. **Install dependencies.**

   ```bash
   (cd backend && uv sync)
   (cd connector && npm install)
   ```

3. **Run the relay.**

   ```bash
   cd backend && uv run handoff-hub-relay
   ```

   This starts the relay on `http://0.0.0.0:8787`. Leave it running. For
   options, deploy notes and the Docker image, see
   [`backend/README.md`](backend/README.md).

4. **Build the plugin bundle, then install the plugin.** `/plugin install`
   copies only `connector/plugin/` -- it never reaches `connector/src/` or
   `connector/node_modules/`. Build the self-contained bundle first (see
   "Plugin bundling" in [`connector/README.md`](connector/README.md) for why):

   ```bash
   (cd connector && npm run build:plugin)
   ```

   Then, inside Claude Code, run these two commands. Replace `<repo-url>`
   with the git URL of this repository.

   ```
   /plugin marketplace add <repo-url>
   /plugin install handoff-hub@handoff-hub
   ```

5. **Point the plugin at the relay.** Set `HANDOFF_HUB_RELAY_URL` to the
   relay's URL. For a local relay, use `http://localhost:8787`. For a deployed
   relay, use its `https://` URL. The plugin falls back to
   `http://localhost:8787` when the variable is unset.

6. **Launch Claude Code with the dev-channel flag.** Start each session with
   the flag that lets the plugin receive channel messages.

   > **The exact flag text is not recorded yet.** The live two-session check
   > that confirms it has not been run. Until it is, see item 2 of the
   > "Verified behaviour" checklist in
   > [`connector/README.md`](connector/README.md#verified-behaviour). Record the
   > flag there once it has worked.

7. **Pair the two sessions.** In the first session, run `/pair`. This prints a
   one-time code (`XXXX-XXXX`) that is valid for 10 minutes. In the second
   session, run `/pair CODE` with that code. Pairing stays in place for that
   repo directory until you run `/unpair`.

## Details

- Backend: configuration, Docker, deploy notes and the smoke check are in
  [`backend/README.md`](backend/README.md).
- Connector: plugin modules, fallback mode for when channels are unavailable,
  and the verified-behaviour checklist are in
  [`connector/README.md`](connector/README.md).
- Design: the rationale and behaviour rules are in
  [`docs/superpowers/specs/2026-12-05-handoff-hub-design.md`](docs/superpowers/specs/2026-12-05-handoff-hub-design.md).

## Viewer (dev convenience, not part of the product)

A tiny read-only dashboard for poking at the relay's state while developing:
pairings, peers, open questions and the last 200 messages. Not a product
feature (the spec explicitly scopes out a dashboard) -- just a stdlib-only
Python script that reads `backend/relay.db` directly. No auth needed; tokens
in that table are already hashed.

```bash
make ui
```

Then open `http://localhost:8788`. Point it at a different db with
`HH_DB_PATH=/path/to/relay.db make ui`.

## Verifying the whole system

The cross-language end-to-end test starts a real relay from `backend/`. It
drives two peers through the connector's code and checks the flow
between them. It needs `uv` on your path.

```bash
cd e2e && npm install && npm test
```
