// node web/scripts/live-check.mjs [name...]  -> runs the verifier against live Sepolia through the public RPC.
import { readFileSync } from 'node:fs';
import { buildConfig, DEFAULT_RPC } from '../config-build.js';
import { makePublicClient } from '../src/chain.js';
import { verify } from '../src/verify.js';

const rpc = process.env.VITE_RPC_URL ?? DEFAULT_RPC;
const cfg = await buildConfig(rpc), pub = makePublicClient(rpc);
const fetchFn = (u) => u.startsWith('file:') ? Promise.resolve({ ok: true, json: async () => JSON.parse(readFileSync(new URL(u))) }) : fetch(u);
const names = process.argv.slice(2).length ? process.argv.slice(2) : cfg.labels.map((l) => `${l}.${cfg.parent}`).concat([`mandate-1.${cfg.parent}`, `nobody.${cfg.parent}`]);
for (const n of names) {
  const r = await verify(n, { pub, cfg, fetchFn, base: new URL('../public/', import.meta.url).href });
  console.log(`\n== ${n}\n   resolver ${r.resolver} addr ${r.addr}\n   BANNER: ${r.banner.text}`);
  for (const c of r.checks) console.log(`   [${c.status}] ${c.label}: ${c.reason}`);
}
