// MCP end to end on a local anvil fork of Sepolia ONLY (nothing touches the real chain). The test plays the EXTERNAL agent:
// it holds AGENT_SLICER_PK itself and signs the typed data the server returns. Run:
//   node --env-file=.env --test mcp/server.fork.test.js     (TMPDIR picks where the scratch deployments copy / outbox live)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAbi, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { clients } from '../relayer/bloxchain.js';
import { openOutbox, rows } from '../relayer/outbox.js';
import { createRelayerServer } from '../relayer/server.js';
import { gateAbi } from '../agent/abi.js';

const env = process.env;
const depPath = new URL('../deployments/sepolia.json', import.meta.url).pathname;
const dep = JSON.parse(readFileSync(depPath, 'utf8'));
const { gate, tUSD } = dep.core.deploy, slicer = dep.core.slicerAccount.address, mid = BigInt(dep.core.mandate.id);
const skip = !env.SEPOLIA_RPC_URL ? 'SEPOLIA_RPC_URL unset' : spawnSync('anvil', ['--version']).error ? 'anvil not installed' : false;
const freePort = () => new Promise((res) => { const s = createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const redact = (s) => String(s).replace(/https?:\/\/[^ )]+/g, '<url>');
// typed data arrives JSON-safe (uint256 as decimal strings); viem wants bigint
const toBig = (v) => (typeof v === 'string' && /^\d+$/.test(v) ? BigInt(v) : Array.isArray(v) ? v.map(toBig) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toBig(x)])) : v);
const signTyped = (pk, td) => privateKeyToAccount(pk).signTypedData({ domain: td.domain, types: Object.fromEntries(Object.entries(td.types).filter(([k]) => k !== 'EIP712Domain')), primaryType: td.primaryType, message: toBig(td.message) });

