import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tusdOf } from '../src/gate.js';

test('tusdOf: the tUSD side of a fill in either direction, and refusals only when in tUSD', () => {
  assert.equal(tusdOf({ amountIn: '20000000', amountOut: '6656168608670000' }), '20000000'); // tUSD in
  assert.equal(tusdOf({ amountIn: '6656168608670000', amountOut: '19900000' }), '19900000'); // tWETH in
  assert.equal(tusdOf({ amountIn: '100000000' }), '100000000'); // refused, tUSD in
  assert.equal(tusdOf({ amountIn: '30000000000000000' }), null); // refused, tWETH in
  assert.equal(tusdOf({}), null); // a window change with no trade
});
