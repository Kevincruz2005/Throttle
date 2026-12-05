// Unit tests, no chain: tool input validation, intent serialization round trip, signature recovery. Run: node --test mcp/server.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { buildMetaTxTypedData, META_TX_TYPES, TxAction } from '@bloxchain/sdk';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { hashTypedData } from 'viem';
import { GCS, parseMeta, serializeMeta } from '../relayer/bloxchain.js';
import { swapCall } from '../relayer/outbox.js';
import { verifySignedSwap } from '../relayer/intent.js';
import { missingContextText, schemas } from './server.js';

const gate = '0x' + '5c'.repeat(20), account = '0x' + 'ac'.repeat(20), H = '0x' + '00'.repeat(32);
const pub = { getChainId: async () => 11155111, readContract: async () => '1.1.0' }; // protocolVersion() only
const swap = { mandateId: '1', zeroForOne: true, amountIn: '5000000', minOut: '1', deadline: '2000000000' };

const metaFor = (signer) => {
  const c = swapCall(gate, swap);
  return { txRecord: { txId: 0n, releaseTime: 0n, status: 0, params: { requester: signer, target: gate, value: 0n, gasLimit: c.gasLimit, operationType: c.operationType, executionSelector: c.selector, executionParams: c.params },
    message: H, resultHash: H, payment: { recipient: '0x' + '00'.repeat(20), nativeTokenAmount: 0n, erc20TokenAddress: '0x' + '00'.repeat(20), erc20TokenAmount: 0n } },
  params: { chainId: 11155111n, nonce: 3n, handlerContract: account, handlerSelector: GCS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, action: TxAction.SIGN_META_REQUEST_AND_APPROVE, deadline: BigInt(swap.deadline), maxGasPrice: 0n, signer }, message: H, signature: '0x', data: '0x' };
};
const sign = (pk, meta) => { const t = buildMetaTxTypedData(meta, account, 11155111n, '1.1.0'); return privateKeyToAccount(pk).signTypedData({ domain: t.domain, types: META_TX_TYPES, primaryType: 'MetaTransaction', message: t.message }); };

test('tool inputs: bad names, amounts, flags are rejected; good ones pass', () => {
  const s = (tool) => z.object(schemas[tool]);
  const good = { ens: 'slicer.throttle-kevin.eth', zeroForOne: true, amountIn: '5000000' };
  assert.ok(s('build_intent').safeParse(good).success);
  for (const bad of [{ ...good, amountIn: '0' }, { ...good, amountIn: '-5' }, { ...good, amountIn: '1.5' }, { ...good, amountIn: String(2n ** 128n) },
    { ...good, ens: 'nodots' }, { ...good, ens: 'a b.eth' }, { ...good, zeroForOne: 'yes' }, { ...good, minOut: 'x' }, { ...good, deadline: String(2n ** 64n) }])
    assert.equal(s('build_intent').safeParse(bad).success, false, JSON.stringify(bad));
  assert.ok(s('quote').safeParse({ mandate: '1', zeroForOne: false, amountIn: '1' }).success);
  assert.equal(s('submit_signed_intent').safeParse({ intent: {}, signature: '0x12' }).success, false);
  assert.equal(s('submit_signed_intent').safeParse({ intent: {}, signature: 'nothex' }).success, false);
});

test('intent meta survives JSON (bigints as strings) and parses back identically', () => {
  const m = metaFor('0x' + '11'.repeat(20)), wire = JSON.parse(JSON.stringify(serializeMeta(m)));
  assert.equal(wire.params.nonce, '3');
  assert.deepEqual(parseMeta(wire), m);
});

test('signature recovery: the signer passes, a wrong key is rejected, tampering is rejected', async () => {
  const pk = generatePrivateKey(), who = privateKeyToAccount(pk).address, meta = metaFor(who);
  const ok = await verifySignedSwap(pub, { gate, account, meta, signature: await sign(pk, meta) });
  assert.equal(ok.signer, who);
  assert.deepEqual(ok.swap, swap);
  assert.equal(hashTypedData({ ...buildMetaTxTypedData(meta, account, 11155111n, '1.1.0'), types: META_TX_TYPES }).length, 66);
  await assert.rejects(verifySignedSwap(pub, { gate, account, meta, signature: await sign(generatePrivateKey(), meta) }), /recovers to/);
  const tampered = structuredClone(meta); tampered.params.nonce = 4n;
  await assert.rejects(verifySignedSwap(pub, { gate, account, meta: tampered, signature: await sign(pk, meta) }), /recovers to/);
  await assert.rejects(verifySignedSwap(pub, { gate: '0x' + '99'.repeat(20), account, meta, signature: await sign(pk, meta) }), /not the gate/);
  await assert.rejects(verifySignedSwap(pub, { gate, account, meta, signature: '0x1234' }), /signature/i);
});

test('missing agent-context: names the fleet for a name under our parent, plain otherwise', () => {
  const base = 'llm.throttle-kevin.eth has no Throttle agent-context record';
  const t = missingContextText('llm.throttle-kevin.eth', 'throttle-kevin.eth', 'steady,slicer');
  assert.ok(t.startsWith(`${base}: it is not, or is no longer, a Throttle agent`));
  assert.match(t, /lists steady, slicer/);
  assert.equal(missingContextText('vitalik.eth', 'throttle-kevin.eth', 'steady,slicer'), 'vitalik.eth has no Throttle agent-context record');
  assert.equal(missingContextText('llm.throttle-kevin.eth', 'throttle-kevin.eth', null), base); // no policy record: no claim
  assert.equal(missingContextText('steady.throttle-kevin.eth', 'throttle-kevin.eth', 'steady'), 'steady.throttle-kevin.eth has no Throttle agent-context record');
});
