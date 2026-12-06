#!/bin/sh
set -e

# Viewer in the background (stdlib-only, reads the same /data/relay.db).
python3 /app/frontend/view.py &

# Relay in the foreground: its exit stops the container.
exec uv run handoff-hub-relay
