// Brings ThrottleRouterHook live next to the existing deployment: CREATE2 hook, dynamic-fee pool at the existing pool's
// spot, seeded like it, mandate 3 on it (mandate 1's terms, accepts mandate 1), steady enrolled, TWAP warmed, one gate fill.
//   node --env-file=.env scripts/router-pool.js     (resumable; steps router_*; needs `forge build` in contracts/; run on an anvil fork first)
// Overrides: SEPOLIA_RPC_URL, DEPLOYMENTS_PATH, TX_LOG_PATH. ROUTER_TWAP_WAIT_SEC (default 65: the hook writes one observation per 60 s).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { concat, encodeAbiParameters, getContractAddress, keccak256, pad, parseAbi, parseEventLogs, toHex } from 'viem';
import { agentCall } from '../relayer/bloxchain.js';
import { minOutFrom, quote } from '../agent/quote.js';
import { principal, relayer, agent, pub, dep, step, log, gateAbi, erc20Abi, fn, encodeParams, opType, env } from './lib.js';

const PM = '0xE03A1074c86CFeDd5C142C4F04F1a1536e203543', LIQ = '0x0C478023803a644c94c4CE1C1e7b9A087e411B0A';
const SWAP_TEST = '0x9b6b46e2c869aa39918db7f52f5557fe577b6eee', STATE_VIEW = '0xe1dd9c3fa50edb962e442f60dfbc432e24537e4c';
const CREATE2_DEPLOYER = '0x4e59b44847b379578588920cA78FbF26c0B4956C', FLAGS = (1n << 13n) | (1n << 7n) | (1n << 6n), DYNAMIC = 0x800000;
const MAX = 2n ** 256n - 1n, Q96 = 2n ** 96n;
const { gate, tUSD, tWETH, poolId: oldPoolId } = dep.core.deploy;
const admin = dep.core.admin.address, steadyAcct = dep.spike.account.address;
const art = JSON.parse(readFileSync(new URL('../contracts/out/ThrottleRouterHook.sol/ThrottleRouterHook.json', import.meta.url), 'utf8'));
const abi = parseAbi([
  'function initialize((address,address,uint24,int24,address) key, uint160 sqrtPriceX96) returns (int24)',
  'function modifyLiquidity((address,address,uint24,int24,address) key, (int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt) params, bytes hookData) payable returns (int256)',
  'function swap((address,address,uint24,int24,address) key, (bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96) params, (bool takeClaims, bool settleUsingBurn) settings, bytes hookData) payable returns (int256)',
  'function getSlot0(bytes32) view returns (uint160 sqrtPriceX96, int24 tick, uint24, uint24)', 'function getLiquidity(bytes32) view returns (uint128)',
  'function mint(address to, uint256 amount)', 'function approve(address,uint256) returns (bool)', 'function allowance(address,address) view returns (uint256)',
  'function twapTick(bytes32) view returns (int24 tick, bool ok)',
]);
const read = (address, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const gateRead = (functionName, args) => pub.readContract({ address: gate, abi: gateAbi, functionName, args });
const me = principal.address;
/** Principal tx, waited; returns {tx, gasUsed}. */
const send = async (why, req) => {
  const hash = await principal.walletClient.writeContract({ abi, ...req });
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, 'success', why);
  log(why, 'PRINCIPAL', hash);
  return { tx: hash, gasUsed: r.gasUsed };
};
const sum = (txs) => ({ txs, gasUsed: txs.reduce((a, t) => a + t.gasUsed, 0n) });
const approveMax = async (token, spender, who) => {
  if ((await read(token, 'allowance', [me, spender])) > MAX / 2n) return [];
  return [await send(`approve ${spender === LIQ ? 'PoolModifyLiquidityTest' : 'PoolSwapTest'} (${who})`, { address: token, functionName: 'approve', args: [spender, MAX] })];
};
const tuple = (k) => [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks];

