// Read-only: node --env-file=.env agent/quote.fork.js  (needs SEPOLIA_RPC_URL)
import { createPublicClient, http } from 'viem';
import { readFileSync } from 'node:fs';
import { readState } from './market.js';
import { quote } from './quote.js';
import { predictSwap } from './precheck.js';

const dep = JSON.parse(readFileSync(new URL('../deployments/sepolia.json', import.meta.url), 'utf8'));
const d = dep.core.deploy;
const publicClient = createPublicClient({ transport: http(process.env.SEPOLIA_RPC_URL) });
const state = await readState(publicClient, {
  gate: d.gate, hook: d.hook, stateView: '0xe1dd9c3fa50edb962e442f60dfbc432e24537e4c',
  mandateId: BigInt(dep.core.mandate.id), account: dep.spike.account.address, poolId: d.poolId, tUSD: d.tUSD, tWETH: d.tWETH,
});
const amountIn = 20_000_000n;
const pool = { sqrtP: state.slot0.sqrtPriceX96, liquidity: state.liquidity, fee: state.mandate.pool.fee };
for (const zeroForOne of [true, false]) {
  const inAmt = zeroForOne ? amountIn : 10n ** 16n;
  const q = await quote(publicClient, { poolKey: d.pool, zeroForOne, amountIn: inAmt });
  const p = predictSwap(pool, zeroForOne, inAmt);
  console.log({ zeroForOne, amountIn: inAmt, quoter: q, closedForm: p.out, impactBps: p.impact, diff: q - p.out });
}
console.log({ sqrtP: pool.sqrtP, tick: state.slot0.tick, L: pool.liquidity, twap: state.twap, balances: state.balances, block: state.block.number });
