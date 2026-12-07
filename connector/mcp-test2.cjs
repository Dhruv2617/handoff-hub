const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

(async () => {
  const transport = new StdioClientTransport({
    command: 'node',
    args: ['/Users/dhruvanand/.claude/plugins/cache/handoff-hub/handoff-hub/0.1.0/dist/server.js'],
    env: {
      PATH: process.env.PATH,
      HANDOFF_HUB_HOME: '/tmp/hh-real-test-home2',
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'test', version: '1.0' }, { capabilities: {} });
  await client.connect(transport);
  try {
    const res = await client.callTool({
      name: 'pair_join',
      arguments: { code: 'YKQ7-QV6T', name: 'Test', role: 'backend' },
    });
    console.log('RESULT:', JSON.stringify(res, null, 2));
  } catch (e) {
    console.error('CALL FAILED:', e.message);
  }
  process.exit(0);
})();
