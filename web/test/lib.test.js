import test from 'node:test';
import assert from 'node:assert/strict';
import { erc7930, ensip25Key, policyHash, parseContext, parseRegistration, capacityK } from '../src/lib.js';

test('erc7930 matches the registry encoding used on chain', () => {
  assert.equal(erc7930(11155111, '0x8004A818BFB912233c491871b3d84c89A494BD9e'), '0x0001000003aa36a7148004a818bfb912233c491871b3d84c89a494bd9e');
  assert.equal(erc7930(1, '0x' + '11'.repeat(20)), '0x000100000101' + '14' + '11'.repeat(20));
});
test('ensip25 key', () => assert.equal(ensip25Key('0xab', '5'), 'agent-registration[0xab][5]'));
test('policyHash ignores capacityUsed and is deterministic', () => {
  const m = { admin: '0x' + '01'.repeat(20), pool: { currency0: '0x' + '02'.repeat(20), currency1: '0x' + '03'.repeat(20), fee: 3000, tickSpacing: 60, hooks: '0x' + '04'.repeat(20) },
    targetBps0: 5000, budget: 10n ** 9n, maxImpactBps: 50, devBps: 10, floor: 1n, ceiling: 9n, step: 2n, epoch: 60, decayBps: 100, strikesMax: 3, capacityUsed: 777n };
  assert.equal(policyHash(m), policyHash({ ...m, capacityUsed: 0n }));
  assert.notEqual(policyHash(m), policyHash({ ...m, floor: 2n }));
  assert.match(policyHash(m), /^0x[0-9a-f]{64}$/);
});
test('parseContext', () => {
  assert.equal(parseContext(''), null);
  assert.equal(parseContext('{"kind":"other"}'), null);
  assert.equal(parseContext('{"kind":"throttle-agent","mandateId":1}').mandateId, 1);
});
test('parseRegistration + capacity', () => {
  const r = parseRegistration({ services: [{ name: 'ENS', endpoint: 'a.eth' }], registrations: [{ agentId: 7, agentRegistry: 'eip155:11155111:0xAbC' }] });
  assert.deepEqual(r, { ens: 'a.eth', regs: [{ agentId: '7', registry: '0xabc' }] });
  assert.equal(capacityK({ budget: 1000000n, maxImpactBps: 50 }), 200000000n);
});
