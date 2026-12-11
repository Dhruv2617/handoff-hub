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

The plugin talks to the shared relay at `https://handoff-hub-relay.fly.dev`;
nothing else to configure. To use another relay, set `HANDOFF_HUB_RELAY_URL`
before launching Claude Code.

## Update

```bash
claude plugin marketplace update handoff-hub && claude plugin update handoff-hub@handoff-hub
```

Then **restart every open Claude Code session** (VS Code: reload the window).
A running session keeps the old code; unpairing and pairing again does not
reload it. If `update` leaves the old version installed, uninstall and install
instead:

```bash
claude plugin marketplace update handoff-hub && claude plugin uninstall handoff-hub@handoff-hub && claude plugin install handoff-hub@handoff-hub
```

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

## How messages arrive

- **Push (CLI with channels).** Start Claude Code with
  `claude --dangerously-load-development-channels plugin:handoff-hub@handoff-hub`
  (on Team/Enterprise an Owner must enable channels). Messages arrive live,
  even mid-task.
- **Without channels (default, and always in the VS Code extension).** After
  each turn a background hook listens for up to an hour and wakes Claude when
  a message arrives. If nothing was listening (session idle longer than that),
  the message waits on the relay and is delivered with your next prompt, or by
  `/handoff-hub:inbox`. Nothing is lost.
- **Long messages** are never cut or summarised. Text over 30,000 characters
  goes in parts and is joined on arrival. Very long text reaching Claude through
  a hook is saved under `~/.handoff-hub/inbox/` and Claude is told to read the
  whole file (Claude Code caps hook output at 10,000 characters).
- **"Online"** in `/handoff-hub:peer` means that session is listening right
  now. "Not listening" only means the message will wait for its next turn.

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
8787). The shared one is on Fly: `fly deploy --config backend/fly.toml --dockerfile backend/Dockerfile`.

More detail:
- Relay configuration, Docker, deploy and smoke check: [`backend/README.md`](backend/README.md)
- Plugin internals, channel mode and fallback: [`connector/README.md`](connector/README.md)
- Design rationale: [`docs/superpowers/specs/2026-12-05-handoff-hub-design.md`](docs/superpowers/specs/2026-12-05-handoff-hub-design.md)

## Room viewer

The shared deployment serves a room viewer and dashboard next to the relay at
**https://handoff-hub-relay.fly.dev:8788**. Each member's room page URL comes
from `/handoff-hub:pair`. Locally: `make ui`, then open
`http://localhost:8788` (point it at another database with
`HH_DB_PATH=/path/to/relay.db make ui`).

The viewer is a React app in `frontend/web/` (Vite, React 19, TypeScript,
Tailwind CSS v4, Motion). `make web` builds it to `frontend/web/dist/`, and
`frontend/view.py` serves that build and its JSON API. Without a build,
`view.py` falls back to the plain `index.html`/`room.html` pages. The Docker
image builds the app in a Node stage, so the server needs no Node at runtime.

- **Dashboard** (`/`): rooms, members, who is listening, message counts. It
  never shows message text.
- **Room page** (`/room/<id>?as=<view token>`): the room's members and live
  activity, and a form to send an update, handoff or question as you. The
  token is kept for the tab and removed from the address bar.
