const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

(async () => {
  const transport = new StdioClientTransport({
    command: 'node',
    args: ['/Users/dhruvanand/.claude/plugins/cache/handoff-hub/handoff-hub/0.1.0/dist/server.js'],
    env: {
      PATH: process.env.PATH,
      HANDOFF_HUB_HOME: '/tmp/hh-real-test-home',
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'test', version: '1.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    console.log('CONNECTED OK');
    const tools = await client.listTools();
    console.log('tools:', tools.tools.map(t => t.name));
  } catch (e) {
    console.error('CONNECT FAILED:', e.message);
    if (transport.stderr) {
      let buf = '';
      transport.stderr.on('data', d => buf += d);
      await new Promise(r => setTimeout(r, 500));
      console.error('STDERR:', buf);
    }
  }
  process.exit(0);
})();
