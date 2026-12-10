---
description: Write and send a complete handoff to your paired partner
argument-hint: [notes]
---

Notes from the user, if any: `$ARGUMENTS`

The receiver is another Claude session with none of your context: it cannot see this chat, this repo or these files. A handoff that leaves anything out makes it guess. Gather what you need first (re-read the relevant files, run `git status` and `git diff --stat` or `git log -5 --oneline` if the work touches code), then write the handoff text with these parts, in this order:

1. **Request**: one sentence saying what the partner should do or know.
2. **The user's words**: quote what the user asked for verbatim, including `$ARGUMENTS`.
3. **Background and goal**: what is being built, and why this is needed.
4. **Current state**: what is done, what was decided or ruled out, what failed and the exact error.
5. **Exact details**: file paths, branch names, function and endpoint names (method, path), request and response shapes with field names and types, auth requirements, commands, sample data. Paste code, schemas and logs in full in fenced blocks. Do not paraphrase them.
6. **Constraints**: conventions, versions, things not to touch.
7. **Done looks like**: the exact result wanted, and how to report back (short status, the result itself, or both).

Leave nothing out to keep it short. There is no length limit; long text is sent in parts and joined on arrival.

Before sending, tell the user in this chat, as visible text, what you are about to send and to whom. Then call the `send_handoff` MCP tool with `text` set to the full handoff. After it returns, write one visible line saying what you asked your partner to do and that you will tell the user when they reply.
