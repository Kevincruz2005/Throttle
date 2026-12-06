import assert from 'node:assert/strict';
import { test } from 'node:test';
import { roundsOf } from '../src/tcpflow.js';

const T = (n) => String(n * 1e6), W = (n) => n * 1e6;
const clean = (before, w, tusd) => ({ kind: 'clean', before: W(before), W: W(w), amountIn: T(tusd), amountOut: '9999999999999999' });

test('roundsOf: a round ends where W changes; held trades and idle decay belong to no round', () => {
  const steps = [
    clean(50, 50, 20), // r1
    { kind: 'agent', before: W(50), W: W(50), amountIn: T(100), reason: 'OVER_WINDOW' }, // r1: refused, the floor holds the window
    clean(50, 50, 100), // held: 100 tUSD over a 50 window, owner approved, no credit
    clean(50, 75, 50), // r1 closes: the window grows
    clean(75, 75, 25), // r2
    { kind: 'change', before: W(75), W: W(50), phase: 'decay' }, // idle decay, no trade
    clean(50, 50, 20), // r3
  ];
  assert.deepEqual(roundsOf(steps).map((r) => r.round), [1, 1, null, 1, 2, null, 3]);
  assert.deepEqual(roundsOf(steps).map((r) => r.held), [false, false, true, false, false, false, false]);
  assert.deepEqual(roundsOf(steps).map((r) => r.idle), [false, false, false, false, false, true, false]);
});

test('roundsOf: idle decay right after a round closes does not skip a round number', () => {
  const steps = [clean(50, 75, 50), { kind: 'change', before: W(75), W: W(60), phase: 'decay' }, clean(60, 60, 10)];
  assert.deepEqual(roundsOf(steps).map((r) => r.round), [1, null, 2]);
});

test('roundsOf: a halving ends its round too', () => {
  const r = roundsOf([clean(75, 75, 10), { kind: 'agent', before: W(75), W: W(50), amountIn: T(200), reason: 'OVER_WINDOW' }, clean(50, 50, 10)]);
  assert.deepEqual(r.map((x) => x.round), [1, 1, 2]);
});
