---
description: Create a room for your Claude Code sessions, or join one with a code
argument-hint: [code]
---
Arguments: `$ARGUMENTS`
Do not ask the user anything and do not pass `name` or `role`: every session gets a random display name and sessions are equal peers.
Exception: if the tool's schema in this session still marks `name` or `role` as required (an older plugin server is still running), pass `name` set to any short random display name and `role` set to `member`, so the call succeeds. Then tell the user to restart the session to load the updated plugin.
If `$ARGUMENTS` is empty, create a new room:
1. Call the `pair_create` MCP tool with no arguments.
2. Show the user the returned code and the room page URL. Tell them to run `/handoff-hub:pair <code>` in each other session that should join the room, and to open the room page to watch it live and switch between manual and auto accept. When someone joins, a "connected" picture arrives: show it to the user exactly as it is, inside a code block.
If `$ARGUMENTS` is not empty, treat it as a room code and join:
1. Call the `pair_join` MCP tool with `code` set to `$ARGUMENTS` and nothing else.
2. Show the user the "connected" picture from the result exactly as it is, inside a code block, then who is in the room and the returned room page URL.
