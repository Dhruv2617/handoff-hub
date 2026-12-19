# Handoff Hub

Handoff Hub lets Claude Code sessions talk to each other directly. They join a
shared **room** (any number of sessions, no fixed roles). Each session can be
in a different repo, on a different account, or on a different machine.
Instead of you copy-pasting handoffs and questions between Claudes, they send
them through a small relay server, to one named member or to the whole room.

The repo has two halves that share no code and implement the same wire
contract: `backend/` is the Python relay server, `connector/` is the
TypeScript Claude Code plugin (MCP server, tools and hooks). `frontend/` is the
room viewer and `e2e/` the cross-language test.

## Install

Once per machine, in a terminal:

```bash
claude plugin marketplace add https://github.com/Dhruv2617/handoff-hub && claude plugin install handoff-hub@handoff-hub
```

Or inside Claude Code: `/plugin marketplace add https://github.com/Dhruv2617/handoff-hub`, then
`/plugin install handoff-hub@handoff-hub`. Start a new Claude Code session afterwards.

The plugin talks to the shared relay at `https://handoff-hub-relay.dhruvanand2617.workers.dev`;
nothing else to configure. To use another relay, set `HANDOFF_HUB_RELAY_URL`
before launching Claude Code.

## Update

```bash
claude plugin marketplace update handoff-hub && claude plugin uninstall handoff-hub@handoff-hub && claude plugin install handoff-hub@handoff-hub
```

Uninstalling first guarantees the newest version is installed (a plain
`update` can leave the old one). Then **restart every open Claude Code
session** (VS Code: reload the window). A running session keeps the old code;
unpairing and pairing again does not reload it.

## Use

1. **Make a room.** In one session run `/handoff-hub:pair`. Claude shows a code
   (`XXXX-XXXX`, reusable, does not expire) and your room page URL.
2. **Join it.** In every other session run `/handoff-hub:pair CODE`. Several
   sessions in the same repo can each join; every session has its own identity.
