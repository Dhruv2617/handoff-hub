.PHONY: install install-backend install-connector dev backend connector test clean

install: install-backend install-connector

install-backend:
	cd backend && uv sync

install-connector:
	cd connector && npm install

backend:
	./scripts/run-backend.sh

connector:
	./scripts/run-connector.sh

ui:
	python3 frontend/view.py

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
