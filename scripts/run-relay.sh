#!/usr/bin/env bash
# Local relay: the Cloudflare Worker under `wrangler dev` (port 8787).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT/relay-cf"
exec npx wrangler dev --port "${PORT:-8787}"
