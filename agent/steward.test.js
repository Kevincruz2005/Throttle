import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canHire, decide, readFleet, table } from './steward.js';

const P = { maxAgentFaults: '8', hireMinWindow: '50000000', hireIfSuspended: 'false', maxFleet: '4' };
const rec = (status, window, agentFaults) => ({ status, window, agentFaults });
const texts = { 'throttle.fleet': 'steady,llm', ...Object.fromEntries(Object.entries(P).map(([k, v]) => [`throttle.policy.${k}`, v])) };
const db = {
  'mandate-1.t.eth': texts,
  'steady.t.eth': { 'throttle.status': 'active', 'throttle.window': '86642945', 'throttle.agentFaults': '1' },
  'llm.t.eth': { 'throttle.status': 'suspended', 'throttle.window': '50000000', 'throttle.agentFaults': '7' },
};
const getText = async (n, k) => db[n]?.[k] ?? null;

test('canHire: suspended refused unless allowed; faults and window limits', () => {
  assert.equal(canHire(P, rec('suspended', '99000000', '0')).ok, false);
  assert.equal(canHire({ ...P, hireIfSuspended: 'true' }, rec('suspended', '99000000', '0')).ok, true);
  assert.equal(canHire(P, rec('active', '99000000', '9')).ok, false);
  assert.equal(canHire(P, rec('active', '49999999', '0')).ok, false);
  assert.equal(canHire(P, rec('active', '50000000', '8')).ok, true);
  assert.equal(canHire({}, rec('active', '1', '99')).ok, true); // missing policy: checks skipped
  assert.equal(canHire(P, { status: null, window: null, agentFaults: null }).ok, false);
});

test('reader + decide over mocked ENS', async () => {
  const s = await readFleet(getText, 'mandate-1.t.eth');
  assert.deepEqual(s.policy, P);
  const a = decide(s.policy, s.agents);
  assert.deepEqual(a.map((x) => [x.name, x.kind]), [['steady.t.eth', 'keep'], ['llm.t.eth', 'prune'], ['(open slots)', 'hire']]);
  assert.equal(a[1].reason, 'suspended');
  // editing one record flips a decision
  db['mandate-1.t.eth']['throttle.policy.maxAgentFaults'] = '0';
  const b = decide((await readFleet(getText, 'mandate-1.t.eth')).policy, s.agents);
  assert.equal(b[0].kind, 'prune');
  assert.match(b[0].reason, /agentFaults 1 > 0/);
});

test('missing policy and fleet degrade gracefully', async () => {
  const s = await readFleet(async () => null, 'mandate-1.t.eth');
  assert.deepEqual(decide(s.policy, s.agents).map((x) => x.kind), ['refuse', 'refuse', 'refuse']);
  assert.match(table(s, []), /policy records missing/);
});

test('fleet full refuses new hires', () => {
  const agents = ['a', 'b'].map((n) => ({ name: n, records: rec('active', '99000000', '0') }));
  assert.equal(decide({ maxFleet: '2' }, agents).at(-1).kind, 'refuse');
});
