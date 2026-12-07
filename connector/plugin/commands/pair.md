---
description: Pair with a partner's Claude Code session (create a pairing, or join one with a code)
argument-hint: [code]
---

Arguments: `$ARGUMENTS`

If `$ARGUMENTS` is empty, create a new pairing:
1. Run `git config user.name` to get a display name. If it's empty, ask the user for one.
2. Always ask the user whether this session is "backend", "frontend", or "other" -- never infer it from the repo, even when it looks obvious.
3. Call the `pair_create` MCP tool with `name` and `role`.
4. Show the user the returned pairing code and tell them to run `/pair <code>` in their partner's session.

If `$ARGUMENTS` is not empty, treat it as a pairing code and join:
1. Run `git config user.name` to get a display name. If it's empty, ask the user for one.
2. Always ask the user whether this session is "backend", "frontend", or "other" -- never infer it, even when it looks obvious.
3. Call the `pair_join` MCP tool with `code` set to `$ARGUMENTS`, plus `name` and `role`.
4. Report whether pairing succeeded and who the partner is.