// 1. hook at a CREATE2 address whose low 14 bits are the flags -------------------------------------------------------
const hookRes = await step('router_hook', async () => {
  const args = encodeAbiParameters(
    ['address', 'address', 'address', 'uint24', 'uint24', 'uint24', 'uint24', 'uint16', 'uint32'].map((type) => ({ type })),
    [PM, gate, me, 3000, 70, 30, 50000, 5000, 100],
  );
  const initCode = concat([art.bytecode.object, args]), bytecodeHash = keccak256(initCode);
  let salt, address;
  for (let i = 0n; ; i++) {
    salt = pad(toHex(i), { size: 32 });
    address = getContractAddress({ opcode: 'CREATE2', from: CREATE2_DEPLOYER, salt, bytecodeHash });
    if ((BigInt(address) & 0x3fffn) === FLAGS) break;
  }
  const hash = await principal.walletClient.sendTransaction({ to: CREATE2_DEPLOYER, data: concat([salt, initCode]) });
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, 'success');
  assert.ok(await pub.getCode({ address }), 'no code at the mined address');
  log(`deploy ThrottleRouterHook ${address} (salt ${salt})`, 'PRINCIPAL', hash);
  return { address, salt, tx: hash, gasUsed: r.gasUsed };
});
const hook = hookRes.address;
assert.equal((BigInt(hook) & 0x3fffn), FLAGS, 'hook flag bits');
const hookAbi = art.abi;

// 2. pool at the existing pool's spot ----------------------------------------------------------------------------------
const key = { currency0: tUSD, currency1: tWETH, fee: DYNAMIC, tickSpacing: 60, hooks: hook };
const poolRes = await step('router_pool', async () => {
  const [sqrtP] = await read(STATE_VIEW, 'getSlot0', [oldPoolId]);
  const t = await send(`initialize dynamic-fee pool at sqrtP ${sqrtP}`, { address: PM, functionName: 'initialize', args: [tuple(key), sqrtP] });
  const id = keccak256(encodeAbiParameters(['address', 'address', 'uint24', 'int24', 'address'].map((type) => ({ type })), tuple(key)));
  return { pool: key, poolId: id, sqrtP, ...t };
});
const poolId = poolRes.poolId;

// 3. full-range liquidity comparable to the existing pool -------------------------------------------------------------
await step('router_liquidity', async () => {
  const L = await read(STATE_VIEW, 'getLiquidity', [oldPoolId]), sqrtP = BigInt(poolRes.sqrtP);
  const need = [(L * Q96) / sqrtP + 1n, (L * sqrtP) / Q96 + 1n].map((x) => x + x / 100n); // +1% margin for the usable-tick rounding
  const txs = [];
  for (const [token, n, who] of [[tUSD, need[0], 'tUSD'], [tWETH, need[1], 'tWETH']]) {
    const have = await pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [me] });
    if (have < n) txs.push(await send(`mint ${n - have} ${who} to principal`, { address: token, functionName: 'mint', args: [me, n - have] }));
    txs.push(...(await approveMax(token, LIQ, who)));
  }
  txs.push(await send(`add full-range liquidity ${L}`, { address: LIQ, functionName: 'modifyLiquidity', args: [tuple(key), { tickLower: -887220, tickUpper: 887220, liquidityDelta: L, salt: pad('0x00', { size: 32 }) }, '0x'] }));
  assert.equal(await read(STATE_VIEW, 'getLiquidity', [poolId]), L);
  return { liquidity: L, ...sum(txs) };
});

// 4. mandate 3, as mandate 2 in portability.js, on the new pool --------------------------------------------------------
const F = Object.fromEntries(['createMandate', 'enroll', 'setAcceptFrom', 'setConsent'].map((n) => [n, fn(gateAbi, n)]));
const ownerCall = (acct, name, args) =>
  agentCall(principal, relayer, acct, { target: gate, selector: F[name].selector, params: encodeParams(gateAbi, name, args), operationType: opType(F[name].op), gasLimit: 1_500_000n });
const { admin: _a, ...terms } = await gateRead('mandateOf', [1n]);
const mRes = await step('router_mandate', async () => {
  const { hash, gasUsed } = await ownerCall(admin, 'createMandate', [{ ...terms, pool: key, admin, capacityUsed: 0n }]);
  const [ev] = parseEventLogs({ abi: gateAbi, eventName: 'MandateCreated', logs: (await pub.getTransactionReceipt({ hash })).logs.filter((l) => l.address.toLowerCase() === gate.toLowerCase()) });
  if (!ev) throw new Error('no MandateCreated');
  log(`createMandate on the router pool (mandate 1's terms), id ${ev.args.mandateId}, owner-signed via admin account`, 'RELAYER → admin account → gate', hash);
  return { id: ev.args.mandateId, tx: hash, gasUsed };
});
const m3 = BigInt(mRes.id);
await step('router_acceptFrom', async () => {
  const { hash, gasUsed } = await ownerCall(admin, 'setAcceptFrom', [m3, 1n, true]);
  log(`setAcceptFrom(${m3}, 1, true), owner-signed via admin account`, 'RELAYER → admin account → gate', hash);
  return { tx: hash, gasUsed };
});
await step('router_consent_steady', async () => {
  const { hash, gasUsed } = await ownerCall(steadyAcct, 'setConsent', [m3, true]);
  log(`owner-signed setConsent(${m3}, true) from AGENT_STEADY's account`, 'RELAYER → account → gate', hash);
  return { tx: hash, gasUsed };
});
const enr = await step('router_enroll_steady', async () => {
  const { hash, gasUsed } = await ownerCall(admin, 'enroll', [m3, steadyAcct]);
  const s = await gateRead('seatOf', [m3, steadyAcct]);
  log(`enroll AGENT_STEADY account in mandate ${m3} (W = F, S = ${s.S}), owner-signed via admin account`, 'RELAYER → admin account → gate', hash);
  return { tx: hash, gasUsed, W: s.W, S: s.S };
});
const half = (await gateRead('seatOf', [1n, steadyAcct])).maxW / 2n;
const expectedS = half > terms.ceiling ? terms.ceiling : half > terms.floor ? half : terms.floor;
console.log(`mandate ${m3}: steady S = ${enr.S} (rule max(F, min(C, maxW1/2)) = ${expectedS})`);
assert.equal(BigInt(enr.S), expectedS, 'S does not match the gate rule');

