.PHONY: install install-backend install-frontend dev backend frontend test clean

install: install-backend install-frontend

install-backend:
	cd backend && uv sync

install-frontend:
	cd frontend && npm install

backend:
	cd backend && uv run handoff-hub-relay

frontend:
	cd frontend && node plugin/dist/server.js

# Runs relay (backend) and the MCP connector (frontend) together.
# Ctrl-C kills both.
dev:
	@trap 'kill 0' EXIT INT TERM; \
	( cd backend && uv run handoff-hub-relay ) & \
	( cd frontend && node plugin/dist/server.js ) & \
	wait

test:
	cd backend && uv run pytest -q
	cd frontend && npm test

clean:
	rm -rf backend/.venv frontend/node_modules
