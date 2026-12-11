.PHONY: install install-backend install-connector dev backend connector test clean ui web web-dev

install: install-backend install-connector

install-backend:
	cd backend && uv sync

install-connector:
	cd connector && npm install

backend:
	./scripts/run-backend.sh

connector:
	./scripts/run-connector.sh

ui: web
	python3 frontend/view.py

# Build the room viewer's React app into frontend/web/dist (view.py serves it).
web:
	cd frontend/web && npm install && npm run build

# Live-reload the React app on :5173; it proxies /api to a running `make ui`.
web-dev:
	cd frontend/web && npm run dev

# Runs relay (backend) and the MCP connector together.
# Ctrl-C kills both.
dev:
	@trap 'kill 0' EXIT INT TERM; \
	./scripts/run-backend.sh & \
	./scripts/run-connector.sh & \
	wait

test:
	cd backend && uv run pytest -q
	cd connector && npm test

clean:
	rm -rf backend/.venv connector/node_modules
