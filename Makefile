.PHONY: install dev relay connector test clean web web-dev

install:
	cd connector && npm install
	cd relay-cf && npm install

relay:
	./scripts/run-relay.sh

connector:
	./scripts/run-connector.sh

# Build the room viewer's React app into frontend/web/dist (the Worker serves it).
web:
	cd frontend/web && npm install && npm run build

# Live-reload the React app on :5173; it proxies /api to a running `make relay`.
web-dev:
	cd frontend/web && npm run dev

# Runs the relay (wrangler dev) and the MCP connector together.
# Ctrl-C kills both.
dev:
	@trap 'kill 0' EXIT INT TERM; \\
	./scripts/run-relay.sh & \\
	./scripts/run-connector.sh & \\
	wait

test:
	cd relay-cf && npm test
	cd connector && npm test

clean:
	rm -rf connector/node_modules relay-cf/node_modules relay-cf/.wrangler
