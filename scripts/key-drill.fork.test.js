// Key-compromise drill on a LOCAL anvil fork of Sepolia only (nothing is sent to the real chain).
// Before the live drill: a new agent key is generated here and passed as NEW_AGENT_PK. After it (deployments record keyDrill_rotate):
// the real keys are used and the recorded outcome is checked on the fork. .env is never touched.
// Run: node --env-file=.env --test scripts/key-drill.fork.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { parseAbi, toHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { getEnsAddress } from 'viem/actions';
import { clients, AGENT_ROLE } from '../relayer/bloxchain.js';
import { openOutbox } from '../relayer/outbox.js';
import { buildSwapIntent } from '../relayer/intent.js';
import { createRelayerServer } from '../relayer/server.js';
import { quote, minOutFrom } from '../agent/quote.js';

const env = process.env;
const skip = !env.SEPOLIA_RPC_URL || !env.PRINCIPAL_PK || !env.RELAYER_PK || !env.AGENT_STEADY_PK ? 'SEPOLIA_RPC_URL / PRINCIPAL_PK / RELAYER_PK / AGENT_STEADY_PK unset' : spawnSync('anvil', ['--version']).error ? 'anvil not installed' : false;
const freePort = () => new Promise((res) => { const s = createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const scrub = (s) => String(s).replace(/https?:\/\/[^ )\n]+/g, '<url>');
const DIR = '/tmp/claude-1000/s/316695865243/scratchpad/drill/fork';
const STEPS = ['keyDrill_rotate', 'keyDrill_oldRejected', 'keyDrill_newFilled', 'keyDrill_ens', 'keyDrill_8004'];
const abi = parseAbi(['function hasRole(bytes32, address) view returns (bool)', 'function getAgentWallet(uint256) view returns (address)']);

test('key drill: one owner batch rotates the agent key; old key refused on chain, new key fills, seats kept; ENS + 8004 follow; rerun skips', { skip, timeout: 900_000 }, async () => {
  const port = await freePort(), url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--fork-url', env.SEPOLIA_RPC_URL, '--port', String(port), '--gas-limit', '200000000', '--silent'], { stdio: 'ignore' });
  let server;
  try {
    // once the drill ran on Sepolia the fork already holds its outcome: use the real keys and check that outcome (every step skips)
    const live = JSON.parse(readFileSync(new URL('../deployments/sepolia.json', import.meta.url), 'utf8')).core.keyDrill_rotate;
    if (live) assert.ok(env.AGENT_STEADY_OLD_PK, 'AGENT_STEADY_OLD_PK (the rotated-out key) is needed once the drill ran live');
    const newPk = live ? env.AGENT_STEADY_PK : generatePrivateKey(), oldPk = live ? env.AGENT_STEADY_OLD_PK : env.AGENT_STEADY_PK;
    const newAddr = privateKeyToAccount(newPk).address, oldAddr = privateKeyToAccount(oldPk).address;
    const relayer = clients(url, env.RELAYER_PK), pub = relayer.publicClient, principal = clients(url, env.PRINCIPAL_PK).address;
    for (let i = 0; ; i++) { try { await pub.getChainId(); break; } catch { if (i > 150) throw new Error('anvil did not start'); await new Promise((r) => setTimeout(r, 200)); } }
    for (const a of [principal, relayer.address]) await pub.request({ method: 'anvil_setBalance', params: [a, toHex(10n ** 20n)] });
    rmSync(DIR, { recursive: true, force: true }); mkdirSync(DIR, { recursive: true });
    const depPath = join(DIR, 'sepolia.json'), childEnv = { ...env, SEPOLIA_RPC_URL: url, DEPLOYMENTS_PATH: depPath, TX_LOG_PATH: join(DIR, 'tx-log.md'), NEW_AGENT_PK: newPk };
    copyFileSync(new URL('../deployments/sepolia.json', import.meta.url), depPath);
    const script = new URL('./key-drill.js', import.meta.url).pathname;
    const node = () => {
      const r = spawnSync(process.execPath, [script], { env: childEnv, encoding: 'utf8' });
      const out = scrub(r.stdout + r.stderr); console.log(out.trim()); assert.equal(r.status, 0, out); assert.ok(!out.includes(newPk.slice(2)), 'new key printed'); return out;
    };
    const dep0 = JSON.parse(readFileSync(depPath, 'utf8')), steady = dep0.spike.account.address, gate = dep0.core.deploy.gate;

    // missing NEW_AGENT_PK: clear stop, nothing sent
    const n0 = await pub.getTransactionCount({ address: relayer.address });
    const noKey = spawnSync(process.execPath, [script], { env: { ...childEnv, NEW_AGENT_PK: '' }, encoding: 'utf8' });
    assert.notEqual(noKey.status, 0); assert.match(noKey.stderr, /NEW_AGENT_PK is not set/);
    assert.equal(await pub.getTransactionCount({ address: relayer.address }), n0);

    node();
    const c = JSON.parse(readFileSync(depPath, 'utf8')).core;
    for (const k of STEPS) assert.ok(c[k], k);
    const has = (w) => pub.readContract({ address: steady, abi, functionName: 'hasRole', args: [AGENT_ROLE, w] });
    assert.equal(await has(oldAddr), false); assert.equal(await has(newAddr), true);
    assert.equal(c.keyDrill_rotate.newWallet, newAddr); assert.equal(c.keyDrill_rotate.maxWallets, '1');
    assert.match(c.keyDrill_oldRejected.reason, /SignerNotAuthorized|NoPermission/);
    assert.equal((await pub.getTransactionReceipt({ hash: c.keyDrill_oldRejected.tx })).status, 'reverted');
    const { seatsBefore: b, seatsAfter: a } = c.keyDrill_newFilled;
    assert.deepEqual(b, c.keyDrill_rotate.seats, 'seats after rotation = seats before the fill');
    assert.equal(a['1'].fills, b['1'].fills + 1);
    for (const id of ['2', '3']) assert.deepEqual(a[id], b[id]);
    assert.equal(await getEnsAddress(pub, { name: `steady.${dep0.ens.name}`, universalResolverAddress: dep0.ens.ensv2.UniversalResolver }), newAddr);
    assert.equal(await pub.readContract({ address: '0x8004A818BFB912233c491871b3d84c89A494BD9e', abi, functionName: 'getAgentWallet', args: [BigInt(dep0.core.erc8004_steady.agentId)] }), newAddr);
    console.log('gas per step', Object.fromEntries(STEPS.map((k) => [k, c[k].gasUsed])), 'old key rejected with', c.keyDrill_oldRejected.reason);

    const second = node();
    assert.equal((second.match(/skip keyDrill_/g) ?? []).length, STEPS.length);
    assert.deepEqual(JSON.parse(readFileSync(depPath, 'utf8')).core, c);

    // relayer /v1/intent reads hasRole(AGENT, signer) on chain: new key -> Filled, old key -> 403 before any broadcast
    server = createRelayerServer({ relayer, chainId: 11155111, gate, accounts: [steady], db: openOutbox(), rateLimit: 100 });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const intent = async (pk) => {
      const agent = privateKeyToAccount(pk), amountIn = 2_000_000n, { timestamp } = await pub.getBlock();
      const minOut = minOutFrom(await quote(pub, { poolKey: dep0.core.deploy.pool, zeroForOne: true, amountIn }), 50);
      const built = await buildSwapIntent(pub, { gate, account: steady, agent: agent.address, swap: { mandateId: 1n, zeroForOne: true, amountIn, minOut, deadline: timestamp + 300n } });
      const signature = await agent.sign({ hash: built.digest });
      const r = await fetch(`${base}/v1/intent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: steady, meta: built.intent.meta, signature }) });
      return { status: r.status, body: await r.json() };
    };
    const ok = await intent(newPk);
    assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.equal(ok.body.status, 'done'); assert.equal(ok.body.outcome.event, 'Filled');
    const n1 = await pub.getTransactionCount({ address: relayer.address });
    const old = await intent(oldPk);
    assert.equal(old.status, 403); assert.match(old.body.error, /does not hold AGENT/);
    assert.equal(await pub.getTransactionCount({ address: relayer.address }), n1);
    console.log(`/v1/intent: new key ${ok.status} ${ok.body.outcome.event}; old key ${old.status} ${old.body.error}; relayer nonce unchanged`);
  } finally { server?.close(); anvil.kill(); }
});
