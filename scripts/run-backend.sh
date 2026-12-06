#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG_DIR="$ROOT/logs"
LOG_FILE="$LOG_DIR/backend.log"
PID_FILE="$LOG_DIR/backend.pid"

mkdir -p "$LOG_DIR"

log() {
	printf '[%s] [backend-script] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1"
}

cd "$ROOT/backend"

log "starting handoff-hub-relay (logging to $LOG_FILE)"
echo "=== run started $(date '+%Y-%m-%d %H:%M:%S') ===" >>"$LOG_FILE"

uv run handoff-hub-relay >>"$LOG_FILE" 2>&1 &
PID=$!
echo "$PID" >"$PID_FILE"
log "backend running, pid $PID"

tail -f "$LOG_FILE" &
TAIL_PID=$!

CLEANED_UP=0
cleanup() {
	[ "$CLEANED_UP" = 1 ] && return
	CLEANED_UP=1
	log "stopping backend (pid $PID)"
	kill "$PID" "$TAIL_PID" 2>/dev/null || true
	rm -f "$PID_FILE"
}
trap cleanup EXIT INT TERM

wait "$PID"
