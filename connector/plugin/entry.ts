// Bundle entry point for the installed plugin's MCP server (see
// scripts/build-plugin.mjs / C2 in the final-review fix wave).
//
// src/server.ts's own "run when executed directly" detection
// (`import.meta.url === file://<argv[1]>`) doesn't survive esbuild's CJS
// output: esbuild replaces `import.meta` with an empty object in that
// format, so the comparison can never be true and the bundled server would
// otherwise sit there doing nothing. This wrapper is unconditional instead,
// and is the actual esbuild entry point for plugin/dist/server.js -- not
// src/server.ts directly.
import { createServer, installExitHandlers } from '../src/server.js';

// createServer() itself runs synchronously (acquiring the lock, loading
// session state, registering tools) before connect() ever touches the
// transport. A throw there used to be an uncaught exception -- the process
// exits before stdio ever opens, which Claude Code reports only as
// "CONNECTION_CLOSED" with no diagnosis. Catch it here too, not just the
// async connect() rejection below.
try {
  const hub = createServer();
  installExitHandlers(() => hub.stop());
  hub
    .connect()
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
} catch (err) {
  console.error(err);
  process.exit(1);
}
