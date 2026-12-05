// Package relayer/server.js for a Node host (Azure App Service): one bundled file plus the two JSON files it reads at runtime,
// at the same relative paths. Output: runs/relayer-azure/ (git-ignored) and runs/relayer-azure.zip. No secrets: the key, RPC URL and
// limits are app settings on the host (see the README's hosting note).
//   node scripts/build-relayer.mjs
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { build } from 'rolldown';

const root = new URL('../', import.meta.url), out = new URL('runs/relayer-azure/', root);
rmSync(out, { recursive: true, force: true });
await build({ input: new URL('relayer/server.js', root).pathname, platform: 'node', output: { file: new URL('relayer/server.mjs', out).pathname, format: 'esm', codeSplitting: false } });
for (const f of ['deployments/sepolia.json', 'node_modules/@bloxchain/contracts/official-deployed-addresses.json']) {
  mkdirSync(new URL(f.replace(/[^/]+$/, ''), out), { recursive: true });
  cpSync(new URL(f, root), new URL(f, out));
}
writeFileSync(new URL('package.json', out), JSON.stringify({ name: 'throttle-relayer', private: true, type: 'module', engines: { node: '>=24' }, scripts: { start: 'node relayer/server.mjs' } }, null, 2));
rmSync(new URL('runs/relayer-azure.zip', root), { force: true });
execFileSync('python3', ['-m', 'zipfile', '-c', '../relayer-azure.zip', 'package.json', 'relayer', 'deployments', 'node_modules'], { cwd: out });
console.log('built runs/relayer-azure.zip');
