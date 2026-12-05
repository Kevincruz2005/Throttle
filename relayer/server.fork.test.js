// Relayer HTTP endpoint on a local anvil fork of Sepolia only. Run: node --env-file=.env --test relayer/server.fork.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { keccak256, parseAbi, parseEventLogs, toHex } from 'viem';
import { txStatusName } from '@bloxchain/sdk';
import { createRelayerServer } from './server.js';
import { agentWiring } from './wiring.js';
import { clients, enableMetaCancel, opType, signMetaCancel, requestTimeLock, serializeMeta, signAgentCall, signMetaApprove } from './bloxchain.js';

const env = process.env;
const dep = JSON.parse(readFileSync(new URL('../deployments/sepolia.json', import.meta.url), 'utf8'));
const { gate } = dep.core.deploy, admin = dep.core.admin.address, llm = dep.core.llmAccount.address, mid = BigInt(dep.core.mandate.id);
const abi = parseAbi([
  'struct Seat { bool active; bool suspended; uint128 W; uint128 S; uint128 used; uint64 epochStart; uint128 credited; uint32 qualityAcc; uint16 qualityN; uint8 strikes; uint64 lastBlock; uint128 maxW; uint32 fills; uint32 agentFaults; uint32 marketFaults; uint128 minDev; }',
  'function seatOf(uint256, address) view returns (Seat)', 'function swapEscalated(uint256, bool, uint128, uint128, uint64) returns (uint256)',
  'event Escalated(uint256 indexed mandateId, address indexed account, uint256 amountIn, uint256 amountOut)', 'function reinstate(uint256, address)', 'function setCeiling(uint256, uint128)', 'function pause(uint256, address)',
  'function swap(uint256 id, bool zeroForOne, uint128 amountIn, uint128 minOut, uint64 deadline) returns (bool, uint256)',
]);
const skip = !env.SEPOLIA_RPC_URL ? 'SEPOLIA_RPC_URL unset' : spawnSync('anvil', ['--version']).error ? 'anvil not installed' : false;
const freePort = () => new Promise((res) => { const s = createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });

