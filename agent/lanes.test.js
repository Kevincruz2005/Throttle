import test from 'node:test';
import assert from 'node:assert/strict';
import { backoff, chooseLane } from './lanes.js';

const U = 10n ** 6n;
const q = (o = {}) => ({ amount: 20n * U, W: 50n * U, used: 10n * U, ceiling: 1000n * U, suspended: false, pendingHeld: null, ...o });

test('chooseLane: fast within the remaining window, edge inclusive', () => {
  assert.equal(chooseLane(q({ amount: 40n * U })).lane, 'fast');
  assert.equal(chooseLane(q({ amount: 40n * U + 1n })).lane, 'held');
  assert.equal(chooseLane(q({ used: 60n * U, amount: 1n })).lane, 'held'); // used above W: nothing remains
});

test('chooseLane: held between the remaining window and the ceiling, one pending at most', () => {
  assert.deepEqual(chooseLane(q({ amount: 500n * U })), { lane: 'held', skip: false });
  assert.deepEqual(chooseLane(q({ amount: 1000n * U })), { lane: 'held', skip: false }); // ceiling inclusive
  const p = chooseLane(q({ amount: 500n * U, pendingHeld: 7n }));
  assert.equal(p.skip, true);
  assert.equal(p.reason, 'held: one already pending txId 7');
  assert.equal(chooseLane(q({ amount: 500n * U, pendingHeld: 0n })).skip, true); // txId 0 is still a pending one
  assert.equal(chooseLane(q({ pendingHeld: 7n })).lane, 'fast'); // a pending held does not block the fast lane
});

test('chooseLane: refused over the ceiling or when suspended', () => {
  assert.equal(chooseLane(q({ amount: 1000n * U + 1n })).lane, 'refused');
  assert.match(chooseLane(q({ suspended: true })).reason, /suspended/);
  assert.equal(chooseLane(q({ suspended: true, amount: 1n })).lane, 'refused');
  assert.equal(chooseLane(q({ active: false })).lane, 'refused');
});

const c = (o = {}) => ({ congestingFee: 3000, blockTicksUsed: 0, blockCapTicks: 100, ...o });
test('backoff: calm pool keeps the amount', () => assert.deepEqual(backoff({ amount: 100n, congestion: c(), baseFee: 3000 }), { action: 'ok', amount: 100n }));
test('backoff: half the cap used halves', () => {
  assert.deepEqual(backoff({ amount: 100n, congestion: c({ blockTicksUsed: 50 }), baseFee: 3000 }), { action: 'halve', amount: 50n });
  assert.equal(backoff({ amount: 100n, congestion: c({ blockTicksUsed: 49 }), baseFee: 3000 }).action, 'ok');
});
test('backoff: fee at twice base halves, once (not twice, when both signals fire)', () => {
  assert.equal(backoff({ amount: 100n, congestion: c({ congestingFee: 5999 }), baseFee: 3000 }).action, 'ok');
  assert.equal(backoff({ amount: 100n, congestion: c({ congestingFee: 6000 }), baseFee: 3000 }).amount, 50n);
  assert.equal(backoff({ amount: 100n, congestion: c({ congestingFee: 9000, blockTicksUsed: 60 }), baseFee: 3000 }).amount, 50n);
});
test('backoff: cap used up skips the tick', () => {
  assert.deepEqual(backoff({ amount: 100n, congestion: c({ blockTicksUsed: 100 }), baseFee: 3000 }), { action: 'skip', amount: 0n });
  assert.equal(backoff({ amount: 100n, congestion: c({ blockTicksUsed: 150 }), baseFee: 3000 }).action, 'skip');
});
