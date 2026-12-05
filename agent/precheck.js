// Mirrors ThrottleGate.swap, ThrottleHook and PriceMath in the gate's order. All integer math is BigInt with
// Solidity floor semantics (FullMath.mulDiv floors).
const Q96 = 1n << 96n;
const mulDiv = (a, b, c) => (a * b) / c;
const mulDivUp = (a, b, c) => (a * b + c - 1n) / c;

// ported from v4-core TickMath.getSqrtPriceAtTick (constants copied from node_modules/@uniswap/v4-core)
const TICK_K = [
  0xfffcb933bd6fad37aa2d162d1a594001n, 0xfff97272373d413259a46990580e213an, 0xfff2e50f5f656932ef12357cf3c7fdccn,
  0xffe5caca7e10e4e61c3624eaa0941cd0n, 0xffcb9843d60f6159c9db58835c926644n, 0xff973b41fa98c081472e6896dfb254c0n,
  0xff2ea16466c96a3843ec78b326b52861n, 0xfe5dee046a99a2a811c461f1969c3053n, 0xfcbe86c7900a88aedcffc83b479aa3a4n,
  0xf987a7253ac413176f2b074cf7815e54n, 0xf3392b0822b70005940c7a398e4b70f3n, 0xe7159475a2c29b7443b29c7fa6e889d9n,
  0xd097f3bdfd2022b8845ad8f792aa5825n, 0xa9f746462d870fdf8a65dc1f90e061e5n, 0x70d869a156d2a1b890bb3df62baf32f7n,
  0x31be135f97d08fd981231505542fcfa6n, 0x9aa508b5b7a84e1c677de54f3e99bc9n, 0x5d6af8dedb81196699c329225ee604n,
  0x2216e584f5fa1ea926041bedfe98n, 0x48a170391f7dc42444e8fa2n,
];
export function getSqrtPriceAtTick(tick) {
  const abs = BigInt(tick < 0 ? -tick : tick);
  let p = abs & 1n ? TICK_K[0] : 1n << 128n;
  for (let i = 1; i < 20; i++) if (abs & (1n << BigInt(i))) p = (p * TICK_K[i]) >> 128n;
  if (tick > 0) p = ((1n << 256n) - 1n) / p;
  return (p >> 32n) + (p & 0xffffffffn ? 1n : 0n);
}

// PriceMath
export const toNumeraire = (amount1, sqrtP) => mulDiv(mulDiv(amount1, Q96, sqrtP), Q96, sqrtP);
export const fromNumeraire = (v, sqrtP) => mulDiv(mulDiv(v, sqrtP, Q96), sqrtP, Q96); // inverse, floor (not in the gate)
export function impactBps(pre, post) {
  const r = mulDiv(post, Q96, pre);
  const p = mulDiv(r, r, Q96);
  const diff = p > Q96 ? p - Q96 : Q96 - p;
  return mulDiv(diff, 10000n, Q96);
}

// shortcut: assumes one liquidity range (our full-range seed); upgrade to tick-walking if others add concentrated liquidity
// Exact-input swap, fee taken from the input (v4 SwapMath: amountLessFee = floor(amount * (1e6 - fee) / 1e6)).
export function predictSwap({ sqrtP, liquidity: L, fee }, zeroForOne, amountIn) {
  const less = mulDiv(amountIn, 1_000_000n - BigInt(fee), 1_000_000n);
  let next, out;
  if (zeroForOne) {
    const n1 = L << 96n;
    next = mulDivUp(n1, sqrtP, n1 + less * sqrtP);
    out = mulDiv(L, sqrtP - next, Q96);
  } else {
    next = sqrtP + (less << 96n) / L;
    out = mulDiv(L << 96n, next - sqrtP, next) / sqrtP;
  }
  return { out, post: next, impact: impactBps(sqrtP, next) };
}

/** The gate's valuation price: TWAP tick if ok, else spot. */
export const valuationSqrtP = (s) => (s.twap.ok ? getSqrtPriceAtTick(s.twap.tick) : s.slot0.sqrtPriceX96);

export function decay(W, F, decayBps, epochs) {
  if (W === 0n || W <= F) return W;
  let w = W;
  for (let i = 0n, n = epochs > 64n ? 64n : epochs; i < n; i++) {
    const next = w - ((w - F) * decayBps) / 10000n;
    if (next === w) break;
    w = next;
  }
  return w;
}

/** Seat window after the gate's lazy epoch roll at state.block.timestamp: { W, used }. */
export function roll({ mandate: m, seat: s, block }) {
  const n = (block.timestamp - s.epochStart) / m.epoch;
  if (n === 0n) return { W: s.W, used: s.used };
  return { W: decay(s.W, m.floor, m.decayBps, s.used === 0n ? n : n - 1n), used: 0n };
}

/** The seat as the gate will see it on the next trade (lazy epoch roll applied). */
export function seatView(s) {
  const { W, used } = roll(s);
  const n = (s.block.timestamp - s.seat.epochStart) / s.mandate.epoch;
  return {
    W, used, strikes: n > 0n ? 0n : s.seat.strikes, strikesMax: s.mandate.strikesMax, suspended: s.seat.suspended,
    fills: s.seat.fills, agentFaults: s.seat.agentFaults, marketFaults: s.seat.marketFaults,
    epochEndsAt: s.seat.epochStart + (n + 1n) * s.mandate.epoch, now: s.block.timestamp,
  };
}

/** Window value (tUSD units) of `amountIn` of the input token, as the gate values it. */
export const valueOf = (s, zeroForOne, amountIn) => (zeroForOne ? amountIn : toNumeraire(amountIn, valuationSqrtP(s)));

export function precheck(state, { zeroForOne, amountIn, minOut = 0n, deadline }) {
  const { mandate: m, seat: s } = state;
  const no = (reason) => ({ ok: false, reason });
  if (!s.active) return no('NotEnrolled');
  if (!state.consent) return no('NoConsent');
  if (amountIn === 0n) return no('ZeroAmount');
  const { W, used } = roll(state);
  const value = valueOf(state, zeroForOne, amountIn);
  if (s.suspended) return no('SUSPENDED');
  // COOLDOWN needs the inclusion block, which we cannot know; flag it and carry on
  const cooldownUnknown = s.lastBlock >= BigInt(state.block.number);
  if (state.block.timestamp > deadline) return no('DEADLINE');
  if (used + value > W) return no('OVER_WINDOW');

  const spot = state.slot0.tick;
  if (state.twap.ok && Math.abs(spot - state.twap.tick) > Number(m.devBps)) return no('SPOT_DEVIATES');
  if (state.liquidity === 0n) return no('NO_LIQUIDITY'); // not a gate reason: the swap would move nothing
  const p = predictSwap({ sqrtP: state.slot0.sqrtPriceX96, liquidity: state.liquidity, fee: m.pool.fee }, zeroForOne, amountIn);
  if (p.impact > m.maxImpactBps) return no('IMPACT_EXCEEDED');
  if (p.out < minOut) return no('MIN_OUT');
  const res = { ok: true, value: { value, out: p.out, impactBps: p.impact, W, used } };
  if (cooldownUnknown) res.cooldownUnknown = true;
  return res;
}
