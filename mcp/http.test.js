import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import handler, { READ_ONLY } from './http.js';

test('hosted MCP lists only the read-only tools and refuses GET', async () => {
  const srv = createServer(handler).listen(0);
  const url = `http://127.0.0.1:${srv.address().port}/mcp`;
  try {
    const client = new Client({ name: 't', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [...READ_ONLY].sort());
    await client.close();
    assert.equal((await fetch(url)).status, 405);
  } finally { srv.close(); }
});