test('external agent through MCP: read, status, quote, build, sign locally, submit -> Filled; replay, wrong key and oversize are stopped', { skip, timeout: 600_000 }, async () => {
  const port = await freePort(), url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--fork-url', env.SEPOLIA_RPC_URL, '--port', String(port), '--gas-limit', '200000000', '--silent'], { stdio: 'ignore' });
  let relayerServer, mcp;
  try {
    const relayer = clients(url, env.RELAYER_PK), pub = relayer.publicClient;
    for (let i = 0; ; i++) { try { await pub.getChainId(); break; } catch { if (i > 150) throw new Error('anvil did not start'); await new Promise((r) => setTimeout(r, 200)); } }
    await pub.request({ method: 'anvil_setBalance', params: [relayer.address, toHex(10n ** 20n)] });

    const scratch = mkdtempSync(join(tmpdir(), 'mcp-')), depCopy = join(scratch, 'sepolia.json'), dbPath = join(scratch, 'outbox.sqlite');
    copyFileSync(depPath, depCopy);
    const db = openOutbox(dbPath);
    relayerServer = createRelayerServer({ relayer, db, chainId: 11155111, gate, accounts: [dep.core.admin.address, dep.spike.account.address, slicer, dep.core.llmAccount.address], rateLimit: 100 });
    await new Promise((r) => relayerServer.listen(0, '127.0.0.1', r));
    const relayerUrl = `http://127.0.0.1:${relayerServer.address().port}`;

    mcp = new Client({ name: 'test-agent', version: '0' });
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [new URL('./server.js', import.meta.url).pathname], stderr: 'pipe',
      env: { PATH: env.PATH, SEPOLIA_RPC_URL: url, DEPLOYMENTS_PATH: depCopy, RELAYER_URL: relayerUrl } }));
    const call = async (name, args) => { const r = await mcp.callTool({ name, arguments: args }); const t = r.content[0].text; return { isError: Boolean(r.isError), text: t, json: r.isError ? null : JSON.parse(t) }; };
    const out = (label, o) => console.log(`${label}: ${redact(typeof o === 'string' ? o : JSON.stringify(o)).slice(0, 700)}`);
    assert.deepEqual((await mcp.listTools()).tools.map((t) => t.name).sort(), ['build_intent', 'quote', 'read_mandate', 'status', 'submit_signed_intent']);

    // 1. read_mandate: ENS vs chain
    const rm = await call('read_mandate', { ens: 'mandate-1.throttle-kevin.eth' });
    assert.ok(!rm.isError, rm.text);
    out('read_mandate', { kind: rm.json.kind, checks: rm.json.checks, ensRecords: rm.json.fromEns.records, chain: { capacity: rm.json.fromChain.capacity, capacityUsed: rm.json.fromChain.capacityUsed, maxImpactBps: rm.json.fromChain.maxImpactBps } });
    assert.equal(rm.json.checks.policyHashMatches, true);
    assert.equal(rm.json.checks.ensRecordsMatchChain, true);
    assert.equal(rm.json.fromChain.capacity, String((BigInt(rm.json.fromChain.budget) * 10000n) / BigInt(rm.json.fromChain.maxImpactBps)));

    // 2. status
    const st = await call('status', { ens: 'slicer.throttle-kevin.eth' });
    assert.ok(!st.isError, st.text);
    out('status', st.json.fromChain);
    assert.equal(st.json.account.toLowerCase(), slicer.toLowerCase());
    assert.equal(st.json.fromChain.available, String(BigInt(st.json.fromChain.W) - BigInt(st.json.fromChain.used)));
    const used0 = BigInt(st.json.fromChain.used);

    // 3. quote
    const AMT = 5_000_000n;
    const q = await call('quote', { mandate: 'mandate-1.throttle-kevin.eth', zeroForOne: true, amountIn: String(AMT), agent: 'slicer.throttle-kevin.eth' });
    assert.ok(!q.isError, q.text);
    out('quote', q.json);
    assert.equal(q.json.gate.accepts, true);
    assert.ok(BigInt(q.json.expectedOut) > BigInt(q.json.minOut) && BigInt(q.json.minOut) > 0n);

    // 4. build_intent (unsigned), 5. the external agent signs LOCALLY, 6. submit
    const built = await call('build_intent', { ens: 'slicer.throttle-kevin.eth', zeroForOne: true, amountIn: String(AMT) });
    assert.ok(!built.isError, built.text);
    out('build_intent', { signer: built.json.signer, digest: built.json.digest, domain: built.json.typedData.domain, primaryType: built.json.typedData.primaryType, gate: built.json.gate });
    assert.equal(built.json.signer.toLowerCase(), env.AGENT_SLICER_ADDR.toLowerCase());
    const signature = await signTyped(env.AGENT_SLICER_PK, built.json.typedData);

    const poolBal = async (a) => pub.readContract({ address: tUSD, abi: parseAbi(['function balanceOf(address) view returns (uint256)']), functionName: 'balanceOf', args: [a] });
    const b0 = await poolBal(slicer), relayerNonce0 = await pub.getTransactionCount({ address: relayer.address });
    const sub = await call('submit_signed_intent', { intent: built.json.intent, signature });
    assert.ok(!sub.isError, sub.text);
    out('submit_signed_intent', sub.json);
    assert.equal(sub.json.status, 'done');
    assert.equal(sub.json.duplicate, false);
    assert.equal(sub.json.outcome.event, 'Filled');
    const receipt = await pub.getTransactionReceipt({ hash: sub.json.hash });
    console.log(`gas used ${receipt.gasUsed}, tx ${sub.json.hash}`);
    assert.equal(await poolBal(slicer), b0 - AMT);
    const seat = await pub.readContract({ address: gate, abi: gateAbi, functionName: 'seatOf', args: [mid, slicer] });
    assert.ok(seat.used > used0, `used ${used0} -> ${seat.used}`);
    console.log(`seat used ${used0} -> ${seat.used}, tUSD ${b0} -> ${await poolBal(slicer)}`);
    assert.equal(await pub.getTransactionCount({ address: relayer.address }), relayerNonce0 + 1);

    // 7. replay of the same signed intent: not executed twice
    const again = await call('submit_signed_intent', { intent: built.json.intent, signature });
    out('replay', again.isError ? again.text : again.json);
    assert.ok(!again.isError, again.text);
    assert.equal(again.json.duplicate, true);
    assert.equal(again.json.hash, sub.json.hash);
    assert.equal(await poolBal(slicer), b0 - AMT);
    assert.equal(await pub.getTransactionCount({ address: relayer.address }), relayerNonce0 + 1);
    assert.equal(rows(db).filter((r) => r.account.toLowerCase() === slicer.toLowerCase()).length, 1);

    // 8. intent signed by the wrong key (the steady agent's): rejected before any broadcast
    const b2 = await call('build_intent', { ens: 'slicer.throttle-kevin.eth', zeroForOne: true, amountIn: '6000000' });
    const wrong = await call('submit_signed_intent', { intent: b2.json.intent, signature: await signTyped(env.AGENT_STEADY_PK, b2.json.typedData) });
    out('wrong signer', wrong.text);
    assert.equal(wrong.isError, true);
    assert.match(wrong.text, /rejected before broadcast: signature recovers to/);
    assert.equal(rows(db).length, 1);
    assert.equal(await pub.getTransactionCount({ address: relayer.address }), relayerNonce0 + 1);

    // 9. oversize: precheck refuses at the MCP; forced straight at the relayer it reaches the gate and is Refused AGENT_FAULT
    const big = await call('build_intent', { ens: 'slicer.throttle-kevin.eth', zeroForOne: true, amountIn: '1000000000000' });
    out('oversize build', big.json?.gate ?? big.text);
    assert.equal(big.json.gate.accepts, false);
    const bigSig = await signTyped(env.AGENT_SLICER_PK, big.json.typedData);
    const refused = await call('submit_signed_intent', { intent: big.json.intent, signature: bigSig });
    out('oversize submit', refused.json ?? refused.text);
    assert.equal(refused.json.submitted, false);
    assert.equal(refused.json.refusedBy, 'precheck');
    assert.equal(rows(db).length, 1);
    const forced = await (await fetch(`${relayerUrl}/v1/intent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: slicer, meta: big.json.intent.meta, signature: bigSig }) })).json();
    out('oversize forced to relayer', forced);
    assert.equal(forced.outcome.event, 'Refused');
    assert.equal(Number(forced.outcome.fault), 1); // AGENT_FAULT
  } finally {
    await mcp?.close().catch(() => {});
    relayerServer?.close();
    anvil.kill();
  }
});
