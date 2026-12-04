import test from 'node:test';
import assert from 'node:assert/strict';
import { precheck, getSqrtPriceAtTick, toNumeraire, decay, roll, predictSwap, impactBps } from './precheck.js';
import { steady, twapSlicer } from './strategies.js';
import { minOutFrom } from './quote.js';

const SQRTP = 1446501726624926496477173928747177n; // live pool
const L = 36514837167011074n;
const base = () => ({
  mandate: { targetBps0: 5000n, maxImpactBps: 50n, devBps: 100n, floor: 50_000_000n, epoch: 3600n, decayBps: 500n, pool: { fee: 3000 } },
  seat: { active: true, suspended: false, W: 200_000_000n, used: 0n, epochStart: 1000n, lastBlock: 0n },
  consent: true,
  slot0: { sqrtPriceX96: SQRTP, tick: 0 },
  liquidity: L,
  twap: { tick: 0, ok: false },
  balances: { b0: 1000_000_000n, b1: 0n },
  block: { number: 100n, timestamp: 1100n },
});
const prop = (o = {}) => ({ zeroForOne: true, amountIn: 20_000_000n, minOut: 0n, deadline: 9999n, ...o });
const reason = (s, p) => precheck(s, p).reason;

test('tick -> sqrtP matches float math and the live pool', () => {
  assert.equal(getSqrtPriceAtTick(0), 1n << 96n);
  for (const t of [-887272, -50000, -1, 1, 60, 85176, 887272]) {
    const f = Number(getSqrtPriceAtTick(t)) / 2 ** 96;
    assert.ok(Math.abs(f / Math.pow(1.0001, t / 2) - 1) < 1e-9, `tick ${t}`);
  }
});

test('valuation: 1e18 tWETH at the live sqrtP is ~3000 tUSD, exact two-step floor', () => {
  const v = toNumeraire(10n ** 18n, SQRTP);
  assert.ok(v > 2900_000_000n && v < 3100_000_000n, String(v));
  const q = 1n << 96n;
  assert.equal(v, (((10n ** 18n * q) / SQRTP) * q) / SQRTP);
});

test('decay and roll match WindowMath by hand', () => {
  assert.equal(decay(200n, 50n, 500n, 2n), 186n); // 200->193->186
  assert.equal(decay(200n, 50n, 500n, 1000n), decay(200n, 50n, 500n, 64n)); // 64 cap
  assert.equal(decay(0n, 50n, 500n, 5n), 0n); // paused stays 0
  assert.equal(decay(40n, 50n, 500n, 5n), 40n); // below floor stays
  const s = base();
  s.mandate = { ...s.mandate, floor: 50n, decayBps: 500n, epoch: 10n };
  s.seat = { ...s.seat, W: 200n, used: 0n, epochStart: 0n };
  s.block = { number: 1n, timestamp: 25n }; // 2 idle epochs
  assert.deepEqual(roll(s), { W: 186n, used: 0n });
  s.seat.used = 5n; // used epoch does not decay: n-1 = 1 round
  assert.deepEqual(roll(s), { W: 193n, used: 0n });
  s.block.timestamp = 5n; // no epoch elapsed
  assert.deepEqual(roll(s), { W: 200n, used: 5n });
});

test('predicted impact: tiny order ~0 bps, huge order exceeds the cap', () => {
  const pool = { sqrtP: SQRTP, liquidity: L, fee: 3000 };
  const small = predictSwap(pool, true, 20_000_000n);
  assert.ok(small.impact <= 1n, String(small.impact));
  assert.ok(small.out > 0n);
  assert.equal(impactBps(SQRTP, SQRTP), 0n);
  const s = base();
  s.seat.W = 10n ** 15n;
  assert.equal(reason(s, prop({ amountIn: 10n ** 12n })), 'IMPACT_EXCEEDED');
});

test('precheck returns each reason in the gate order', () => {
  let s = base();
  const ok = precheck(s, prop());
  assert.equal(ok.ok, true);
  assert.equal(ok.value.value, 20_000_000n);

  // each state below also violates every later check, so the reason proves the order
  const bad = (patch) => {
    const x = base();
    x.seat = { ...x.seat, W: 1n, ...patch.seat };
    x.consent = patch.consent ?? true;
    x.twap = patch.twap ?? { tick: 5000, ok: true };
    return x;
  };
  const late = prop({ deadline: 1n, amountIn: 0n });
  assert.equal(reason(bad({ seat: { active: false, suspended: true } }), late), 'NotEnrolled');
  assert.equal(reason(bad({ consent: false, seat: { suspended: true } }), late), 'NoConsent');
  assert.equal(reason(bad({ seat: { suspended: true } }), late), 'ZeroAmount');
  const nz = prop({ deadline: 1n });
  assert.equal(reason(bad({ seat: { suspended: true } }), nz), 'SUSPENDED');
  assert.equal(reason(bad({}), nz), 'DEADLINE');
  assert.equal(reason(bad({}), prop()), 'OVER_WINDOW');
  s = base();
  s.twap = { tick: 5000, ok: true };
  assert.equal(reason(s, prop()), 'SPOT_DEVIATES');
  s = base();
  s.seat.W = 10n ** 15n;
  assert.equal(reason(s, prop({ amountIn: 10n ** 12n })), 'IMPACT_EXCEEDED');
  assert.equal(reason(base(), prop({ minOut: 10n ** 30n })), 'MIN_OUT');
});

