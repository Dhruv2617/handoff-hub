import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        // Tests use the same limits as the Python suite's fixtures.
        bindings: { HH_ADMIN_TOKEN: 'test-admin-token', HH_RATE_PER_HOUR: '20', HH_PAIR_RATE_PER_HOUR: '100000' },
      },
    }),
  ],
  test: { include: ['test/**/*.test.ts'], globals: true },
});