test('owner console relayer: Owner-signed reinstate/pause broadcast; agent-signed, swap and foreign account refused', { skip, timeout: 600_000 }, async () => {
  const port = await freePort(), url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--fork-url', env.SEPOLIA_RPC_URL, '--port', String(port), '--gas-limit', '200000000', '--silent'], { stdio: 'ignore' });
  let server;
  try {
    const owner = clients(url, env.PRINCIPAL_PK), agent = clients(url, env.AGENT_LLM_PK), relayer = clients(url, env.RELAYER_PK), pub = owner.publicClient;
    for (let i = 0; ; i++) { try { await pub.getChainId(); break; } catch { if (i > 150) throw new Error('anvil did not start'); await new Promise((r) => setTimeout(r, 200)); } }
    for (const a of [relayer.address, owner.address]) await pub.request({ method: 'anvil_setBalance', params: [a, toHex(10n ** 20n)] });
    const codeHash = keccak256(await pub.getCode({ address: admin }));
    server = createRelayerServer({ relayer, codeHash, chainId: 11155111, gate, accounts: [admin, dep.spike.account.address, dep.core.slicerAccount.address, llm], origins: ['http://localhost:5173'], rateLimit: 100 });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = async (account, signed) => { const r = await fetch(`${base}/v1/meta`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account, signed: serializeMeta(signed) }) }); return { status: r.status, body: await r.json() }; };
    const suspended = async () => (await pub.readContract({ address: gate, abi, functionName: 'seatOf', args: [mid, llm] })).suspended;
    const nonce = () => pub.getTransactionCount({ address: relayer.address });
    const call = (name, args = [mid, llm]) => ({ target: gate, selector: toSel(name), params: `0x${encode(name, args)}`, operationType: opType(name.toUpperCase()), gasLimit: 1_500_000n });
    const { encodeFunctionData, toFunctionSelector, getAbiItem, toFunctionSignature } = await import('viem');
    const toSel = (n) => toFunctionSelector(toFunctionSignature(getAbiItem({ abi, name: n })));
    const encode = (n, a) => encodeFunctionData({ abi, functionName: n, args: a }).slice(10);

    const health = await (await fetch(`${base}/v1/health`)).json();
    assert.deepEqual(health, { ok: true, relayer: relayer.address, chainId: 11155111, killed: false });
    assert.equal(await suspended(), true, 'llm seat should start suspended (as on Sepolia)');

    // agent-signed reinstate: simulation reverts, no tx sent
    const n0 = await nonce();
    const bad = await post(admin, await signAgentCall(agent, admin, call('reinstate')));
    assert.equal(bad.status, 422); assert.equal(await nonce(), n0); assert.equal(await suspended(), true);
    console.log(`agent-signed reinstate: ${bad.status} ${JSON.stringify(bad.body)}, relayer nonce ${n0} unchanged`);

    // agent-signed swap: refused before simulation
    const sw = await post(llm, await signAgentCall(agent, llm, { target: gate, selector: toSel('swap'), params: `0x${encode('swap', [mid, true, 1n, 1n, 1n])}`, operationType: opType('SWAP'), gasLimit: 3_000_000n }));
    assert.equal(sw.status, 403); assert.equal(await nonce(), n0);
    console.log(`gate.swap: ${sw.status} ${sw.body.error}`);

    // foreign account (no code, not a deployment account): 403
    const foreign = await post('0x000000000000000000000000000000000000dEaD', await signAgentCall(owner, admin, call('reinstate')));
    assert.equal(foreign.status, 403); assert.equal(await nonce(), n0);
    console.log(`foreign account: ${foreign.status} ${foreign.body.error}`);

    // Owner-signed reinstate through the admin account
    const ok = await post(admin, await signAgentCall(owner, admin, call('reinstate')));
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.receiptStatus, 'success'); assert.equal(ok.body.txStatus, 'COMPLETED');
    assert.equal(await suspended(), false); assert.equal(await nonce(), n0 + 1);
    console.log(`owner-signed reinstate: ${JSON.stringify(ok.body)}`);

    // then pause
    const p = await post(admin, await signAgentCall(owner, admin, call('pause')));
    assert.equal(p.status, 200, JSON.stringify(p.body)); assert.equal(p.body.txStatus, 'COMPLETED'); assert.equal(await suspended(), true);
    console.log(`owner-signed pause: gas ${p.body.gasUsed}`);

    // fake account: always answers hasRole with true, but its code is not a Bloxchain account -> refused, no gas spent
    const fake = '0x00000000000000000000000000000000000fa4e1';
    await pub.request({ method: 'anvil_setCode', params: [fake, '0x600160005260206000f3'] });
    const n1 = await nonce();
    const fk = await post(fake, await signAgentCall(owner, admin, { ...call('reinstate'), }));
    assert.equal(fk.status, 403); assert.equal(await nonce(), n1);
    console.log(`fake hasRole contract: ${fk.status} ${fk.body.error}, relayer nonce unchanged`);

    // approve-time-lock-with-meta, steady account: agent requests an escalated swap, Owner meta-approves, relayer broadcasts
    const steady = dep.spike.account.address, st = clients(url, env.AGENT_STEADY_PK);
    await pub.request({ method: 'anvil_setBalance', params: [st.address, toHex(10n ** 20n)] });
    const seat = await pub.readContract({ address: gate, abi, functionName: 'seatOf', args: [mid, steady] });
    const esc = async () => {
      const deadline = (await pub.getBlock()).timestamp + 3600n;
      const params = `0x${encode('swapEscalated', [mid, true, seat.W * 2n, 1n, deadline])}`;
      return requestTimeLock(st, steady, { target: gate, selector: toSel('swapEscalated'), params, operationType: opType('SWAPESCALATED'), gasLimit: 3_000_000n });
    };
    // cancel is wired live on Sepolia (deployments core.cancelWiring_steady): test the real wiring; re-wire only a fork of the state before it
    if (!dep.core.cancelWiring_steady) await enableMetaCancel(owner, relayer, steady, agentWiring(gate, dep.core.deploy.tUSD, dep.core.deploy.tWETH).F.swapEscalated);
    const r1 = await esc(), r2 = await esc(), r3 = await esc();
    const n2 = await nonce();
    const apr = await post(steady, await signMetaApprove(owner, steady, r1.txId));
    assert.equal(apr.status, 200, JSON.stringify(apr.body)); assert.equal(apr.body.txStatus, 'COMPLETED'); assert.equal(apr.body.receiptStatus, 'success');
    const rc = await pub.getTransactionReceipt({ hash: apr.body.hash });
    const [ev] = parseEventLogs({ abi, eventName: 'Escalated', logs: rc.logs.filter((l) => l.address.toLowerCase() === gate.toLowerCase()) });
    assert.ok(ev && ev.args.amountIn === seat.W * 2n && ev.args.amountOut > 0n, 'Escalated');
    assert.equal(await nonce(), n2 + 1);
    console.log(`owner meta-approve: ${JSON.stringify(apr.body)} Escalated in ${ev.args.amountIn} out ${ev.args.amountOut}; request gas ${r1.gasUsed}`);

    const n3 = await nonce();
    const ag = await post(steady, await signMetaApprove(st, steady, r2.txId));
    assert.equal(ag.status, 422); assert.equal(await nonce(), n3);
    console.log(`agent-signed approve: ${ag.status} ${JSON.stringify(ag.body)}, no tx sent`);

    // cancel via /v1/meta: agent-signed refused, Owner-signed CANCELLED, then a late approve is refused; a non-swapEscalated record is refused
    const n4 = await nonce(), agc = await post(steady, await signMetaCancel(st, steady, r3.txId));
    assert.equal(agc.status, 422); assert.equal(await nonce(), n4);
    const cn = await post(steady, await signMetaCancel(owner, steady, r3.txId));
    assert.equal(cn.status, 200, JSON.stringify(cn.body)); assert.equal(cn.body.txStatus, 'CANCELLED'); assert.equal(await nonce(), n4 + 1);
    const late = await post(steady, await signMetaApprove(owner, steady, r3.txId));
    assert.equal(late.status, 422); assert.equal(await nonce(), n4 + 1);
    const ce = await requestTimeLock(owner, admin, { target: gate, selector: toSel('setCeiling'), params: `0x${encode('setCeiling', [mid, 1n])}`, operationType: opType('SETCEILING') });
    const oth = await post(admin, await signMetaCancel(owner, admin, ce.txId));
    assert.equal(oth.status, 403); assert.equal(await nonce(), n4 + 1);
    console.log(`meta-cancel: agent ${agc.status}, owner ${JSON.stringify(cn.body)}, late approve ${late.status}, cancel of a setCeiling request ${oth.status} ${oth.body.error}`);
  } finally { server?.close(); anvil.kill(); }
});
