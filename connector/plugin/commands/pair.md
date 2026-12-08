---
description: Create a room for your Claude Code sessions, or join one with a code
argument-hint: [code]
---
Arguments: `$ARGUMENTS`
If `$ARGUMENTS` is empty, create a new room:
1. Run `git config user.name` to get a display name. If it's empty, ask the user for one.
2. Do not ask for a role or label. Sessions are equal peers.
3. Call the `pair_create` MCP tool with `name` only.
4. Show the user the returned code and the room page URL. Tell them to run `/pair <code>` in each other session that should join the room, and to open the room page to watch it live.
If `$ARGUMENTS` is not empty, treat it as a room code and join:
1. Run `git config user.name` to get a display name. If it's empty, ask the user for one.
2. Do not ask for a role or label.
3. Call the `pair_join` MCP tool with `code` set to `$ARGUMENTS` and `name` only.
4. Report who is in the room and show the user the returned room page URL.
