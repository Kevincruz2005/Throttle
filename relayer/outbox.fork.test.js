// Outbox: no duplicate execution when the relayer is killed mid-flight. Local anvil fork of Sepolia only.
// Run: node --env-file=.env --test relayer/outbox.fork.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keccak256, parseAbi, toBytes, toHex } from 'viem';
import { clients, signAgentCall } from './bloxchain.js';
import { drain, enqueue, idemKey, intentHash, openOutbox, rows, swapCall } from './outbox.js';

const env = process.env;
const dep = JSON.parse(readFileSync(new URL('../deployments/sepolia.json', import.meta.url), 'utf8'));
const { gate } = dep.core.deploy;
const account = dep.spike.account.address;
const POLICY = keccak256(toBytes('outbox-test'));

// Child mode: the "relayer process" the test kills. Signs as the agent through a callback, broadcasts as the relayer.
if (env.OUTBOX_CHILD) {
  const agent = clients(env.FORK_URL, env.AGENT_STEADY_PK);
  await drain(openOutbox(env.OUTBOX_DB), {
    relayer: clients(env.FORK_URL, env.RELAYER_PK),
    sign: (i) => signAgentCall(agent, i.account, swapCall(gate, i)),
  });
  process.exit(0);
}

const skip = !env.SEPOLIA_RPC_URL ? 'SEPOLIA_RPC_URL unset' : spawnSync('anvil', ['--version']).error ? 'anvil not installed' : false;
const freePort = () => new Promise((res) => { const s = createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const intent = (n, deadline) => ({ mandateId: '1', account, zeroForOne: true, amountIn: String(4_000_000 + n), minOut: '1', deadline: String(deadline) });

test('a retried intent maps to the same idempotency key; a duplicate is not stored twice', () => {
  const db = openOutbox();
  const i = intent(0, 2_000_000_000);
  assert.equal(idemKey(account, intentHash(i), POLICY), idemKey(account, intentHash({ ...i }), POLICY));
  assert.notEqual(intentHash(i), intentHash({ ...i, amountIn: '4000001' }));
  assert.equal(enqueue(db, i, POLICY).fresh, true);
  assert.equal(enqueue(db, { ...i }, POLICY).fresh, false);
  assert.notEqual(enqueue(db, i, keccak256(toBytes('v2'))).row.idem_key, rows(db)[0].idem_key); // new policy, new key
  assert.equal(rows(db).length, 2);
});

test('relayer killed mid-flight: 10 intents execute exactly once each', { skip, timeout: 600_000 }, async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  // 2 s blocks so broadcast txs sit pending long enough to kill the relayer between broadcast and receipt
  const anvil = spawn('anvil', ['--fork-url', env.SEPOLIA_RPC_URL, '--port', String(port), '--gas-limit', '200000000', '--block-time', '2', '--silent'], { stdio: 'ignore' });
  try {
    const { publicClient: pub } = clients(url);
    for (let i = 0; ; i++) { try { await pub.getChainId(); break; } catch { if (i > 150) throw new Error('anvil did not start'); await new Promise((r) => setTimeout(r, 200)); } }
    const relayerAddr = clients(url, env.RELAYER_PK).address;
    await pub.request({ method: 'anvil_setBalance', params: [relayerAddr, toHex(10n ** 20n)] });
    const nonceOf = () => pub.readContract({ address: account, abi: parseAbi(['function getSignerNonce(address) view returns (uint256)']), functionName: 'getSignerNonce', args: [env.AGENT_STEADY_ADDR], account: relayerAddr });
    const n0 = await nonceOf(), from = await pub.getBlockNumber();

    const path = join(mkdtempSync(join(tmpdir(), 'outbox-')), 'outbox.sqlite');
    const db = openOutbox(path);
    const deadline = (await pub.getBlock()).timestamp + 3600n;
    const intents = Array.from({ length: 10 }, (_, n) => intent(n, deadline));
    for (const i of intents) assert.equal(enqueue(db, i, POLICY).fresh, true);

    const run = () => spawn(process.execPath, [new URL(import.meta.url).pathname], { env: { ...env, OUTBOX_CHILD: '1', OUTBOX_DB: path, FORK_URL: url }, stdio: ['ignore', 'ignore', 'inherit'] });
    const first = run();
    const status = () => rows(db).map((r) => r.status);
    for (;;) { // kill as soon as a tx is broadcast but not settled, after some intents are done
      const s = status();
      if (s.filter((x) => x === 'done').length >= 3 && s.includes('sent')) break;
      if (first.exitCode !== null) throw new Error('relayer finished before it could be killed');
      await new Promise((r) => setTimeout(r, 100));
    }
    first.kill('SIGKILL');
    await new Promise((r) => first.once('exit', r));
    const atKill = status();
    assert.ok(atKill.includes('sent') && atKill.includes('queued'), `killed mid-flight: ${atKill}`);

    for (const i of intents) assert.equal(enqueue(db, i, POLICY).fresh, false); // the agent retries everything after the crash
    const second = run();
    assert.equal(await new Promise((r) => second.once('exit', r)), 0);

    const final = rows(db);
    assert.deepEqual(final.map((r) => r.status), Array(10).fill('done'));
    assert.ok(final.every((r) => r.payload.outcome.event === 'Filled'), JSON.stringify(final.map((r) => r.payload.outcome), (_, v) => (typeof v === 'bigint' ? String(v) : v)));
    assert.equal(new Set(final.map((r) => r.tx_hash)).size, 10);
    assert.equal(await nonceOf(), n0 + 10n); // exactly 10 meta-txs consumed
    const filled = await pub.getLogs({
      address: gate, fromBlock: from + 1n, toBlock: 'latest',
      event: parseAbi(['event Filled(uint256 indexed mandateId, address indexed account, uint256 amountIn, uint256 amountOut, uint16 impactBps, uint256 credited)'])[0],
      args: { account },
    });
    assert.deepEqual(filled.map((l) => l.args.amountIn).sort((a, b) => Number(a - b)), intents.map((i) => BigInt(i.amountIn)));
  } finally {
    anvil.kill();
  }
});
