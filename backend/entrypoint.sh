#!/bin/bash
set -e

# Fly mounts the volume at /data owned by root, hiding the image's ownership:
# fix it, then drop to the unprivileged app user for everything below.
if [ "$(id -u)" = "0" ]; then
    chown -R app:app /data
    exec setpriv --reuid=app --regid=app --init-groups "$0" "$@"
fi

# Viewer (stdlib-only, reads the same /data/relay.db) and relay run side by
# side; if either exits, stop the other and exit so Fly restarts the machine.
python3 /app/frontend/view.py &
view_pid=$!
/app/.venv/bin/handoff-hub-relay &
relay_pid=$!

trap 'kill "$view_pid" "$relay_pid" 2>/dev/null; exit 143' TERM INT

wait -n || true
kill "$view_pid" "$relay_pid" 2>/dev/null || true
exit 1