test('precheck: window rolls before OVER_WINDOW; WETH input valued at TWAP; cooldown flag', () => {
  const s = base();
  s.seat.used = 190_000_000n;
  assert.equal(reason(s, prop()), 'OVER_WINDOW'); // 190 + 20 > 200
  s.block.timestamp = 1000n + 3600n; // new epoch, used resets
  assert.equal(precheck(s, prop()).ok, true);
  const w = base();
  w.twap = { tick: 0, ok: true }; // tick 0 => price 1: 1e6 wei of tWETH is worth 1e6 base units
  w.slot0.tick = 0;
  assert.equal(precheck(w, prop({ zeroForOne: false, amountIn: 1_000_000n })).value.value, 1_000_000n);
  const c = base();
  c.seat.lastBlock = 100n;
  assert.equal(precheck(c, prop()).cooldownUnknown, true);
});

test('steady: rebalances toward target within window and impact bound', () => {
  const s = base(); // 1000 tUSD, 0 tWETH, target 50%: dev = 500 tUSD, window 200 -> capped
  s.mandate.maxImpactBps = 10000n;
  assert.deepEqual(steady(s, { minTradeUsd: 1_000_000n }), { zeroForOne: true, amountIn: 200_000_000n });
  s.seat.W = 10n ** 12n; // window no longer binds: dev wins
  assert.equal(steady(s, { minTradeUsd: 1_000_000n }).amountIn, 500_000_000n);
  assert.equal(steady(s, { minTradeUsd: 600_000_000n }), null); // below min trade
  // a tight impact cap shrinks the order, and the result passes the gate mirror
  s.mandate.maxImpactBps = 2n;
  const p = steady(s, { minTradeUsd: 1_000_000n });
  assert.ok(p.amountIn < 500_000_000n && p.amountIn > 0n);
  assert.ok(predictSwap({ sqrtP: SQRTP, liquidity: L, fee: 3000 }, true, p.amountIn).impact <= 1n);
  assert.equal(precheck(s, { ...p, minOut: 0n, deadline: 9999n }).ok, true);
  // too much tWETH: sell tWETH, sized in tWETH units
  const w = base();
  w.mandate.maxImpactBps = 10000n;
  w.seat.W = 10n ** 12n;
  w.balances = { b0: 0n, b1: 10n ** 18n };
  const q = steady(w, { minTradeUsd: 1_000_000n });
  assert.equal(q.zeroForOne, false);
  assert.ok(q.amountIn > 4n * 10n ** 17n && q.amountIn < 6n * 10n ** 17n); // about half of it
  assert.equal(steady({ ...s, balances: { b0: 500_000_000n, b1: 0n }, liquidity: 0n }, { minTradeUsd: 1n }), null);
});

test('twapSlicer: min of slice, remainder and window; waits and finishes', () => {
  const s = base();
  const cfg = { zeroForOne: true, totalIn: 100_000_000n, sliceIn: 30_000_000n, intervalSec: 60n };
  assert.deepEqual(twapSlicer(s, cfg), { zeroForOne: true, amountIn: 30_000_000n });
  assert.deepEqual(twapSlicer(s, cfg, { doneIn: 90_000_000n, lastTs: 0n }), { zeroForOne: true, amountIn: 10_000_000n });
  assert.equal(twapSlicer(s, cfg, { doneIn: 100_000_000n, lastTs: 0n }), null); // done
  assert.equal(twapSlicer(s, cfg, { doneIn: 0n, lastTs: 1050n }), null); // waiting (1100 < 1110)
  assert.deepEqual(twapSlicer(s, cfg, { doneIn: 0n, lastTs: 1040n }), { zeroForOne: true, amountIn: 30_000_000n });
  s.seat.used = 185_000_000n; // 15 left in the window
  assert.equal(twapSlicer(s, cfg).amountIn, 15_000_000n);
  s.seat.used = s.seat.W - 1n; // 1 base unit left: dust waits for the next epoch (seen live: value rounded to 0, repeated)
  assert.equal(twapSlicer(s, cfg), null);
  assert.equal(twapSlicer(s, { ...cfg, zeroForOne: false, totalIn: 10n ** 16n, sliceIn: 5n * 10n ** 15n }), null);
});

test('minOutFrom', () => assert.equal(minOutFrom(10_000n, 50), 9950n));
