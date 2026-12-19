import { defineConfig } from 'vitest/config';

// Plain Node environment (no Workers pool): drives the connector against a live relay.
export default defineConfig({
  test: { include: ['e2e/**/*.test.ts'], environment: 'node', testTimeout: 60000 },
});
