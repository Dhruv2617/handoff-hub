---
description: Set handoff-hub push mode to "auto" or "manual"
argument-hint: auto|manual
---

Arguments: `$ARGUMENTS`

`$ARGUMENTS` must be exactly `auto` or `manual`. If it isn't either of those, ask the user which one they meant.

Call the `set_mode` MCP tool with `mode` set to `$ARGUMENTS`, then confirm the new mode to the user.

- `manual`: incoming messages require explicit confirmation (via `accept_message`) before their contents are revealed.
- `auto`: incoming messages are accepted automatically.
