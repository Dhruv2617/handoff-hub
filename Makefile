.PHONY: install install-backend install-frontend dev backend frontend test clean

install: install-backend install-frontend

install-backend:
	cd backend && uv sync

install-frontend:
	cd frontend && npm install

backend:
	./scripts/run-backend.sh

frontend:
	./scripts/run-frontend.sh

# Runs relay (backend) and the MCP connector (frontend) together.
# Ctrl-C kills both.
dev:
	@trap 'kill 0' EXIT INT TERM; \
	./scripts/run-backend.sh & \
	./scripts/run-frontend.sh & \
	wait

test:
	cd backend && uv run pytest -q
	cd frontend && npm test

clean:
	rm -rf backend/.venv frontend/node_modules
