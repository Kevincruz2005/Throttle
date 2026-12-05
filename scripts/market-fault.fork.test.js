// Market-fault attribution on a local anvil fork of Sepolia only. Run: node --env-file=.env --test scripts/market-fault.fork.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { encodePacked, keccak256, toHex } from 'viem';
import { clients } from '../relayer/bloxchain.js';

const env = process.env;
const skip = !env.SEPOLIA_RPC_URL ? 'SEPOLIA_RPC_URL unset' : spawnSync('anvil', ['--version']).error ? 'anvil not installed' : false;
const freePort = () => new Promise((res) => { const s = createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const scrub = (s) => String(s).replace(/https?:\/\/[^ )\n]+/g, '<url>');
const DIR = '/tmp/claude-1000/s/316695865243/scratchpad/mf';
const ATTACKER = '0x6af1BF7F84763c32Ea692375EeFEC54B33049F0b';

test('market fault: spot pushed off the TWAP is refused as MARKET_FAULT, seat untouched, price restored', { skip, timeout: 900_000 }, async () => {
  const port = await freePort(), url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--fork-url', env.SEPOLIA_RPC_URL, '--port', String(port), '--gas-limit', '200000000', '--silent'], { stdio: 'ignore' });
  try {
    const { publicClient: pub } = clients(url, env.PRINCIPAL_PK);
    for (let i = 0; ; i++) { try { await pub.getChainId(); break; } catch { if (i > 150) throw new Error('anvil did not start'); await new Promise((r) => setTimeout(r, 200)); } }
    const relayer = clients(url, env.RELAYER_PK);
    for (const a of [relayer.address, ATTACKER, clients(url, env.PRINCIPAL_PK).address]) await pub.request({ method: 'anvil_setBalance', params: [a, toHex(10n ** 20n)] });
    rmSync(DIR, { recursive: true, force: true }); mkdirSync(DIR, { recursive: true });
    const depPath = join(DIR, 'sepolia.json'), logPath = join(DIR, 'tx-log.md');
    copyFileSync(new URL('../deployments/sepolia.json', import.meta.url), depPath);
    // Live W has decayed to a few dozen tUSD, too small for a 1 bp fill on this pool (~100 tUSD). Give the seat a 300 tUSD window, no usage and a fresh epoch:
    // Seat slot 0 = active|suspended|W (W at byte 2), slot 1 = S|used (used in the high half), slot 2 low 8 bytes = epochStart. _seats is storage slot 2.
    const { gate } = JSON.parse(readFileSync(depPath, 'utf8')).core.deploy, account = JSON.parse(readFileSync(depPath, 'utf8')).spike.account.address;
    const base = BigInt(keccak256(encodePacked(['uint256', 'uint256'], [BigInt(account), BigInt(keccak256(encodePacked(['uint256', 'uint256'], [1n, 2n])))])));
    const put = async (i, f) => { const slot = toHex(base + BigInt(i), { size: 32 }); const cur = BigInt(await pub.getStorageAt({ address: gate, slot })); await pub.request({ method: 'anvil_setStorageAt', params: [gate, slot, toHex(f(cur), { size: 32 })] }); };
    const now = (await pub.getBlock()).timestamp, M128 = (1n << 128n) - 1n, M64 = (1n << 64n) - 1n;
    await put(0, (v) => (v & ~(M128 << 16n)) | (300_000_000n << 16n));
    await put(1, (v) => v & M128);
    await put(2, (v) => (v & ~M64) | now);
    const run = () => {
      const r = spawnSync(process.execPath, [new URL('./market-fault.js', import.meta.url).pathname], { env: { ...env, SEPOLIA_RPC_URL: url, DEPLOYMENTS_PATH: depPath, TX_LOG_PATH: logPath, MF_WAIT_SEC: '120', MF_PUSH_USD: '200000' }, encoding: 'utf8' });
      const out = scrub(r.stdout + r.stderr); console.log(out.trim()); return { ...r, out };
    };
    const first = run();
    assert.equal(first.status, 0, first.out);
    const c = JSON.parse(readFileSync(depPath, 'utf8')).core, B = (x) => BigInt(x);
    for (const k of ['mint', 'approve', 'impactFill', 'impactRefused', 'push', 'refused', 'restore']) assert.ok(c[`marketFault_${k}`], k);
    // (a) a non-zero-impact fill, or skipped with the reason when the window is too small (as recorded live on Sepolia)
    const f = c.marketFault_impactFill;
    if (f.skipped) assert.match(f.skipped, /cannot fit/);
    else {
      assert.equal(f.event.name, 'Filled');
      assert.ok(Number(f.event.impactBps) > 0, 'impactBps of the fill is zero');
      assert.ok(Number(f.event.impactBps) <= 50);
    }
    // (b)
    assert.ok(c.marketFault_push.after.dev > 100);
    // (c)
    const r = c.marketFault_refused, ev = r.event, a = r.seatBefore, b = r.seatAfter;
    assert.deepEqual([ev.name, ev.reasonName, ev.faultName], ['Refused', 'SPOT_DEVIATES', 'MARKET_FAULT']);
    assert.deepEqual([b.strikes, b.W, b.agentFaults, b.fills, b.used], [a.strikes, a.W, a.agentFaults, a.fills, a.used]);
    assert.equal(b.marketFaults, a.marketFaults + 1);
    // (d) refused as IMPACT_EXCEEDED, or skipped with the reason when the window cannot reach the impact cap
    const d = c.marketFault_impactRefused;
    assert.ok(d.skipped || d.event.reasonName === 'IMPACT_EXCEEDED' && d.event.faultName === 'MARKET_FAULT');
    // (e)
    assert.ok(c.marketFault_restore.dev <= 100);
    console.log('gas per step', Object.fromEntries(Object.entries(c).filter(([k]) => k.startsWith('marketFault_')).map(([k, v]) => [k, v.gasUsed ?? v.skipped])));
    // resume: a second run skips every step and sends nothing
    const second = run();
    assert.equal(second.status, 0, second.out);
    assert.equal((second.out.match(/skip marketFault_/g) ?? []).length, 7);
    assert.deepEqual(JSON.parse(readFileSync(depPath, 'utf8')).core, c);
  } finally { anvil.kill(); }
});
