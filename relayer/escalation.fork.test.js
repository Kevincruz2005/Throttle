// Escalation path on a local anvil fork of Sepolia only. Run: node --env-file=.env --test relayer/escalation.fork.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeAbiParameters, parseAbi, parseEventLogs, toFunctionSelector, toHex } from 'viem';
import { GuardController, explainError, txStatusName } from '@bloxchain/sdk';
import { agentWiring } from './wiring.js';
import { enableMetaCancel, broadcastMetaApprove, broadcastMetaCancel, clients, opType, requestTimeLock, signMetaApprove, signMetaCancel } from './bloxchain.js';

const env = process.env;
const dep = JSON.parse(readFileSync(new URL('../deployments/sepolia.json', import.meta.url), 'utf8'));
const { gate, tUSD, tWETH } = dep.core.deploy;
const account = dep.spike.account.address, mid = BigInt(dep.core.mandate.id);
const abi = parseAbi([
  'struct Seat { bool active; bool suspended; uint128 W; uint128 S; uint128 used; uint64 epochStart; uint128 credited; uint32 qualityAcc; uint16 qualityN; uint8 strikes; uint64 lastBlock; uint128 maxW; uint32 fills; uint32 agentFaults; uint32 marketFaults; uint128 minDev; }',
  'function seatOf(uint256, address) view returns (Seat)', 'function worstCaseLoss(uint256, address) view returns (uint256)',
  'function mandateOf(uint256) view returns (address admin, (address,address,uint24,int24,address) pool, uint16, uint128, uint16, uint16, uint128 floor, uint128 ceiling, uint128, uint32, uint16, uint8, uint128)',
  'function swapEscalated(uint256, bool, uint128, uint128, uint64) returns (uint256)',
  'event Escalated(uint256 indexed mandateId, address indexed account, uint256 amountIn, uint256 amountOut)',
  'event Filled(uint256 indexed mandateId, address indexed account, uint256 amountIn, uint256 amountOut, uint16 impactBps, uint256 credited)',
  'function balanceOf(address) view returns (uint256)',
]);
const skip = !env.SEPOLIA_RPC_URL ? 'SEPOLIA_RPC_URL unset' : spawnSync('anvil', ['--version']).error ? 'anvil not installed' : false;
const freePort = () => new Promise((res) => { const s = createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const scrub = (s) => String(s).replace(/https?:\/\/[^ )\n]+/g, '<url>');

test('escalation: agent requests, only the Owner-signed meta-approve executes', { skip, timeout: 600_000 }, async () => {
  const port = await freePort(), url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--fork-url', env.SEPOLIA_RPC_URL, '--port', String(port), '--gas-limit', '200000000', '--silent'], { stdio: 'ignore' });
  try {
    const agent = clients(url, env.AGENT_STEADY_PK), owner = clients(url, env.PRINCIPAL_PK), relayer = clients(url, env.RELAYER_PK), pub = agent.publicClient;
    for (let i = 0; ; i++) { try { await pub.getChainId(); break; } catch { if (i > 150) throw new Error('anvil did not start'); await new Promise((r) => setTimeout(r, 200)); } }
    for (const a of [agent.address, relayer.address]) await pub.request({ method: 'anvil_setBalance', params: [a, toHex(10n ** 20n)] });
    // The live wiring registers swapEscalated without the cancel actions (so Owner cancel reverts NoPermission). Fork-only rewire to the
    // proposed wiring (agentWiring: + SIGN_META_CANCEL on OWNER, EXECUTE_META_CANCEL on BROADCASTER and in the schema), then every leg below runs on it.
    await enableMetaCancel(owner, relayer, account, agentWiring(gate, tUSD, tWETH).F.swapEscalated);
    const cli = (...args) => { // the real CLI, pointed at the fork; tx log goes to a temp file
      const r = spawnSync(process.execPath, [new URL('../scripts/escalate.js', import.meta.url).pathname, ...args], { env: { ...env, SEPOLIA_RPC_URL: url, TX_LOG_PATH: join(mkdtempSync(join(tmpdir(), 'esc-')), 'log.md') }, encoding: 'utf8' });
      const out = scrub(r.stdout + r.stderr); console.log(out.trim()); return { ...r, out };
    };
    const rd = (address, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
    const snap = async () => ({ usd: await rd(tUSD, 'balanceOf', [account]), weth: await rd(tWETH, 'balanceOf', [account]), seat: await rd(gate, 'seatOf', [mid, account]), wcl: await rd(gate, 'worstCaseLoss', [mid, account]) });
    const g = new GuardController(pub, null, account);
    const status = async (id) => txStatusName((await g.getTransaction(id, relayer.address)).status);
    const gateEvents = async (hash) => parseEventLogs({ abi, logs: (await pub.getTransactionReceipt({ hash })).logs.filter((l) => l.address.toLowerCase() === gate.toLowerCase()) });

    const b0 = await snap(), ceiling = (await rd(gate, 'mandateOf', [mid]))[7];
    const amount = b0.seat.W * 2n; // above the window
    assert.ok(amount > b0.seat.W && amount <= ceiling && amount <= b0.usd, `bad test amount W=${b0.seat.W} ceiling=${ceiling} bal=${b0.usd}`);

    // (i) request: nothing executes
    const req = cli('steady', 'true', String(amount));
    assert.equal(req.status, 0, req.out);
    const txId = BigInt(req.out.match(/txId (\d+)/)[1]);
    const b1 = await snap();
    assert.deepEqual(b1, b0);
    assert.equal(await status(txId), 'PENDING');
    console.log(`(i) amount ${amount} > W ${b0.seat.W} (ceiling ${ceiling}); PENDING, balances and seat unchanged`);

    // (ii) the agent cannot approve its own escalation
    let name;
    try { await broadcastMetaApprove(relayer, account, await signMetaApprove(agent, account, txId)); } catch (e) { name = explainError(e)?.errorName ?? e.message; }
    assert.ok(name, 'agent-signed approve was accepted');
    assert.deepEqual(await snap(), b0);
    assert.equal(await status(txId), 'PENDING');
    console.log(`(ii) agent-signed meta-approve rejected: ${name}`);

    // (iii) Owner-signed via relayer executes now (no lock wait)
    const ok = cli('steady', '--approve', String(txId));
    assert.equal(ok.status, 0, ok.out);
    const hash = ok.out.match(/RELAYER[^\n]*: (0x[0-9a-f]{64})/)?.[1] ?? ok.out.match(/COMPLETED: (0x[0-9a-f]{64})/)[1];
    const ev = await gateEvents(hash), esc = ev.find((e) => e.eventName === 'Escalated'), b2 = await snap();
    assert.ok(esc && esc.args.amountIn === amount && esc.args.amountOut > 0n, 'Escalated');
    assert.equal(b0.usd - b2.usd, amount);
    assert.equal(b2.weth - b0.weth, esc.args.amountOut);
    assert.deepEqual({ ...b2.seat, fills: 0, lastBlock: 0n }, { ...b0.seat, fills: 0, lastBlock: 0n }, 'only fills and lastBlock may change');
    assert.equal(b2.seat.fills, b0.seat.fills + 1);
    assert.equal(b2.wcl, b0.wcl);
    assert.equal(await status(txId), 'COMPLETED');
    console.log(`(iii) Escalated in ${amount} out ${esc.args.amountOut}; fills ${b0.seat.fills}->${b2.seat.fills}, lastBlock ${b0.seat.lastBlock}->${b2.seat.lastBlock}, W ${b2.seat.W} used ${b2.seat.used} unchanged, worstCaseLoss ${b2.wcl}`);

    // (iv) second approve of the same txId
    name = undefined;
    try { await broadcastMetaApprove(relayer, account, await signMetaApprove(owner, account, txId)); } catch (e) { name = explainError(e)?.errorName ?? e.message; }
    assert.ok(name, 'second approve was accepted');
    assert.deepEqual(await snap(), b2);
    console.log(`(iv) second approve rejected: ${name}`);
    const again = cli('steady', '--approve', String(txId)); // the CLI refuses before the Owner signs anything
    assert.notEqual(again.status, 0); assert.match(again.out, /is not a pending swapEscalated/);

    // (v) over the ceiling: request is accepted by the account, the gate reverts at execution
    const over = ceiling + 1_000_000n, deadline = (await pub.getBlock()).timestamp + 3600n;
    const params = `0x${encodeAbiParameters([{ type: 'uint256' }, { type: 'bool' }, { type: 'uint128' }, { type: 'uint128' }, { type: 'uint64' }], [mid, true, over, 1n, deadline]).slice(2)}`;
    const r2 = await requestTimeLock(agent, account, { target: gate, selector: toFunctionSelector('swapEscalated(uint256,bool,uint128,uint128,uint64)'), params, operationType: opType('SWAPESCALATED'), gasLimit: 3_000_000n });
    const fail = await broadcastMetaApprove(relayer, account, await signMetaApprove(owner, account, r2.txId));
    const st = await status(r2.txId), b3 = await snap();
    assert.equal(fail.receipt.status, 'success'); // outer tx mines; the inner failure is recorded
    assert.equal(st, 'FAILED');
    const [res] = parseEventLogs({ abi: parseAbi(['event TxExecutionResult(uint256 indexed txId, bytes result)']), logs: fail.receipt.logs });
    assert.equal(res.args.result, toFunctionSelector('OverCeiling()')); // the gate's revert, recorded by Bloxchain
    assert.ok(!(await gateEvents(fail.hash)).some((e) => e.eventName === 'Escalated'));
    assert.deepEqual(b3, b2);
    console.log(`(v) over-ceiling ${over}: outer tx ${fail.receipt.status}, Bloxchain status ${st}, no tokens moved; gas request ${r2.gasUsed} approve ${fail.gasUsed}`);
    // (vi) cancel: agent requests, the agent cannot cancel, Owner cancels via the CLI, nothing moves, a later approve fails
    const r3 = await requestTimeLock(agent, account, { target: gate, selector: toFunctionSelector('swapEscalated(uint256,bool,uint128,uint128,uint64)'), params, operationType: opType('SWAPESCALATED'), gasLimit: 3_000_000n });
    const b4 = await snap();
    name = undefined;
    try { await broadcastMetaCancel(relayer, account, await signMetaCancel(agent, account, r3.txId)); } catch (e) { name = explainError(e)?.errorName ?? e.message; }
    assert.ok(name, 'agent-signed cancel was accepted');
    assert.equal(await status(r3.txId), 'PENDING');
    console.log(`(vi) agent-signed meta-cancel rejected: ${name}`);
    const can = cli('steady', '--cancel', String(r3.txId));
    assert.equal(can.status, 0, can.out);
    assert.match(can.out, /status CANCELLED/);
    assert.equal(await status(r3.txId), 'CANCELLED');
    assert.deepEqual(await snap(), b4);
    name = undefined;
    try { await broadcastMetaApprove(relayer, account, await signMetaApprove(owner, account, r3.txId)); } catch (e) { name = explainError(e)?.errorName ?? e.message; }
    assert.ok(name, 'approve after cancel was accepted');
    assert.equal(await status(r3.txId), 'CANCELLED'); assert.deepEqual(await snap(), b4);
    assert.match(cli('steady', '--cancel', String(r3.txId)).out, /is not a pending swapEscalated/);
    console.log(`(vi) Owner cancel: CANCELLED, balances/seat unchanged, later approve rejected: ${name}; gas request ${r3.gasUsed} cancel ${can.out.match(/gas (\d+)/)[1]}`);
  } finally { anvil.kill(); }
});