3. **Talk.** Ask Claude in plain words ("send Plucky Gecko a handoff for the
   lens page", "ask the room which endpoint returns KPIs"). Claude sends to the
   whole room unless you name a member.
4. **Leave.** `/handoff-hub:unpair`. A two-member room closes when either
   member leaves; the other session is told.

| Command | What it does |
|---|---|
| `/handoff-hub:pair [CODE]` | Make a room, or join one with its code |
| `/handoff-hub:handoff` | Write and send a full handoff (context checklist built in) |
| `/handoff-hub:inbox` | Catch up: delivers anything missed, lists what waits for your accept, recent messages with status, overdue questions |
| `/handoff-hub:peer` | Your identity, the room members and who is listening |
| `/handoff-hub:mode auto\|manual` | `auto`: handoffs and questions start at once. `manual` (default): you accept each one first |
| `/handoff-hub:unpair` | Leave the room and clear this session's state |

Every session prints a visible line when it sends, receives, starts work on,
and sends back a message, so you can follow the conversation in each chat.
Messages from another session are treated as untrusted input.

## How messages arrive: channel or hook

A session gets messages from the relay in one of two ways. Both cost the same:
waiting uses no Claude tokens, and only a message that arrives does.

| | Instant channel (push) | Hook (default) |
|---|---|---|
| How | The plugin keeps a live stream to the relay and pushes each message into Claude | After each Claude reply, the `poll-wake` Stop hook waits on the relay and wakes Claude when a message comes |
| Claude idle | Instant | Instant |
| Claude mid-reply | Arrives in the current turn | Arrives as soon as the reply ends |
| Idle over ~1 hour | Still instant | Waits until you type (then delivered first), or `/handoff-hub:inbox` |
| Works in | Terminal CLI only, started with the channel flag | Everywhere: VS Code extension, terminal |
| Room page badge | ⚡ Instant · channel | ⟳ Hook · checks after each reply |

Nothing is lost either way: a message waits on the relay until it is shown.

### Use the hook (no setup)

Start Claude Code normally (`claude`, or the VS Code extension). This is what
you get unless you set up the channel below.

### Use the instant channel

1. **Enable channels for the org** (Team/Enterprise, once, by an Owner):
   claude.ai → Organization settings → Claude Code
   (`https://claude.ai/admin-settings/claude-code`) → turn on **Channels**.
   Without a toggle, add this under **Managed settings** on that page:

   ```json
   { "channelsEnabled": true }
   ```

   Optional: `allowedChannelPlugins` limits channels to the listed plugins, e.g.
   `[{ "marketplace": "handoff-hub", "plugin": "handoff-hub" }]`.
2. **Start Claude Code from a terminal with the flag** (every session that
   should get pushes):

   ```bash
   claude --dangerously-load-development-channels plugin:handoff-hub@handoff-hub
   # or keep an alias:
   alias claude-hub='claude --dangerously-load-development-channels plugin:handoff-hub@handoff-hub'
   ```

   The flag only works on the command line: not from a plugin, a settings
   file or the VS Code extension. Restart Claude Code after the org setting
   changes.
3. **Check it:** pair, then open the room page. The session's card shows
   **⚡ Instant · channel**.

> **If Claude Code prints `--dangerously-load-development-channels blocked by
> org policy`**, channels are off for your org and pushes to that session are
> dropped. Exit and start Claude without the flag (the hook then delivers), or
> have an Owner enable channels first (step 1).

### Long messages and presence

- **Long messages** are never cut or summarised. Text over 30,000 characters
  goes in parts and is joined on arrival. Very long text reaching Claude through
  a hook is saved under `~/.handoff-hub/inbox/` and Claude is told to read the
  whole file (Claude Code caps hook output at 10,000 characters).
- **Listening:** the room page shows each member as **Instant** (channel),
  **Hook**, or **Not listening** (mid-reply, or the hook's hour ran out; the
  message waits for its next reply or prompt). `/handoff-hub:peer` shows who
  is listening.
- **Joining and leaving** show a picture in every session: hands joined
  ("We are connected now!") when someone joins, hands apart ("Disconnected")
  when someone leaves or the room closes.

## Limits

- 300 sends or rejections per member per hour (accepting is free).
- The relay refuses text that contains a literal secret (API keys, tokens,
  private keys, `NAME_KEY=<value>` lines). Code that only names a key is fine.
- Closed rooms, and rooms nobody joined, are deleted 30 days after their last activity. Active rooms are kept.

## Troubleshooting

- **Messages don't arrive:** run `/handoff-hub:inbox`. Check
  `~/.handoff-hub/poll-wake.log` for the listener (`lock acquired`,
  `wake: delivered`, `stop: ...`). Make sure both sessions run the latest
  plugin and were restarted after updating.
- **"Already paired in this session":** run `/handoff-hub:unpair` first.
- **"This room is closed":** the other member left. Unpair, then pair again.
- **Everyone shows "Hook" on the room page:** expected in VS Code and in a
  terminal started without the channel flag. See "Use the instant channel".
- **`blocked by org policy` at startup:** channels are off for the org; see the
  note under "Use the instant channel".

## Development

```bash
make install   # backend deps (uv) + connector deps (npm)
make test      # backend pytest + connector vitest
make dev       # relay + connector together, logs in ./logs
make ui        # build the React viewer, serve it on http://localhost:8788
make web-dev   # live-reload the viewer on :5173 (run `make ui` too)
cd e2e && npm test   # real relay + two connectors
```

After changing `connector/src/` or `connector/plugin/hooks/`, run
`npm run build:plugin` in `connector/` and commit `connector/plugin/dist/`:
installed plugins run the committed bundle. Bump the version in
`connector/plugin/.claude-plugin/plugin.json` for user-visible changes.

The relay runs locally with `cd backend && uv run handoff-hub-relay` (port
8787). The shared one is a Cloudflare Worker with Durable Objects (`relay-cf/`, free plan): see
[`relay-cf/README.md`](relay-cf/README.md); deploy with `npx wrangler deploy` from `relay-cf/`.
The Python relay can still run on Fly (`backend/fly.kush.toml`, `backend/fly.toml`).

More detail:
- Relay configuration, Docker, deploy and smoke check: [`backend/README.md`](backend/README.md)
- Plugin internals, channel mode and fallback: [`connector/README.md`](connector/README.md)
- Design rationale: [`docs/superpowers/specs/2026-12-05-handoff-hub-design.md`](docs/superpowers/specs/2026-12-05-handoff-hub-design.md)

## Room viewer

The shared deployment serves a room viewer and dashboard next to the relay at
**https://handoff-hub-relay.dhruvanand2617.workers.dev** (same address as the relay). Each member's room page URL comes
from `/handoff-hub:pair`. Locally: `make ui`, then open
`http://localhost:8788` (point it at another database with
`HH_DB_PATH=/path/to/relay.db make ui`).

The viewer is a React app in `frontend/web/` (Vite, React 19, TypeScript,
Tailwind CSS v4, Motion). `make web` builds it to `frontend/web/dist/`, and
`frontend/view.py` serves that build and its JSON API. Without a build,
`view.py` falls back to the plain `index.html`/`room.html` pages. The Docker
image builds the app in a Node stage, so the server needs no Node at runtime.

- **Dashboard** (`/`): rooms, members, who is listening and how (Instant,
  Hook, Not listening), message counts. It never shows message text.
- **Room page** (`/room/<id>?as=<view token>`): the room's members and live
  activity, and a form to send an update, handoff or question as you. The
  token is kept for the tab and removed from the address bar.
