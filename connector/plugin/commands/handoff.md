---
description: Write and send a handoff to your paired partner
argument-hint: [notes]
---

Notes from the user, if any: `$ARGUMENTS`

Write a handoff message for your partner describing the current state of the work. Before calling the tool, draft the handoff text covering, as applicable:

- Endpoints added or changed (method, path)
- Request/response shapes (fields, types)
- Auth requirements
- Sample request/response data
- Relevant file paths
- Anything the user's notes (`$ARGUMENTS`) specifically call out

Then call the `send_handoff` MCP tool with `text` set to the drafted handoff, and confirm to the user that it was sent.
