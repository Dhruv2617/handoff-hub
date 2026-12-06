#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG_DIR="$ROOT/logs"
LOG_FILE="$LOG_DIR/connector.log"
PID_FILE="$LOG_DIR/connector.pid"

mkdir -p "$LOG_DIR"

log() {
	printf '[%s] [connector-script] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1"
}

cd "$ROOT/connector"

if [ ! -f plugin/dist/server.js ]; then
	log "plugin/dist/server.js missing, building"
	npm run build:plugin >>"$LOG_FILE" 2>&1
fi

log "starting MCP connector (stdio server; waits for a client, logging to $LOG_FILE)"
echo "=== run started $(date '+%Y-%m-%d %H:%M:%S') ===" >>"$LOG_FILE"

node plugin/dist/server.js >>"$LOG_FILE" 2>&1 &
PID=$!
echo "$PID" >"$PID_FILE"
log "connector running, pid $PID"

tail -f "$LOG_FILE" &
TAIL_PID=$!

CLEANED_UP=0
cleanup() {
	[ "$CLEANED_UP" = 1 ] && return
	CLEANED_UP=1
	log "stopping connector (pid $PID)"
	kill "$PID" "$TAIL_PID" 2>/dev/null || true
	rm -f "$PID_FILE"
}
trap cleanup EXIT INT TERM

wait "$PID"
