// Steward on a LOCAL anvil fork of Sepolia (nothing is sent to the real chain): scripts/ens-policy.js writes the policy records,
// the steward reads them back through the fork's ENS Universal Resolver, and editing ONE record flips a decision.
// Run: node --env-file=.env --test agent/steward.fork.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http } from 'viem';
import { sepolia } from 'viem/chains';
import { decide, ensGetText, readFleet, table } from './steward.js';

const env = process.env;
const skip = !env.SEPOLIA_RPC_URL || !env.PRINCIPAL_PK ? 'SEPOLIA_RPC_URL / PRINCIPAL_PK unset' : spawnSync('anvil', ['--version']).error ? 'anvil not installed' : false;
const freePort = () => new Promise((res) => { const s = createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const MANDATE = 'mandate-1.throttle-kevin.eth';

test('steward: policy from ENS, edit one record, the decision flips', { skip, timeout: 300_000 }, async () => {
  const port = await freePort(), url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--fork-url', env.SEPOLIA_RPC_URL, '--port', String(port), '--silent'], { stdio: 'ignore' });
  try {
    const pub = createPublicClient({ chain: sepolia, transport: http(url) });
    for (let i = 0; ; i++) { try { await pub.getChainId(); break; } catch { if (i > 150) throw new Error('anvil did not start'); await new Promise((r) => setTimeout(r, 200)); } }
    const dir = join(tmpdir(), `steward-${port}`); mkdirSync(dir, { recursive: true });
    copyFileSync(fileURLToPath(new URL('../deployments/sepolia.json', import.meta.url)), join(dir, 'dep.json'));
    const policy = (...args) => {
      const r = spawnSync('node', [fileURLToPath(new URL('../scripts/ens-policy.js', import.meta.url)), ...args], { env: { ...env, SEPOLIA_RPC_URL: url, DEPLOYMENTS_PATH: join(dir, 'dep.json'), TX_LOG_PATH: join(dir, 'tx.md') }, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      return r.stdout;
    };
    const run = async () => { const s = await readFleet(ensGetText(pub), MANDATE); return { s, a: decide(s.policy, s.agents) }; };
    const by = (a, label) => a.find((x) => x.name.startsWith(`${label}.`));

    policy();
    let { s, a } = await run();
    console.log(table(s, a));
    assert.deepEqual(s.policy, { maxAgentFaults: '8', hireMinWindow: '50000000', hireIfSuspended: 'false', maxFleet: '4' });
    assert.equal(s.fleet, 'steady,slicer,llm');
    assert.equal(by(a, 'llm').kind, 'prune');
    assert.equal(by(a, 'llm').reason, 'suspended');
    assert.equal(by(a, 'steady').kind, 'keep');
    assert.equal(by(a, 'slicer').kind, 'keep');

    assert.match(policy('--maxAgentFaults', '0', '--force'), /transactions sent: 1/); // only the changed record costs a tx
    ({ s, a } = await run());
    console.log(table(s, a));
    assert.equal(by(a, 'steady').kind, 'prune'); // faults 1 > 0: flipped by one ENS record
    assert.equal(by(a, 'steady').key, 'throttle.policy.maxAgentFaults');
    assert.equal(by(a, 'slicer').kind, 'keep'); // 0 faults
  } finally { anvil.kill(); }
});
