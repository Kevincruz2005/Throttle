import { roll, valuationSqrtP, toNumeraire, fromNumeraire, predictSwap, valueOf } from './precheck.js';

const MIN_SLICE_USD = 1_000_000n; // 1 tUSD

const min = (...xs) => xs.reduce((a, b) => (b < a ? b : a));
const availWindow = (s) => {
  const { W, used } = roll(s);
  return W > used ? W - used : 0n;
};
// tUSD-value of the window expressed in input-token units
const toInput = (s, zeroForOne, v) => (zeroForOne ? v : fromNumeraire(v, valuationSqrtP(s)));

/** Largest amountIn <= hi whose predicted impact is <= capBps (impact is monotone in size). */
function maxByImpact(s, zeroForOne, hi, capBps) {
  const pool = { sqrtP: s.slot0.sqrtPriceX96, liquidity: s.liquidity, fee: s.mandate.pool.fee };
  let lo = 0n;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if (predictSwap(pool, zeroForOne, mid).impact <= capBps) lo = mid;
    else hi = mid - 1n;
  }
  return lo;
}

/** Rebalance toward targetBps0 as the gate's credit measures it. minTradeUsd is in tUSD base units (6 dp). */
// unbounded (LANES): size by deviation, balance and impact only; the lane chooser decides fast / held / refused
export function steady(state, { minTradeUsd, unbounded = false }) {
  const { mandate: m, balances: { b0, b1 } } = state;
  if (state.liquidity === 0n) return null;
  const sqrtP = valuationSqrtP(state);
  const V = b0 + toNumeraire(b1, sqrtP);
  const dev = b0 - (m.targetBps0 * V) / 10000n; // same floor as WindowMath.deviation
  const abs = dev < 0n ? -dev : dev;
  if (abs < minTradeUsd) return null;
  const zeroForOne = dev > 0n; // too much tUSD: sell it
  const want = zeroForOne ? abs : fromNumeraire(abs, sqrtP);
  const hi = min(want, ...(unbounded ? [] : [toInput(state, zeroForOne, availWindow(state))]), zeroForOne ? b0 : b1);
  const amountIn = maxByImpact(state, zeroForOne, hi, m.maxImpactBps / 2n);
  return amountIn === 0n ? null : { zeroForOne, amountIn };
}

/** Next child order of a TWAP slice schedule. progress = { doneIn, lastTs } (bigints). */
export function twapSlicer(state, { zeroForOne, totalIn, sliceIn, intervalSec }, progress = { doneIn: 0n, lastTs: 0n }) {
  const left = totalIn - progress.doneIn;
  if (left <= 0n || state.block.timestamp < progress.lastTs + intervalSec) return null;
  const amountIn = min(sliceIn, left, toInput(state, zeroForOne, availWindow(state)));
  // a window-cut slice worth < 1 tUSD waits for the next epoch: its value can round to 0 and never use up the window
  if (amountIn < min(sliceIn, left) && valueOf(state, zeroForOne, amountIn) < MIN_SLICE_USD) return null;
  return amountIn === 0n ? null : { zeroForOne, amountIn };
}
