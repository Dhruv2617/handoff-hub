#!/usr/bin/env node
// C2: Claude Code's `/plugin install` copies only the plugin's own directory
// (connector/plugin/) into its plugin cache. Before this script existed,
// .mcp.json ran `npx tsx ${CLAUDE_PLUGIN_ROOT}/../src/server.ts` and every
// hook script imported from `../../src/*.js` -- both reaching *outside*
// connector/plugin/, and connector/src's dependencies (zod, ulid, the MCP SDK)
// live in connector/node_modules, also outside connector/plugin/. None of that
// would exist in an installed copy.
//
// This bundles the MCP server entry point and each hook script into
// single-file (all dependencies inlined) CommonJS outputs under
// connector/plugin/dist/, so the installed plugin directory is fully
// self-contained: nothing it runs needs to resolve a path or an import
// outside connector/plugin/.
//
// Output format is deliberately CommonJS (not ESM): once installed, the
// plugin directory is isolated from connector/package.json's "type": "module"
// -- there is no package.json of its own declaring a module type -- so a
// bare `node foo.js` must work under Node's CommonJS default regardless of
// what ends up alongside it.
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readFileSync } from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');

// plugin.json is the one place the version lives; bake it into every bundle.
const pluginVersion = JSON.parse(readFileSync(path.join(root, 'plugin/.claude-plugin/plugin.json'), 'utf8')).version;

const entries = [
  { in: path.join(root, 'plugin/entry.ts'), out: path.join(root, 'plugin/dist/server.js') },
  {
    in: path.join(root, 'plugin/hooks/session-start.ts'),
    out: path.join(root, 'plugin/dist/hooks/session-start.js'),
  },
  {
    in: path.join(root, 'plugin/hooks/manual-gate.ts'),
    out: path.join(root, 'plugin/dist/hooks/manual-gate.js'),
  },
  {
    in: path.join(root, 'plugin/hooks/mode-gate.ts'),
    out: path.join(root, 'plugin/dist/hooks/mode-gate.js'),
  },
  { in: path.join(root, 'plugin/hooks/poll-wake.ts'), out: path.join(root, 'plugin/dist/hooks/poll-wake.js') },
  { in: path.join(root, 'plugin/hooks/prompt-deliver.ts'), out: path.join(root, 'plugin/dist/hooks/prompt-deliver.js') },
  { in: path.join(root, 'plugin/hooks/inbox-read-allow.ts'), out: path.join(root, 'plugin/dist/hooks/inbox-read-allow.js') },
  {
    in: path.join(root, 'plugin/hooks/auto-allow.ts'),
    out: path.join(root, 'plugin/dist/hooks/auto-allow.js'),
  },
];

for (const entry of entries) {
  await build({
    entryPoints: [entry.in],
    outfile: entry.out,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    sourcemap: false,
    define: { __PLUGIN_VERSION__: JSON.stringify(pluginVersion) },
    logLevel: 'info',
  });
}

console.log(`Built ${entries.length} plugin bundle(s) under connector/plugin/dist/.`);