// 5. warm the TWAP: two principal swaps >= 60 s apart ------------------------------------------------------------------
await step('router_twap', async () => {
  const txs = [...(await approveMax(tUSD, SWAP_TEST, 'tUSD')), ...(await approveMax(tWETH, SWAP_TEST, 'tWETH'))];
  const dust = async (n) => send(`dust swap ${n} (TWAP observation)`, { address: SWAP_TEST, functionName: 'swap', args: [tuple(key), { zeroForOne: true, amountSpecified: -1_000_000n, sqrtPriceLimitX96: 4295128740n }, { takeClaims: false, settleUsingBurn: false }, '0x'] });
  txs.push(await dust(1));
  await new Promise((r) => setTimeout(r, Number(env.ROUTER_TWAP_WAIT_SEC ?? 65) * 1000));
  txs.push(await dust(2));
  const [twap, ok] = await read(hook, 'twapTick', [poolId]);
  assert.ok(ok, 'TWAP not live after two observations');
  return { twap, ...sum(txs) };
});

// 6. one in-window gate fill by steady on mandate 3 ----------------------------------------------------------------------
const fillRes = await step('router_fill', async () => {
  const amountIn = 5_000_000n, f = fn(gateAbi, 'swap', [1n, true, 1n, 1n, 1n]);
  const minOut = minOutFrom(await quote(pub, { poolKey: key, zeroForOne: true, amountIn }), 50);
  const deadline = (await pub.getBlock()).timestamp + 300n;
  const { hash, gasUsed } = await agentCall(agent, relayer, steadyAcct, { target: gate, selector: f.selector, params: encodeParams(gateAbi, 'swap', [m3, true, amountIn, minOut, deadline]), operationType: opType(f.op), gasLimit: 3_000_000n });
  const logs = (await pub.getTransactionReceipt({ hash })).logs;
  const filled = parseEventLogs({ abi: gateAbi, eventName: 'Filled', logs: logs.filter((l) => l.address.toLowerCase() === gate.toLowerCase()) })[0];
  const priced = parseEventLogs({ abi: hookAbi, eventName: 'SwapPriced', logs: logs.filter((l) => l.address.toLowerCase() === hook.toLowerCase()) })[0];
  assert.ok(filled && priced, 'expected Filled and SwapPriced');
  const [feePips, d, used, cap] = await pub.readContract({ address: hook, abi: hookAbi, functionName: 'congestion', args: [tuple(key)] });
  log(`FILLED ${amountIn} tUSD on mandate ${m3}, SwapPriced fee ${priced.args.feePips} pips, restoring ${priced.args.restoring}`, 'AGENT steady', hash);
  console.log(`SwapPriced feePips ${priced.args.feePips} restoring ${priced.args.restoring} twap ${priced.args.twapTick}; congestion(key) = fee ${feePips} pips, dev ${d} ticks, used ${used}, cap ${cap}`);
  return { tx: hash, gasUsed, amountIn, amountOut: filled.args.amountOut, impactBps: filled.args.impactBps, feePips: priced.args.feePips, restoring: priced.args.restoring, preTick: priced.args.preTick, postTick: priced.args.postTick, twapTick: priced.args.twapTick, congestion: { feePips, dev: d, used, cap } };
});
console.log(`done: hook ${hook}, pool ${poolId}, mandate ${m3}, fill fee ${fillRes.feePips} pips`);
