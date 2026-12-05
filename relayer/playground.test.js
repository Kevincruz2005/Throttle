// Unit tests, no chain: what each playground action sends, and when it refuses. Run: node --test relayer/playground.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPlay, seatView } from './playground.js';
import { toNumeraire } from '../agent/precheck.js';

const U = 10n ** 6n, Q96 = 2n ** 96n;
const sqrtP = 18257n * Q96; // ~3,000 tUSD per tWETH (tUSD 6 dp = currency0, tWETH 18 dp)
const cfg = { mandateId: 4n, account: '0x' + '22'.repeat(20), poolKey: { fee: 3000 } };
const state = ({ W = 50n * U, used = 0n, strikes = 0n, epochStart = 1000n, now = 1100n, b0 = 0n, b1 = 5n * 10n ** 18n } = {}) => ({
  mandate: { epoch: 600n, strikesMax: 3n, floor: 50n * U, decayBps: 500n, targetBps0: 6000n, maxImpactBps: 50n, pool: { fee: 3000 } },
  seat: { active: true, suspended: false, W, S: 50n * U, used, epochStart, strikes, fills: 0n, agentFaults: 0n, marketFaults: 0n },
  slot0: { sqrtPriceX96: sqrtP, tick: 0 }, liquidity: 10n ** 22n, twap: { tick: 0, ok: false },
  balances: { b0, b1 }, block: { number: 1n, timestamp: now },
});
const play = (action, s, out = 10n ** 15n) => buildPlay(null, cfg, action, { read: async () => s, quoteFn: async () => out });

test('clean: sells tWETH toward the target, within the free window, with a 50 bps minOut', async () => {
  const r = await play('clean', state({ used: 20n * U }));
  assert.equal(r.intent.zeroForOne, false);
  const v = toNumeraire(BigInt(r.intent.amountIn), sqrtP);
  assert.ok(v > 0n && v <= 30n * U, `value ${v}`);
  assert.equal(r.intent.minOut, String((10n ** 15n * 9950n) / 10000n));
  assert.equal(r.intent.deadline, '1400');
  assert.equal(r.intent.mandateId, '4');
});

test('clean and slipped refuse when the window is used up; the window frees when the epoch rolls', async () => {
  for (const a of ['clean', 'slipped']) assert.match((await play(a, state({ used: 50n * U }))).refused, /used up.*resets in 500s/);
  assert.ok((await play('clean', state({ used: 50n * U, now: 1700n }))).intent); // next epoch: used = 0
});

test('oversized: asks for more than the free window, so the gate refuses it before any token moves', async () => {
  const r = await play('oversized', state({ used: 10n * U }));
  assert.ok(toNumeraire(BigInt(r.intent.amountIn), sqrtP) > 40n * U);
  assert.equal(r.intent.minOut, '0');
});

test('oversized never sends the fault that would suspend the seat; strikes reset with the epoch', async () => {
  assert.ok((await play('oversized', state({ strikes: 1n }))).intent);
  assert.match((await play('oversized', state({ strikes: 2n }))).refused, /would suspend/);
  assert.ok((await play('oversized', state({ strikes: 2n, now: 1600n }))).intent);
});

test('slipped: 1 tUSD of tWETH with minOut 1% above the quote, so the pool cannot meet it', async () => {
  const r = await play('slipped', state(), 1000n);
  assert.equal(r.intent.minOut, '1011');
  assert.ok(toNumeraire(BigInt(r.intent.amountIn), sqrtP) <= U);
  assert.equal((await play('slipped', state({ b1: 0n, b0: 100n * U }), 1000n)).intent.zeroForOne, true);
});

test('suspended or not enrolled: nothing is sent', async () => {
  const s = state(); s.seat.suspended = true;
  assert.match((await play('clean', s)).refused, /suspended/);
  const t = state(); t.seat.active = false;
  assert.match((await play('clean', t)).refused, /not enrolled/);
});

test('seatView applies the lazy epoch roll', () => {
  const v = seatView(state({ used: 30n * U, strikes: 2n, now: 1700n }));
  assert.equal(v.used, 0n);
  assert.equal(v.strikes, 0n);
  assert.equal(v.epochEndsAt, 2200n);
});
