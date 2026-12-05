// Vercel prebuilt output: the site (vite build -> static) and the read-only MCP (mcp/http.js -> /mcp function).
//   node web/scripts/build-output.mjs && (cd web && vercel deploy --prebuilt --prod)
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { build as vite } from 'vite';
import { build as rolldown } from 'rolldown';
import dep from '../../deployments/sepolia.json' with { type: 'json' };

process.env.VITE_RELAYER_URL ??= dep.web.relayerUrl; // the hosted relayer (scripts/build-relayer.mjs); unset = the local one

const web = new URL('../', import.meta.url), out = new URL('.vercel/output/', web), func = new URL('functions/mcp.func/', out);
rmSync(out, { recursive: true, force: true });
await vite({ configFile: new URL('vite.config.js', web).pathname });
cpSync(new URL('dist/', web), new URL('static/', out), { recursive: true });
await rolldown({ input: new URL('../mcp/http.js', web).pathname, platform: 'node', output: { file: new URL('index.mjs', func).pathname, format: 'esm', codeSplitting: false } });
writeFileSync(new URL('.vc-config.json', func), JSON.stringify({ runtime: 'nodejs22.x', handler: 'index.mjs', launcherType: 'Nodejs', maxDuration: 30 }));
mkdirSync(out, { recursive: true });
writeFileSync(new URL('config.json', out), JSON.stringify({ version: 3 }));
console.log('built', out.pathname);
