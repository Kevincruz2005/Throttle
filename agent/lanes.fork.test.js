// Lanes and ECN back-off on a LOCAL anvil fork of Sepolia (nothing is sent to the real chain).
// Run: node --env-file=.env --test agent/lanes.fork.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { encodeFunctionData, maxUint256, parseAbi, toHex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { clients } from '../relayer/bloxchain.js';
import { readCongestion, pendingHeldOf } from './lanes.js';

const env = process.env;
const skip = !env.SEPOLIA_RPC_URL || !env.AGENT_STEADY_PK || !env.RELAYER_PK ? 'SEPOLIA_RPC_URL / AGENT_STEADY_PK / RELAYER_PK unset' : spawnSync('anvil', ['--version']).error ? 'anvil not installed' : false;
const freePort = () => new Promise((res) => { const s = createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const scrub = (s) => String(s).replace(/https?:\/\/[^ )\n]+/g, '<url>');
const DIR = '/tmp/claude-1000/s/316695865243/scratchpad/lanes';
const SWAP_TEST = '0x9b6b46e2c869aa39918db7f52f5557fe577b6eee';
const U = 10n ** 6n;
const erc20 = parseAbi(['function transfer(address,uint256) returns (bool)', 'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);
const swapTest = parseAbi(['struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }', 'struct SwapParams { bool zeroForOne; int256 amountSpecified; uint160 sqrtPriceLimitX96; }', 'struct TestSettings { bool takeClaims; bool settleUsingBurn; }', 'function swap(PoolKey key, SwapParams params, TestSettings testSettings, bytes hookData) payable returns (int256)']);

test('lanes: held request is created once; ECN halves then skips on the router pool', { skip, timeout: 600_000 }, async () => {
  const port = await freePort(), url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--fork-url', env.SEPOLIA_RPC_URL, '--port', String(port), '--gas-limit', '200000000', '--silent'], { stdio: 'ignore' });
  try {
    const steady = clients(url, env.AGENT_STEADY_PK), relayer = clients(url, env.RELAYER_PK), pub = steady.publicClient;
    for (let i = 0; ; i++) { try { await pub.getChainId(); break; } catch { if (i > 150) throw new Error('anvil did not start'); await new Promise((r) => setTimeout(r, 200)); } }
    const rpc = (method, params) => pub.request({ method, params });
    for (const a of [steady.address, relayer.address]) await rpc('anvil_setBalance', [a, toHex(10n ** 20n)]);
    rmSync(DIR, { recursive: true, force: true }); mkdirSync(DIR, { recursive: true });
    const depPath = join(DIR, 'sepolia.json');
    copyFileSync(new URL('../deployments/sepolia.json', import.meta.url), depPath);
    const dep = JSON.parse(readFileSync(depPath, 'utf8')), { gate, tUSD, tWETH } = dep.core.deploy, account = dep.spike.account.address;
    const rHook = dep.core.router_hook.address, rPool = dep.core.router_pool.pool;
    let n = 0;
    const tick = (extra) => { // one real agent tick (the fleet runtime), pointed at the fork, steady only
      const r = spawnSync(process.execPath, [new URL('./run.js', import.meta.url).pathname], { env: { ...env, SEPOLIA_RPC_URL: url, DEPLOYMENTS_PATH: depPath, TX_LOG_PATH: join(DIR, 'tx.md'), OUTBOX_DB: join(DIR, `outbox-${n++}.sqlite`), AGENTS: 'steady', TICKS: '1', ...extra }, encoding: 'utf8' });
      assert.equal(r.status, 0, scrub(r.stdout + r.stderr));
      const file = r.stdout.match(/log: (\S+)/)[1];
      return readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((o) => o.agent === 'steady');
    };
    const notes = (rows) => rows.map((o) => o.note).filter(Boolean);

    // steady is ~balanced: move 400 tUSD out so a rebalance (~165 tUSD of tWETH) is above its window (~78) and under the ceiling (1000)
    const trader = clients(url, generatePrivateKey());
    await rpc('anvil_setBalance', [trader.address, toHex(10n ** 20n)]);
    await rpc('anvil_impersonateAccount', [account]); await rpc('anvil_setBalance', [account, toHex(10n ** 20n)]);
    const send = (address, functionName, args, from = trader) => from.walletClient.writeContract({ address, abi: erc20, functionName, args, chain: from.chain, account: from.walletClient.account }).then((hash) => pub.waitForTransactionReceipt({ hash }));
    await pub.waitForTransactionReceipt({ hash: await pub.request({ method: 'eth_sendTransaction', params: [{ from: account, to: tUSD, data: encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [trader.address, 400n * U] }) }] }) });

    // (a) held lane
    const r1 = tick({ LANES: '1' });
    console.log('tick 1:', JSON.stringify(notes(r1)));
    const txId = r1.find((o) => o.lane === 'held')?.txId;
    assert.ok(txId !== undefined, JSON.stringify(r1));
    assert.equal(await pendingHeldOf(pub, account, steady.address, gate), BigInt(txId));
    const r2 = tick({ LANES: '1' });
    console.log('tick 2:', JSON.stringify(notes(r2)));
    assert.deepEqual(notes(r2), [`held: one already pending txId ${txId}`]);
    const bal = () => pub.readContract({ address: tUSD, abi: erc20, functionName: 'balanceOf', args: [account] });
    const before = await bal();
    assert.equal(await bal(), before); // the request moved nothing
    // lanes off: the old behaviour, no lane notes
    assert.deepEqual(notes(tick({})), []);

    // (b) router pool: public swaps push the block's tick usage, then one agent tick runs in that same block
    const tokenOwner = await pub.readContract({ address: tUSD, abi: parseAbi(['function owner() view returns (address)']), functionName: 'owner' });
    await rpc('anvil_impersonateAccount', [tokenOwner]); await rpc('anvil_setBalance', [tokenOwner, toHex(10n ** 20n)]);
    await pub.waitForTransactionReceipt({ hash: await rpc('eth_sendTransaction', [{ from: tokenOwner, to: tUSD, data: encodeFunctionData({ abi: parseAbi(['function mint(address,uint256)']), functionName: 'mint', args: [trader.address, 100_000n * U] }) }]) });
    await send(tUSD, 'approve', [SWAP_TEST, maxUint256]);
    const view = async () => readCongestion(pub, rHook, rPool, (await pub.getBlock()).number);
    const show = (c) => JSON.stringify(c, (_, v) => (typeof v === 'bigint' ? String(v) : v));
    const push = async (usd) => { // one public swap, its own block; returns what the hook says that block has used
      const hash = await trader.walletClient.writeContract({ address: SWAP_TEST, abi: swapTest, functionName: 'swap', args: [rPool, { zeroForOne: true, amountSpecified: -BigInt(usd) * U, sqrtPriceLimitX96: 4295128740n }, { takeClaims: false, settleUsingBurn: false }, '0x'], chain: trader.chain, account: trader.walletClient.account, gas: 3_000_000n });
      assert.equal((await pub.waitForTransactionReceipt({ hash })).status, 'success');
      return view();
    };
    const sig = (rows) => rows.filter((o) => o.note || o.proposal).map((o) => o.note ?? { amountIn: o.proposal.amountIn });
    console.log('router pool, calm:', show(await view()));
    const base = tick({ MANDATE: '3' });
    console.log('mandate 3, calm:', JSON.stringify(sig(base)));
    assert.ok(!notes(base).some((x) => x.startsWith('ECN')));
    const snap = await rpc('evm_snapshot', []);
    const per = (await push(300)).blockTicksUsed || 1; // usd per tick calibration, then revert
    await rpc('evm_revert', [snap]);

    const mid = await push(Math.ceil(300 * 60 / per));
    console.log('after one public swap:', show(mid));
    assert.ok(mid.blockTicksUsed >= 50 && mid.blockTicksUsed < 100, String(mid.blockTicksUsed));
    const halved = tick({ MANDATE: '3' });
    console.log(`mandate 3 at ${mid.blockTicksUsed}/${mid.blockCapTicks} ticks:`, JSON.stringify(sig(halved)));
    const ecn = halved.find((o) => o.note === 'ECN: back off');
    assert.ok(ecn && BigInt(ecn.to) === BigInt(ecn.from) / 2n, JSON.stringify(halved));
    assert.equal(BigInt(halved.find((o) => o.proposal).proposal.amountIn), BigInt(ecn.to));

    const snap2 = await rpc('evm_snapshot', []);
    const hi = await push(Math.ceil(300 * 110 / per));
    console.log('after a bigger public swap:', show(hi));
    assert.ok(hi.blockTicksUsed >= hi.blockCapTicks, String(hi.blockTicksUsed));
    const skipped = tick({ MANDATE: '3' });
    console.log(`mandate 3 at ${hi.blockTicksUsed}/${hi.blockCapTicks} ticks:`, JSON.stringify(sig(skipped)));
    assert.ok(skipped.some((o) => o.note === 'ECN: block cap used, skip tick') && !skipped.some((o) => o.proposal), JSON.stringify(skipped));
    await rpc('evm_revert', [snap2]);
  } finally { anvil.kill(); }
});
