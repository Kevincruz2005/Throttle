// Market-fault attribution, proven on Sepolia: an attacker (ATTACKER_PK) pushes the pool spot past devBps from the hook's
// TWAP through the official v4 PoolSwapTest; the steady agent's next gate swap is refused with SPOT_DEVIATES / MARKET_FAULT
// and the seat (strikes, W, agentFaults) does not move. Then the attacker restores the price.
//   node --env-file=.env scripts/market-fault.js        (resumable; steps marketFault_*; run on an anvil fork first)
// Overrides: SEPOLIA_RPC_URL, DEPLOYMENTS_PATH, TX_LOG_PATH. MF_PUSH_USD (attacker tUSD minted, default 30000), MF_WAIT_SEC (default 300).
// Live: the restore must follow the refusal at once; the hook writes one TWAP observation per 60 s (MIN_INTERVAL).
import assert from 'node:assert/strict';
import { parseAbi, parseEventLogs } from 'viem';
import { agentCall, clients } from '../relayer/bloxchain.js';
import { minOutFrom, quote } from '../agent/quote.js';
import { env, principal, agent, pub, dep, step, log, erc20Abi, gateAbi, fn, encodeParams, opType } from './lib.js';

const { gate, hook, tUSD, tWETH, pool, poolId } = dep.core.deploy;
const account = dep.spike.account.address, mid = BigInt(dep.core.mandate.id);
const SWAP_TEST = '0x9b6b46e2c869aa39918db7f52f5557fe577b6eee', STATE_VIEW = '0xe1dd9c3fa50edb962e442f60dfbc432e24537e4c';
const attacker = clients(env.SEPOLIA_RPC_URL, env.ATTACKER_PK);
const relayer = clients(env.SEPOLIA_RPC_URL, env.RELAYER_PK);
const abi = parseAbi([
  'function swap((address,address,uint24,int24,address) key, (bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96) params, (bool takeClaims, bool settleUsingBurn) settings, bytes hookData) payable returns (int256)',
  'function mint(address to, uint256 amount)', 'function poke(uint256 id, address account)',
  'function twapTick(bytes32) view returns (int24 tick, bool ok)',
  'function getSlot0(bytes32) view returns (uint160 sqrtPriceX96, int24 tick, uint24, uint24)',
  'function getLiquidity(bytes32) view returns (uint128)',
]);
const REASON = ['NONE', 'OVER_WINDOW', 'POOL_NOT_ALLOWED', 'DEADLINE', 'COOLDOWN', 'SUSPENDED', 'SPOT_DEVIATES', 'IMPACT_EXCEEDED', 'MIN_OUT'], FAULT = ['NONE', 'AGENT_FAULT', 'MARKET_FAULT'];
const poolTuple = [pool.currency0, pool.currency1, pool.fee, pool.tickSpacing, pool.hooks];
const PUSH_USD = BigInt(env.MF_PUSH_USD ?? 30000) * 10n ** 6n, MAX = 2n ** 256n - 1n;
const bal = (t, a) => pub.readContract({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [a] });
const sqrtAt = (tick) => BigInt(Math.floor(Math.sqrt(1.0001 ** tick) * 2 ** 96)); // price limit only: float accuracy is plenty
const market = async () => {
  const [[sqrtP, spot], [twap, ok]] = await Promise.all([pub.readContract({ address: STATE_VIEW, abi, functionName: 'getSlot0', args: [poolId] }), pub.readContract({ address: hook, abi, functionName: 'twapTick', args: [poolId] })]);
  return { sqrtP, spot, twap, ok, dev: ok ? Math.abs(spot - twap) : null };
};
const seat = async () => { const s = await pub.readContract({ address: gate, abi: gateAbi, functionName: 'seatOf', args: [mid, account] }); return { epochStart: s.epochStart, strikes: s.strikes, W: s.W, used: s.used, agentFaults: s.agentFaults, marketFaults: s.marketFaults, fills: s.fills }; };
const mandate = () => pub.readContract({ address: gate, abi: gateAbi, functionName: 'mandateOf', args: [mid] });
const gateEvents = (r) => parseEventLogs({ abi: gateAbi, logs: r.logs.filter((l) => l.address.toLowerCase() === gate.toLowerCase()) });
const f = fn(gateAbi, 'swap', [1n, true, 1n, 1n, 1n]);

