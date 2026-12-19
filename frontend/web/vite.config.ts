import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Built to static files that the relay Worker (relay-cf) serves next to its /api routes.
// `npm run dev` proxies /api to a local relay (`make relay`, wrangler dev on :8787).
export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: { outDir: 'dist', emptyOutDir: true, assetsDir: 'assets' },
  server: { proxy: { '/api': 'http://localhost:8787' } },
});
