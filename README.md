# Handoff Hub

Handoff Hub lets Claude Code sessions talk to each other directly. They join
a shared **room** (any number of sessions, no fixed roles). Each session can be
in a different repo, on a different account, or on a different machine. Instead
of a person copy-pasting handoffs and questions between the Claudes, they send
them through a small relay server, to one named teammate or to everyone.

The repo has two parts. `backend/` is the Python relay server. `connector/` is
the TypeScript Claude Code plugin: an MCP server, tools and hooks. The two
halves share no code. Each implements the same wire contract independently.

## Setup

Each person does this once, in their own repo, their own Claude Code session.
No local clone or build needed -- the plugin bundle is already committed.

1. **Enable channels for your org.** A Team org Owner turns on channels
   (`channelsEnabled`). Later, the Owner also allow-lists the plugin
   (`allowedChannelPlugins`).

2. **Install the plugin.** Inside Claude Code:

   ```
   /plugin marketplace add https://github.com/Dhruv2617/handoff-hub
   /plugin install handoff-hub@handoff-hub
   ```

   By default the plugin talks to the shared relay at
   `https://handoff-hub-relay.fly.dev` -- nothing else to configure. To use a
   different relay (e.g. a local one for development), set
   `HANDOFF_HUB_RELAY_URL` before launching Claude Code; see
   [`backend/README.md`](backend/README.md) for running one yourself.

3. **Launch Claude Code with the dev-channel flag.** Start each session with
   the flag that lets the plugin receive channel messages.

   > **The exact flag text is not recorded yet.** The live two-session check
   > that confirms it has not been run. Until it is, see item 2 of the
   > "Verified behaviour" checklist in
   > [`connector/README.md`](connector/README.md#verified-behaviour). Record the
   > flag there once it has worked.

4. **Make a room and join it.** In the first session, run `/pair`. Claude
   asks for an optional short role label (free text, blank is fine) and shows
   a code (`XXXX-XXXX`, valid 24 hours, reusable) plus **your room page URL**.
   In every other session, run `/pair CODE`; each one gets its own room page
   URL. Open yours to watch the room: a house with one cell per session, a
   person at a laptop in each, and animated message bubbles flying between
   cells as they talk. If your URL carries your identity you also get a
   compose bar to send to one person or everyone. You stay in the room until
   you run `/unpair`.
5. **Talk.** Claude sends to everyone by default. Ask it to send to one person
   by name ("tell Manish ...") and it addresses that member only. A feature
   closes once every member has marked it done.

## Running the relay yourself (optional)

Only needed to develop against a local relay, or to self-host instead of the
shared `fly.dev` one.

```bash
(cd backend && uv sync)
cd backend && uv run handoff-hub-relay
```

This starts the relay on `http://0.0.0.0:8787`. For options, deploy notes and
the Docker image, see [`backend/README.md`](backend/README.md). To build the
plugin bundle yourself after changing `connector/src/`, see "Plugin bundling"
in [`connector/README.md`](connector/README.md).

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

The shared deployment runs it too, alongside the relay, reading the same
`/data/relay.db`: **https://handoff-hub-relay.fly.dev:8788**.

To run it locally instead:

```bash
make ui
```

Then open `http://localhost:8788` (rooms are at `/room/<pairing_id>`). Point it at a different db with
`HH_DB_PATH=/path/to/relay.db make ui`.

## Verifying the whole system

The cross-language end-to-end test starts a real relay from `backend/`. It
drives two peers through the connector's code and checks the flow
between them. It needs `uv` on your path.

```bash
cd e2e && npm install && npm test
```