/** One gate.swap signed by the steady agent; returns tx hash, gas and the decoded Filled / Refused event. */
async function agentSwap(amountIn) {
  const [s0, m0] = [await seat(), await market()];
  const minOut = minOutFrom(await quote(pub, { poolKey: pool, zeroForOne: true, amountIn }), 50);
  const deadline = (await pub.getBlock()).timestamp + 300n;
  const { hash, gasUsed } = await agentCall(agent, relayer, account, { target: gate, selector: f.selector, params: encodeParams(gateAbi, 'swap', [mid, true, amountIn, minOut, deadline]), operationType: opType(f.op), gasLimit: 3_000_000n });
  const ev = gateEvents(await pub.getTransactionReceipt({ hash })).find((e) => e.eventName === 'Filled' || e.eventName === 'Refused');
  const e = ev && { name: ev.eventName, ...Object.fromEntries(Object.entries(ev.args).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v])) };
  if (e?.reason !== undefined) e.reasonName = REASON[e.reason], e.faultName = FAULT[e.fault];
  return { tx: hash, gasUsed, amountIn, event: e, seatBefore: s0, seatAfter: await seat(), marketBefore: m0, marketAfter: await market() };
}
const attackerSwap = async (zeroForOne, amount, limit) => {
  const { request } = await pub.simulateContract({ account: attacker.walletClient.account, address: SWAP_TEST, abi, functionName: 'swap', args: [poolTuple, { zeroForOne, amountSpecified: -amount, sqrtPriceLimitX96: limit }, { takeClaims: false, settleUsingBurn: false }, '0x'] });
  const hash = await attacker.walletClient.writeContract(request);
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, 'success');
  return { tx: hash, gasUsed: r.gasUsed };
};
const row = (k, a, b) => console.log(`  ${k.padEnd(14)} ${String(a).padEnd(14)} ${b}`);
const table = (r) => { console.log('  field          before         after'); for (const k of Object.keys(r.seatBefore)) row(k, r.seatBefore[k], r.seatAfter[k]); row('spot tick', r.marketBefore.spot, r.marketAfter.spot); row('twap tick', r.marketBefore.twap, r.marketAfter.twap); };

const m = await mandate(), reserve = 2_000_000n; // keep 2 tUSD of window for the refused swap, so the refusal is the market's, not OVER_WINDOW
/** tUSD (raw) an in-range zeroForOne swap needs to move the price `bps` (the 0.3% pool fee is taken off the input first). */
const usdFor = async (bps) => {
  const [{ sqrtP }, L] = [await market(), await pub.readContract({ address: STATE_VIEW, abi, functionName: 'getLiquidity', args: [poolId] })];
  return BigInt(Math.ceil(((1 / Math.sqrt(1 - bps / 1e4) - 1) * Number(L)) / (Number(sqrtP) / 2 ** 96) / (1 - pool.fee / 1e6)));
};
await step('marketFault_mint', async () => {
  const have = await bal(tUSD, attacker.address);
  if (have >= PUSH_USD) return { skipped: `attacker already holds ${have}` };
  const hash = await principal.walletClient.writeContract({ address: tUSD, abi, functionName: 'mint', args: [attacker.address, PUSH_USD - have] });
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, 'success');
  log(`mint ${PUSH_USD - have} tUSD to attacker`, 'PRINCIPAL', hash);
  return { tx: hash, gasUsed: r.gasUsed };
});

await step('marketFault_approve', async () => {
  const txs = [];
  for (const t of [tUSD, tWETH]) {
    const hash = await attacker.walletClient.writeContract({ address: t, abi: erc20Abi, functionName: 'approve', args: [SWAP_TEST, MAX] });
    const r = await pub.waitForTransactionReceipt({ hash });
    assert.equal(r.status, 'success');
    log(`approve PoolSwapTest (${t === tUSD ? 'tUSD' : 'tWETH'})`, 'ATTACKER', hash); txs.push({ tx: hash, gasUsed: r.gasUsed });
  }
  return { txs, gasUsed: txs.reduce((a, t) => a + t.gasUsed, 0n) };
});

// (a) a fill sized to move the price ~1.5 bps (impactBps is floor(bps)), inside the window and far under maxImpactBps
const fill = await step('marketFault_impactFill', async () => {
  let sizes = await seat();
  if ((await pub.getBlock()).timestamp >= sizes.epochStart + BigInt(m.epoch)) { // stored W/used are stale once the epoch has passed: roll the seat (anyone may) so the sizing reads the real window
    const hash = await relayer.walletClient.writeContract({ address: gate, abi, functionName: 'poke', args: [mid, account] });
    await pub.waitForTransactionReceipt({ hash }); log('poke seat (roll the epoch before sizing)', 'RELAYER', hash);
    sizes = await seat();
  }
  const room = sizes.W - sizes.used, fillUsd = await usdFor(1.5); // 1.5 bps: floor() makes anything under 1 bp report 0
  if (room <= fillUsd + reserve || (await bal(tUSD, account)) <= fillUsd) return { skipped: `window room ${room} (W ${sizes.W}, used ${sizes.used}) cannot fit a ${fillUsd} fill for 1.5 bps plus ${reserve}` };
  const r = await agentSwap(fillUsd);
  assert.equal(r.event?.name, 'Filled', JSON.stringify(r.event));
  log(`FILLED ${r.amountIn} impactBps ${r.event.impactBps}`, 'AGENT steady', r.tx);
  console.log(`(a) Filled amountIn ${r.event.amountIn} amountOut ${r.event.amountOut} impactBps ${r.event.impactBps}`); table(r);
  return r;
});
if (fill.skipped) console.log(`(a) skipped: ${fill.skipped}`);
else if (!Number(fill.event.impactBps)) console.log(`WARN impactBps is 0 for a ${fill.amountIn} swap`);

