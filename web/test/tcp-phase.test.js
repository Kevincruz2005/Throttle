import assert from 'node:assert/strict';
import { test } from 'node:test';
import { phaseOf, toSteps } from '../src/wchart.js';

const wc = (tx, why, oldW, W, S) => ({ kind: 'WindowChanged', tx, why, oldW, W, S, t: 0, block: 0 });

// Phases follow WindowMath: grow doubles below S (slow start), else adds a step; halve; decay.
test('TCP phase of a transaction comes from the gate\'s WindowChanged reasons', () => {
  assert.equal(phaseOf([]), null);
  assert.equal(phaseOf([{ why: 'grow', oldW: 50, S: 25 }]), 'ai');
  assert.equal(phaseOf([{ why: 'grow', oldW: 50, S: 100 }, { why: 'grow', oldW: 100, S: 100 }]), 'ss');
  assert.equal(phaseOf([{ why: 'decay', oldW: 80, S: 25 }, { why: 'grow', oldW: 60, S: 25 }]), 'ai'); // the last change decides
  assert.equal(phaseOf([{ why: 'halve', oldW: 75, S: 37 }]), 'md');
  assert.equal(phaseOf([{ why: 'enroll', oldW: 0, S: 25 }]), null);
});

test('toSteps carries S and the phase; enrolment is the start, not a step', () => {
  const { start, startS, steps } = toSteps([wc('a', 'enroll', 0, 50, 25), wc('b', 'grow', 50, 75, 25), wc('c', 'halve', 75, 50, 37)]);
  assert.deepEqual([start, startS], [50, 25]);
  assert.deepEqual(steps.map((s) => [s.phase, s.W, s.S]), [['ai', 75, 25], ['md', 50, 37]]);
});
