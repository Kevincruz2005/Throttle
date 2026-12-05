// Public playground end to end on a local anvil fork of Sepolia only: scripts/playground.js sets up the mandate and agent
// (with a fork-only throwaway key), then each /v1/play action must give the gate outcome it promises.
//   node --env-file=.env --test relayer/playground.fork.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toHex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { createRelayerServer } from './server.js';
import { openOutbox } from './outbox.js';
import { clients } from './bloxchain.js';
import { playConfig } from './playground.js';

const env = process.env;
const skip = !env.SEPOLIA_RPC_URL ? 'SEPOLIA_RPC_URL unset' : spawnSync('anvil', ['--version']).error ? 'anvil not installed' : false;
const freePort = () => new Promise((res) => { const s = createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const REASON = { OVER_WINDOW: 1, MIN_OUT: 8 }, FAULT = { AGENT: 1, MARKET: 2 };

test('playground: clean fills and grows, slipped is a market fault, oversized an agent fault, never a suspension', { skip, timeout: 900_000 }, async () => {
  const port = await freePort(), url = `http://127.0.0.1:${port}`, dir = mkdtempSync(join(tmpdir(), 'play-'));
  const anvil = spawn('anvil', ['--fork-url', env.SEPOLIA_RPC_URL, '--port', String(port), '--gas-limit', '200000000', '--silent'], { stdio: 'ignore' });
  let server;
  try {
    const relayer = clients(url, env.RELAYER_PK), pub = relayer.publicClient;
    for (let i = 0; ; i++) { try { await pub.getChainId(); break; } catch { if (i > 150) throw new Error('anvil did not start'); await new Promise((r) => setTimeout(r, 200)); } }
    for (const a of [relayer.address, env.PRINCIPAL_ADDR]) await pub.request({ method: 'anvil_setBalance', params: [a, toHex(10n ** 20n)] });

    const pk = generatePrivateKey(), depPath = join(dir, 'sepolia.json'); // fork only: this key never touches Sepolia
    // rehearse a fresh setup on the fork even after the live one: drop the live playground steps from the copy
    const live = JSON.parse(readFileSync(new URL('../deployments/sepolia.json', import.meta.url), 'utf8'));
    for (const k of Object.keys(live.core)) if (k.startsWith('play_')) delete live.core[k];
    writeFileSync(depPath, JSON.stringify(live, null, 2));
    const setup = spawnSync('node', ['scripts/playground.js'], { cwd: new URL('../', import.meta.url), encoding: 'utf8',
      env: { ...env, SEPOLIA_RPC_URL: url, DEPLOYMENTS_PATH: depPath, TX_LOG_PATH: join(dir, 'tx-log.md'), PLAYGROUND_ADDR: privateKeyToAddress(pk) } });
    assert.equal(setup.status, 0, setup.stderr.replace(/https?:\/\/[^ )]+/g, '<url>'));
    const play = playConfig(JSON.parse(readFileSync(depPath, 'utf8')), url, pk);
    assert.ok(play, 'setup did not finish');
    play.perMinute = 100; // 7 presses in about a minute of wall time: above the hosted cap of 6

    server = createRelayerServer({ relayer, chainId: 11155111, gate: play.cfg.gate, accounts: [], db: openOutbox(':memory:'), play, rateLimit: 100 });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const press = async (action) => {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/v1/play`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) });
      const body = await r.json();
      assert.equal(r.status, 200, JSON.stringify(body));
      console.log(action, body.refused ?? `${body.outcome?.event} reason ${body.outcome?.reason} fault ${body.outcome?.fault}: W ${body.before.W} -> ${body.after.W}, strikes ${body.after.strikes}`);
      return body;
    };
    const nextEpoch = async (after) => { // jump to the start of the next 60 s epoch: a whole epoch for the next presses
      await pub.request({ method: 'evm_increaseTime', params: [toHex(BigInt(after.epochEndsAt) - BigInt(after.now) + 1n)] });
      await pub.request({ method: 'evm_mine', params: [] });
    };

    const slipped = await press('slipped');
    assert.equal(slipped.outcome.event, 'Refused');
    assert.equal(slipped.outcome.reason, REASON.MIN_OUT);
    assert.equal(slipped.outcome.fault, FAULT.MARKET);
    assert.equal(slipped.after.W, slipped.before.W, 'a market fault leaves the window alone');
    assert.equal(slipped.after.strikes, '0');

    const c1 = await press('clean');
    assert.equal(c1.outcome.event, 'Filled');
    assert.ok(BigInt(c1.after.used) > 0n);
    assert.match((await press('clean')).refused, /used up/);

    await nextEpoch(c1.after);
    const c2 = await press('clean');
    assert.equal(c2.outcome.event, 'Filled');
    assert.ok(BigInt(c2.after.W) > BigInt(c2.before.W), `window should grow: ${c2.before.W} -> ${c2.after.W}`);

    await nextEpoch(c2.after);
    const o1 = await press('oversized');
    assert.equal(o1.outcome.event, 'Refused');
    assert.equal(o1.outcome.reason, REASON.OVER_WINDOW);
    assert.equal(o1.outcome.fault, FAULT.AGENT);
    assert.ok(BigInt(o1.after.W) < BigInt(o1.before.W), `window should halve: ${o1.before.W} -> ${o1.after.W}`);
    const o2 = await press('oversized');
    assert.equal(o2.after.strikes, '2');
    const o3 = await press('oversized');
    assert.match(o3.refused, /would suspend/);
    assert.equal(o3.before.suspended, false);
  } finally {
    server?.close();
    anvil.kill();
  }
});