// (d) an over-impact agent swap while the spot is still near the TWAP: needs an amount above the window on a pool this deep, so it is skipped unless it fits
await step('marketFault_impactRefused', async () => {
  const need = await usdFor(Number(m.maxImpactBps) + 5); // a few bps over the cap
  const now = await seat(), left = now.W - now.used - reserve;
  if (need > left) return { skipped: `needs ~${need} tUSD for ${Number(m.maxImpactBps) + 5} bps impact, window leaves ${left}` };
  const r = await agentSwap(need);
  assert.deepEqual([r.event?.name, r.event?.reasonName, r.event?.faultName], ['Refused', 'IMPACT_EXCEEDED', 'MARKET_FAULT'], JSON.stringify(r.event));
  log('REFUSED IMPACT_EXCEEDED / MARKET_FAULT', 'AGENT steady', r.tx); console.log('(d)', r.event); table(r);
  return r;
});
console.log('(d)', dep.core.marketFault_impactRefused.skipped ?? 'done');

// (b) push the spot twice devBps below the TWAP; the swap stops at the price limit, so the amount only has to be large enough
const push = await step('marketFault_push', async () => {
  const before = await market(), tUsdBal = await bal(tUSD, attacker.address);
  assert.ok(before.ok, 'TWAP not available (fewer than 2 observations)');
  const target = Math.min(before.spot, before.twap) - 2 * Number(m.devBps);
  const w0 = await bal(tWETH, attacker.address), r = await attackerSwap(true, tUsdBal, sqrtAt(target));
  const after = await market(), got = (await bal(tWETH, attacker.address)) - w0;
  assert.ok(after.dev > Number(m.devBps), `spot ${after.spot} twap ${after.twap}: deviation ${after.dev} is not above devBps ${m.devBps} (raise MF_PUSH_USD)`);
  log(`PUSH spot ${before.spot} -> ${after.spot} (twap ${after.twap}, dev ${after.dev} > devBps ${m.devBps})`, 'ATTACKER', r.tx);
  console.log(`(b) push: spot ${before.spot} -> ${after.spot}, twap ${before.twap} -> ${after.twap}, |spot-twap| ${after.dev} > devBps ${m.devBps}; attacker got ${got} tWETH`);
  return { ...r, before: { ...before, sqrtP: before.sqrtP.toString() }, after: { ...after, sqrtP: after.sqrtP.toString() }, wethGot: got.toString() };
});

// (c) immediately: the agent's swap hits the hook's spot check; tokens return, only marketFaults moves
await step('marketFault_refused', async () => {
  const r = await agentSwap(reserve / 2n);
  assert.deepEqual([r.event?.name, r.event?.reasonName, r.event?.faultName], ['Refused', 'SPOT_DEVIATES', 'MARKET_FAULT'], JSON.stringify(r.event));
  const [a, b] = [r.seatBefore, r.seatAfter];
  assert.deepEqual({ ...b, marketFaults: 0 }, { ...a, marketFaults: 0 }, 'seat changed beyond marketFaults');
  assert.equal(b.marketFaults, a.marketFaults + 1);
  log('REFUSED SPOT_DEVIATES / MARKET_FAULT', 'AGENT steady', r.tx);
  console.log('(c)', r.event); table(r);
  return r;
});

// (e) restore: sell all the WETH back, stop at the pre-push price
await step('marketFault_restore', async () => {
  const t0 = Date.now(), w = await bal(tWETH, attacker.address), r = await attackerSwap(false, w, BigInt(push.before.sqrtP));
  const after = await market();
  log(`RESTORE spot -> ${after.spot} (twap ${after.twap})`, 'ATTACKER', r.tx);
  let waited = 0;
  while (after.dev > Number(m.devBps) && waited < Number(env.MF_WAIT_SEC ?? 300)) { await new Promise((x) => setTimeout(x, 5000)); Object.assign(after, await market()); waited = Math.round((Date.now() - t0) / 1000); }
  console.log(`(e) restored: spot ${after.spot} twap ${after.twap} |dev| ${after.dev} (${after.dev <= Number(m.devBps) ? 'under' : 'STILL OVER'} devBps ${m.devBps}) after ${waited}s`);
  assert.ok(after.dev <= Number(m.devBps), 'deviation still over devBps: the live fleet would be refused');
  return { ...r, spot: after.spot, twap: after.twap, dev: after.dev, secondsUntilUnderDevBps: waited };
});
