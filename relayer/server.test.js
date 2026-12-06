// Unit tests, no chain: the checks that run before any RPC. Run: node --test relayer/server.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelayerServer } from './server.js';
import { GCS, parseMeta, serializeMeta } from './bloxchain.js';

const A = '0x' + '11'.repeat(20), H = '0x' + '00'.repeat(32);
const meta = () => ({ txRecord: { txId: 0n, releaseTime: 0n, status: 0, params: { requester: A, target: A, value: 0n, gasLimit: 5n, operationType: H, executionSelector: '0x12345678', executionParams: '0x' },
  message: H, resultHash: H, payment: { recipient: A, nativeTokenAmount: 0n, erc20TokenAddress: A, erc20TokenAmount: 0n } },
  params: { chainId: 11155111n, nonce: 7n, handlerContract: A, handlerSelector: '0xdeadbeef', action: 3, deadline: 2n ** 70n, maxGasPrice: 0n, signer: A }, message: H, signature: '0x00', data: '0x' });

async function up(extra = {}) {
  const relayer = { address: A, publicClient: {}, walletClient: {} }; // any RPC use would throw: these tests must not reach it
  const s = createRelayerServer({ relayer, chainId: 11155111, gate: A, accounts: [A], origins: ['http://ok.test'], ...extra });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${s.address().port}`;
  return { s, post: (body, headers = { 'content-type': 'application/json' }) => fetch(`${base}/v1/meta`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) }), base };
}

test('serializeMeta/parseMeta round trip, bigints as decimal strings', () => {
  const m = meta(), j = serializeMeta(m);
  assert.equal(j.params.deadline, (2n ** 70n).toString());
  assert.deepEqual(parseMeta(JSON.parse(JSON.stringify(j))), m);
  assert.throws(() => parseMeta({ ...j, params: { ...j.params, nonce: 'x' } }), /params.nonce/);
});

test('CORS: unknown origin refused, allowed origin echoed, OPTIONS handled', async () => {
  const { s, base } = await up();
  try {
    assert.equal((await fetch(`${base}/v1/health`, { headers: { origin: 'http://evil.test' } })).status, 403);
    const ok = await fetch(`${base}/v1/health`, { headers: { origin: 'http://ok.test' } });
    assert.equal(ok.headers.get('access-control-allow-origin'), 'http://ok.test');
    assert.deepEqual(await ok.json(), { ok: true, relayer: A, chainId: 11155111, killed: false });
    assert.equal((await fetch(`${base}/v1/meta`, { method: 'OPTIONS', headers: { origin: 'http://ok.test' } })).status, 204);
    assert.equal((await fetch(`${base}/v1/meta`, { method: 'OPTIONS', headers: { origin: 'http://evil.test' } })).status, 403);
  } finally { s.close(); }
});

test('non-JSON 400, invalid JSON 400, oversize 413, unknown handler 400', async () => {
  const { s, post } = await up();
  try {
    assert.equal((await post('hi', { 'content-type': 'text/plain' })).status, 400);
    assert.equal((await post('{nope')).status, 400);
    assert.equal((await post({ account: A, pad: 'x'.repeat(70_000) })).status, 413);
    const r = await post({ account: A, signed: serializeMeta(meta()) });
    assert.equal(r.status, 400); assert.match((await r.json()).error, /handlerSelector/);
  } finally { s.close(); }
});

test('kill switch 503, rate limit 429', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'kill-')), 'KILL');
  const k = await up({ killed: () => existsSync(file) });
  try {
    assert.equal((await k.post({})).status, 400);
    writeFileSync(file, '');
    assert.equal((await k.post({})).status, 503);
    assert.equal((await (await fetch(`${k.base}/v1/health`)).json()).killed, true);
  } finally { k.s.close(); }
  const r = await up({ rateLimit: 2 });
  try {
    const codes = []; for (let i = 0; i < 3; i++) codes.push((await r.post({})).status);
    assert.deepEqual(codes, [400, 400, 429]);
  } finally { r.s.close(); }
});

test('playground: its own outbox, gas budget and global per-minute cap, checked before any RPC', async () => {
  const relayer = { address: A, publicClient: {}, walletClient: {} }; // any RPC use would throw
  const play = { cfg: {}, sign: () => { throw new Error('must not sign'); }, gasBudget: 0n, perMinute: 2 };
  const s = createRelayerServer({ relayer, chainId: 11155111, gate: A, accounts: [A], play }); // no shared outbox: the playground keeps its own
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const press = async (action = 'clean') => {
    const r = await fetch(`http://127.0.0.1:${s.address().port}/v1/play`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) });
    return { status: r.status, body: await r.json() };
  };
  try {
    assert.equal((await press('nope')).status, 400); // an invalid action is not counted
    for (let i = 0; i < 2; i++) {
      const r = await press();
      assert.equal(r.status, 503);
      assert.match(r.body.error, /playground gas budget/);
    }
    const capped = await press();
    assert.equal(capped.status, 429);
    assert.match(capped.body.error, /2 trades in the last minute/);
  } finally { s.close(); }
});

test('an RPC failure is answered 500 without its status or URL (the URL may hold a key)', async () => {
  const rpcError = Object.assign(new Error('HTTP request failed. URL: https://rpc.example/v2/SECRETKEY'), { status: 429 });
  const relayer = { address: A, publicClient: { getCode: async () => { throw rpcError; } }, walletClient: {} };
  const s = createRelayerServer({ relayer, chainId: 11155111, gate: A, accounts: [A], codeHash: H });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  try {
    const m = meta(); m.params.handlerSelector = GCS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR;
    const r = await fetch(`http://127.0.0.1:${s.address().port}/v1/meta`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: '0x' + '22'.repeat(20), signed: serializeMeta(m) }) });
    const text = await r.text();
    assert.equal(r.status, 500);
    assert.doesNotMatch(text, /SECRETKEY|rpc\.example/);
  } finally { s.close(); }
});
