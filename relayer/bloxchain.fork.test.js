// Bloxchain account fork test. Run: node --env-file=.env --test relayer/bloxchain.fork.test.js
// Skips without SEPOLIA_RPC_URL or anvil. Never sends to the real chain (local anvil fork only).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { explainError, GuardController } from '@bloxchain/sdk';
import { clients, mintAccount, registerPing, grantAgent, agentCall, pingSelector, ownerBatch } from './bloxchain.js';
import { toFunctionSelector, parseAbi, toHex } from 'viem';
import { GuardConfigActionType, encodeAddTargetToWhitelist } from '@bloxchain/sdk';

const env = process.env;
const skip = !env.SEPOLIA_RPC_URL ? 'SEPOLIA_RPC_URL unset'
  : spawnSync('anvil', ['--version']).error ? 'anvil not installed'
  : !env.PRINCIPAL_PK ? 'wallet keys unset' : false;

const pingAbi = parseAbi(['function count() view returns (uint256)', 'function ping()', 'function pong()']);
const art = () => JSON.parse(readFileSync(new URL('../contracts/out/Ping.sol/Ping.json', import.meta.url), 'utf8'));
const freePort = () => new Promise((res) => { const s = createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });

let anvil, url, principal, relayer, agent, ping, other, account;
const gas = {};

before(async () => {
  if (skip) return;
  const port = await freePort();
  url = `http://127.0.0.1:${port}`;
  // ~77M-gas mint: block gas limit 200M; no tx-gas cap (EIP-7825 check is opt-in in anvil)
  anvil = spawn('anvil', ['--fork-url', env.SEPOLIA_RPC_URL, '--port', String(port), '--gas-limit', '200000000', '--silent'], { stdio: ['ignore', 'ignore', 'inherit'] });
  const probe = clients(url);
  for (let i = 0; ; i++) {
    try { await probe.publicClient.getChainId(); break; } catch { if (i > 150) throw new Error('anvil did not start'); await new Promise((r) => setTimeout(r, 200)); }
  }
  principal = clients(url, env.PRINCIPAL_PK);
  relayer = clients(url, env.RELAYER_PK);
  agent = clients(url, env.AGENT_STEADY_PK);
  for (const a of [principal.address, relayer.address]) await probe.publicClient.request({ method: 'anvil_setBalance', params: [a, toHex(10n ** 20n)] });
  const deploy = async () => {
    const hash = await principal.walletClient.deployContract({ abi: art().abi, bytecode: art().bytecode.object });
    return (await principal.publicClient.waitForTransactionReceipt({ hash })).contractAddress;
  };
  ping = await deploy();
  other = await deploy(); // a Ping that is never allowlisted
  const m = await mintAccount(principal, { broadcaster: relayer.address, recovery: env.RECOVERY_ADDR });
  account = m.account; gas.mint = m.gasUsed;
  gas.register = (await registerPing(principal, relayer, account, ping)).gasUsed;
  gas.grant = (await grantAgent(principal, relayer, account, agent.address)).gasUsed;
});
after(() => { anvil?.kill(); console.log('gas used', JSON.stringify(gas, (_, v) => (typeof v === 'bigint' ? v.toString() : v))); });

const count = () => principal.publicClient.readContract({ address: ping, abi: pingAbi, functionName: 'count' });
const failure = async (p) => { try { await p; } catch (e) { return explainError(e); } assert.fail('expected rejection'); };

test('(a) agent-signed ping succeeds and counter increments', { skip }, async () => {
  const before = await count();
  gas.ping = (await agentCall(agent, relayer, account, { target: ping, selector: pingSelector })).gasUsed;
  assert.equal(await count(), before + 1n);
});

test('(b) agent-signed call to unregistered pong() is rejected', { skip }, async () => {
  const before = await count();
  const e = await failure(agentCall(agent, relayer, account, { target: ping, selector: toFunctionSelector('pong()') }));
  console.log('(b) error:', e.errorName, e.message.slice(0, 200));
  assert.equal(e.errorName, 'ResourceNotFound');
  assert.equal(await count(), before);
});

test('(d) agent-signed ping on a non-allowlisted target is rejected', { skip }, async () => {
  const before = await count();
  const e = await failure(agentCall(agent, relayer, account, { target: other, selector: pingSelector }));
  console.log('(d) error:', e.errorName, e.message.slice(0, 200));
  assert.equal(e.errorName, 'TargetNotWhitelisted');
  assert.equal(await count(), before);
});

test('(b, mined) unregistered pong() forced on chain reverts in the account', { skip }, async () => {
  const before = await count();
  const e = await failure(agentCall(agent, relayer, account, { target: ping, selector: toFunctionSelector('pong()'), simulationMode: 'skip' }));
  assert.match(e.message, /rejected the call on chain/);
  const hash = e.message.match(/0x[0-9a-f]{64}/)[0];
  assert.equal((await relayer.publicClient.getTransactionReceipt({ hash })).status, 'reverted');
  assert.equal(await count(), before);
});

test('(c) owner config change works: allowlist a second target, then agent can ping it', { skip }, async () => {
  const g = new GuardController(principal.publicClient, relayer.walletClient, account, principal.chain);
  assert.deepEqual((await g.getFunctionWhitelistTargets(pingSelector, relayer.address)).map((a) => a.toLowerCase()), [ping.toLowerCase()]);
  const r = await ownerBatch(principal, relayer, account, 'guard', [
    { actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST, data: encodeAddTargetToWhitelist(principal.publicClient, account, pingSelector, other) },
  ]);
  gas.ownerConfig = r.gasUsed;
  assert.equal((await g.getFunctionWhitelistTargets(pingSelector, relayer.address)).length, 2);
  await agentCall(agent, relayer, account, { target: other, selector: pingSelector });
  assert.equal(await principal.publicClient.readContract({ address: other, abi: pingAbi, functionName: 'count' }), 1n);
});
