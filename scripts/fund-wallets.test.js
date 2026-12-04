// Runs fund-wallets.js against a local Anvil with throwaway keys (no Sepolia access).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicClient, http, parseEther, toHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { fund, TARGETS } from './fund-wallets.js';

const hasAnvil = spawnSync('anvil', ['--version']).status === 0;
const port = 18545 + Math.floor(Math.random() * 1000);
const rpc = `http://127.0.0.1:${port}`;
const pub = createPublicClient({ transport: http(rpc) });
let anvil;

const setBalance = (address, eth) => pub.request({ method: 'anvil_setBalance', params: [address, toHex(parseEther(eth))] });
function makeEnv() {
  const env = { SEPOLIA_RPC_URL: rpc };
  for (const n of ['PRINCIPAL', ...Object.keys(TARGETS)]) {
    const pk = generatePrivateKey();
    env[`${n}_PK`] = pk;
    env[`${n}_ADDR`] = privateKeyToAccount(pk).address;
  }
  return env;
}

before(async () => {
  if (!hasAnvil) return;
  anvil = spawn('anvil', ['--port', String(port), '--silent']);
  for (let i = 0; i < 50; i++) {
    try { await pub.getChainId(); return; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error('anvil did not start');
});
after(() => anvil?.kill());

test('tops up to targets, skips funded wallets, is idempotent', { skip: !hasAnvil && 'anvil not on PATH' }, async () => {
  const env = makeEnv();
  const logPath = join(mkdtempSync(join(tmpdir(), 'fund-')), 'tx-log.md');
  await setBalance(env.PRINCIPAL_ADDR, '1');
  await setBalance(env.RELAYER_ADDR, '0.03'); // already above target
  await setBalance(env.ATTACKER_ADDR, '0.002'); // partial: needs only the shortfall

  const r = await fund({ env, logPath, expectChainId: 31337, log: () => {} });
  assert.equal(r.sent.length, 2);
  assert.ok(!r.sent.some((s) => s.name === 'RELAYER'));
  assert.equal(r.sent.find((s) => s.name === 'ATTACKER').value, parseEther('0.003'));
  for (const [n, eth] of Object.entries(TARGETS)) {
    assert.ok((await pub.getBalance({ address: env[`${n}_ADDR`] })) >= parseEther(eth), n);
  }
  assert.equal(readFileSync(logPath, 'utf8').split('\n').filter((l) => l.includes('fund wallet')).length, 2);

  const again = await fund({ env, logPath, expectChainId: 31337, log: () => {} });
  assert.equal(again.sent.length, 0);
});

test('reports shortfall and sends nothing when Principal is short', { skip: !hasAnvil && 'anvil not on PATH' }, async () => {
  const env = makeEnv();
  await setBalance(env.PRINCIPAL_ADDR, '0.01');
  const r = await fund({ env, logPath: join(mkdtempSync(join(tmpdir(), 'fund-')), 'x.md'), expectChainId: 31337, log: () => {} });
  assert.equal(r.sent.length, 0);
  assert.ok(r.shortBy > parseEther('0.01'));
  assert.equal(await pub.getBalance({ address: env.RELAYER_ADDR }), 0n);
});

test('refuses to send on a chain other than the expected one', { skip: !hasAnvil && 'anvil not on PATH' }, async () => {
  const env = makeEnv();
  await setBalance(env.PRINCIPAL_ADDR, '1');
  await assert.rejects(fund({ env, log: () => {} }), /expected 11155111/);
  assert.equal(await pub.getBalance({ address: env.RELAYER_ADDR }), 0n);
});

test('rejects a key that does not match PRINCIPAL_ADDR', async () => {
  const env = makeEnv();
  env.PRINCIPAL_ADDR = env.RELAYER_ADDR;
  await assert.rejects(fund({ env, log: () => {} }), /does not match/);
});
