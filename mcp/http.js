// Hosted, read-only Throttle MCP over Streamable HTTP (stateless). Holds no keys and relays nothing: read_mandate, status, quote and
// build_intent only (submit_signed_intent needs the relayer, so it stays on the local stdio server).
//   node mcp/http.js                 POST http://localhost:8788/mcp   (env: PORT, SEPOLIA_RPC_URL; else a public RPC)
//   Claude: add the hosted URL as a custom connector, then ask about steady.throttle-kevin.eth.
// Also usable as a Node function: `export default handler` (req, res).
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createPublicClient, http } from 'viem';
import { sepolia } from 'viem/chains';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer } from './server.js';

export const READ_ONLY = ['read_mandate', 'status', 'quote', 'build_intent'];
const dep = JSON.parse(readFileSync(new URL('../deployments/sepolia.json', import.meta.url), 'utf8'));
const pub = createPublicClient({ chain: sepolia, transport: http(process.env.SEPOLIA_RPC_URL || 'https://ethereum-sepolia-rpc.publicnode.com', { timeout: 30_000 }) });

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.writeHead(405, { allow: 'POST' }).end(); // stateless: no GET stream, no session to DELETE
  const { server } = createMcpServer({ pub, dep, only: READ_ONLY });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.PORT ?? 8788);
  createServer((req, res) => (new URL(req.url, 'http://x').pathname === '/mcp' ? handler(req, res) : res.writeHead(404).end()))
    .listen(port, () => console.error(`Throttle MCP (read-only) on http://localhost:${port}/mcp`));
}
