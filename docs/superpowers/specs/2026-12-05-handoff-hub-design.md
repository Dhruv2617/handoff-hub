# Handoff Hub — Design Spec

Date: 2026-12-05
Demo: https://claude.ai/artifact/81jXfwofLgBMgxek6z24sg
Research: `reports/Cross repo Claude agent communication.md`

## Problem

Two developers build one feature in two repos (backend, frontend), each with their own Claude Code session and their own Claude account. Today they copy-paste handoffs and clarification questions between the two Claudes. Handoff Hub lets the two sessions talk directly.

## Scope (v1)

- Exactly two peers per pairing. No team lead, no dashboard.
- Three ways to work, all with the same mechanics: backend first, frontend first, both in parallel.
- Local Claude Code sessions. Cloud sessions are out of scope for v1.

## Components

1. **Relay server**, hosted by the team: pairing codes, message storage, question table, live stream, and guards.
2. **Connector**: a stdio MCP server running inside each Claude Code session. It provides tools, pushes incoming messages into the session as a Claude Code channel, and stores pairing state per repo directory.
3. **Plugin**: packages the connector together with slash commands and hooks (SessionStart inbox, PreToolUse manual gate, fallback poller).

## Behaviour

- **Pairing.** `/pair` creates a one-time code: format `XXXX-XXXX`, valid 10 minutes, usable once. `/pair CODE` joins with that code. Pairing persists per repo directory until `/unpair`, so reopening Claude in the repo reconnects automatically.
- **Listening.** After pairing, the session receives messages without the user typing anything. Each case:
  - Idle session: the message wakes it.
  - Busy session: the message is delivered when the current turn ends.
  - Closed session: the relay keeps the message, and the SessionStart hook shows the inbox next time.
- **Default rule.** A `handoff` from the paired session means "start work on it".
- **Message types.** `handoff`, `question`, `reply`, `update`, `done`, `rejected`.
- **Ids.**
  - `msg_id`: a ULID assigned by the relay.
  - `seq`: counts up per sender.
  - `question_id`: `<prefix>-Q<n>`, where the prefix is the first letter of the sender's name, uppercase. If both names start with the same letter, the joiner gets the first two letters.
  - `in_reply_to`: required on every reply.
  - `supersedes`: required when replying to a question that already has an answer.
  - `client_msg_id`: used to drop duplicate sends.
- **Question table.** Kept per pairing and feature. Each question is `open`, `answered` or `rejected`.
- **Modes.** Each person sets their own mode, and it applies only to incoming messages.
  - **Manual:** the session sees only a summary. Claude must call `accept_message`, which always triggers a Claude Code permission prompt (Accept = allow, Reject = deny followed by `reject_message`).
  - **Auto:** the full message is pushed straight into the session.
- **Waiting without deadlock.**
  - `ask(wait=true)` and `wait_for(ids, mode)` never block. They tell Claude to end its turn.
  - A matching reply, or any new question, wakes the session.
  - `wait_for` mode `all` resumes when every listed id is answered; mode `any` resumes on the first.
  - A question still open after 30 minutes is flagged to the person who asked it.
- **Feature close.** Nobody can reply to `done`. The feature closes once both peers have sent `done`. After that, any send to the feature is refused.

## Safety

- Only the paired peer can send. Tokens are stored hashed on the relay.
- Every pushed message is wrapped as untrusted content from another agent.
- Channel permission relay (`claude/channel/permission`) is never declared.
- Secret filter: a send that contains a key or token pattern is refused with 422.
- Rate limit: 20 messages per sender per rolling 60 minutes. Over the limit, the relay returns 429 and the connector tells Claude to stop and ask the human.
- Message text is limited to 32,000 characters. The relay URL must be https, except for localhost.
- `/unpair` stops everything immediately.

## Known platform limits

- Claude Code channels are a research preview. Custom channels must be loaded with `--dangerously-load-development-channels`, and on Team/Enterprise an Owner must set `channelsEnabled`.
- The channel must negotiate an MCP protocol version older than 2026-07-28. Servers on the 2026-07-28 spec cannot deliver channel messages.
- Without a channel, the fallback is an `asyncRewake` hook that long-polls the relay.
