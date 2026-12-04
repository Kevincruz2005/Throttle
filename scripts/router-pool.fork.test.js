// Router pool on a local anvil fork of Sepolia only. Run: node --env-file=.env --test scripts/router-pool.fork.test.js
// Needs `forge build` in contracts/. The script waits ~65 s of wall clock for the TWAP gap (ROUTER_TWAP_WAIT_SEC).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { parseAbi, toHex } from 'viem';
import { clients } from '../relayer/bloxchain.js';
import { gateAbi } from '../relayer/wiring.js';

const env = process.env;
const skip = !env.SEPOLIA_RPC_URL ? 'SEPOLIA_RPC_URL unset' : spawnSync('anvil', ['--version']).error ? 'anvil not installed' : false;
const freePort = () => new Promise((res) => { const s = createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const scrub = (s) => String(s).replace(/https?:\/\/[^ )\n]+/g, '<url>');
const DIR = '/tmp/claude-1000/s/316695865243/scratchpad/router';

test('router pool: hook flags, dynamic-fee pool, mandate 3, steady enrolled, priced fill, rerun skips', { skip, timeout: 900_000 }, async () => {
  const port = await freePort(), url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--fork-url', env.SEPOLIA_RPC_URL, '--port', String(port), '--gas-limit', '200000000', '--silent'], { stdio: 'ignore' });
  try {
    const { publicClient: pub, address: principal } = clients(url, env.PRINCIPAL_PK);
    for (let i = 0; ; i++) { try { await pub.getChainId(); break; } catch { if (i > 150) throw new Error('anvil did not start'); await new Promise((r) => setTimeout(r, 200)); } }
    for (const a of [principal, clients(url, env.RELAYER_PK).address]) await pub.request({ method: 'anvil_setBalance', params: [a, toHex(10n ** 20n)] });
    rmSync(DIR, { recursive: true, force: true }); mkdirSync(DIR, { recursive: true });
    const depPath = join(DIR, 'sepolia.json'), logPath = join(DIR, 'tx-log.md');
    copyFileSync(new URL('../deployments/sepolia.json', import.meta.url), depPath);
    const run = () => {
      const r = spawnSync(process.execPath, [new URL('./router-pool.js', import.meta.url).pathname], { env: { ...env, SEPOLIA_RPC_URL: url, DEPLOYMENTS_PATH: depPath, TX_LOG_PATH: logPath }, encoding: 'utf8' });
      const out = scrub(r.stdout + r.stderr); console.log(out.trim()); return { ...r, out };
    };
    const first = run();
    assert.equal(first.status, 0, first.out);
    const d = JSON.parse(readFileSync(depPath, 'utf8')), c = d.core, { gate } = c.deploy, steady = d.spike.account.address;
    const keys = ['hook', 'pool', 'liquidity', 'mandate', 'acceptFrom', 'consent_steady', 'enroll_steady', 'twap', 'fill'].map((k) => `router_${k}`);
    for (const k of keys) assert.ok(c[k], k);
    // hook
    const hook = c.router_hook.address;
    assert.equal(BigInt(hook) & 0x3fffn, (1n << 13n) | (1n << 7n) | (1n << 6n));
    const gateOf = await pub.readContract({ address: hook, abi: parseAbi(['function gate() view returns (address)']), functionName: 'gate' });
    assert.equal(gateOf.toLowerCase(), gate.toLowerCase());
    // pool
    assert.equal(c.router_pool.pool.fee, 0x800000);
    assert.equal(c.router_pool.pool.hooks, hook);
    // mandate 3
    const id = BigInt(c.router_mandate.id), m = await pub.readContract({ address: gate, abi: gateAbi, functionName: 'mandateOf', args: [id] });
    assert.equal(m.pool.hooks.toLowerCase(), hook.toLowerCase());
    assert.equal(m.pool.fee, 0x800000);
    const m1 = await pub.readContract({ address: gate, abi: gateAbi, functionName: 'mandateOf', args: [1n] });
    const s = await pub.readContract({ address: gate, abi: gateAbi, functionName: 'seatOf', args: [id, steady] });
    const half = (await pub.readContract({ address: gate, abi: gateAbi, functionName: 'seatOf', args: [1n, steady] })).maxW / 2n;
    assert.ok(s.active);
    assert.equal(s.S, half > m1.ceiling ? m1.ceiling : half > m1.floor ? half : m1.floor);
    // fill
    const f = c.router_fill;
    assert.ok(f.feePips >= 1500 && f.feePips <= 50000, `feePips ${f.feePips}`);
    assert.ok(BigInt(f.amountOut) > 0n);
    console.log('gas per step', Object.fromEntries(keys.map((k) => [k, { gas: c[k].gasUsed, txs: c[k].txs?.length ?? 1 }])));
    console.log('fill', f.feePips, 'restoring', f.restoring, 'congestion', f.congestion, 'S', s.S);
    // resume: a second run skips every step
    const second = run();
    assert.equal(second.status, 0, second.out);
    assert.equal((second.out.match(/skip router_/g) ?? []).length, keys.length);
    assert.deepEqual(JSON.parse(readFileSync(depPath, 'utf8')).core, c);
  } finally { anvil.kill(); }
});
