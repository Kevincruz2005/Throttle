import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, parseInputs } from '../src/lib.js';

const ok = { ...DEFAULTS, agent: '0x172F24C1bD597e7292e3B7e7C9708d10ffA3f40D' };
test('defaults are mandate 1 parameters', () => {
  const p = parseInputs(ok);
  assert.deepEqual([p.targetBps0, p.budget, p.floor, p.ceiling, p.step], [6000, 20_000_000n, 50_000_000n, 1_000_000_000n, 25_000_000n]);
});
test('bad inputs are rejected', () => {
  for (const bad of [{ mix: '100' }, { budget: '0' }, { floor: '2000' }, { ceiling: 'abc' }, { agent: '0x1' }]) assert.throws(() => parseInputs({ ...ok, ...bad }));
});
