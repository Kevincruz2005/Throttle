// Pruneable subregistry + steward --execute on a LOCAL anvil fork of Sepolia only (nothing is sent to the real chain).
// The steward key is generated here and passed as STEWARD_PK; .env is never touched.
// Run: node --env-file=.env --test scripts/ens-registry.fork.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { parseAbi, toHex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { getEnsText } from 'viem/actions';
import { clients } from '../relayer/bloxchain.js';

const env = process.env;
const skip = !env.SEPOLIA_RPC_URL || !env.PRINCIPAL_PK ? 'SEPOLIA_RPC_URL / PRINCIPAL_PK unset' : spawnSync('anvil', ['--version']).error ? 'anvil not installed' : false;
const freePort = () => new Promise((res) => { const s = createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const scrub = (s) => String(s).replace(/https?:\/\/[^ )\n]+/g, '<url>');
const DIR = '/tmp/claude-1000/s/316695865243/scratchpad/ensreg/fork';
const UR = '0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe';
const LABELS = ['mandate-1', 'steady', 'slicer', 'llm'];
const abi = parseAbi([
  'function findTokenId(string) view returns (uint256)', 'function getSubregistry(string) view returns (address)', 'function getResolver(string) view returns (address)',
  'function setSubregistry(uint256 tokenId, address registry)', 'function setResolver(uint256 anyId, address resolver)',
  'function grantRootRoles(uint256 roleBitmap, address account) returns (bool)', 'function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)', 'function grantRoles(uint256 anyId, uint256 roleBitmap, address account) returns (bool)',
]);

test('pruneable registry: switch keeps every record, rerun skips, steward prunes llm only and cannot escalate', { skip, timeout: 600_000 }, async () => {
  const port = await freePort(), url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--fork-url', env.SEPOLIA_RPC_URL, '--port', String(port), '--silent'], { stdio: 'ignore' });
  try {
    // before the live migration this rehearses it with a throwaway steward; after it, it checks the live result with the real steward (fork only)
    const live = Boolean(JSON.parse(readFileSync(new URL('../deployments/sepolia.json', import.meta.url), 'utf8')).core.ensReg_setSubregistry);
    if (live && !env.STEWARD_PK) throw new Error('the migration is live: STEWARD_PK is needed to check the steward role on the fork');
    const stewardPk = live ? env.STEWARD_PK : generatePrivateKey(), { publicClient: pub, address: principal } = clients(url, env.PRINCIPAL_PK), steward = clients(url, stewardPk).address;
    for (let i = 0; ; i++) { try { await pub.getChainId(); break; } catch { if (i > 150) throw new Error('anvil did not start'); await new Promise((r) => setTimeout(r, 200)); } }
    for (const a of [principal, steward]) await pub.request({ method: 'anvil_setBalance', params: [a, toHex(10n ** 19n)] });
    rmSync(DIR, { recursive: true, force: true }); mkdirSync(DIR, { recursive: true });
    const depPath = join(DIR, 'sepolia.json'), childEnv = { ...env, SEPOLIA_RPC_URL: url, DEPLOYMENTS_PATH: depPath, TX_LOG_PATH: join(DIR, 'tx-log.md'), STEWARD_PK: stewardPk };
    copyFileSync(new URL('../deployments/sepolia.json', import.meta.url), depPath);
    const node = (script, ...args) => {
      const r = spawnSync(process.execPath, [new URL(script, import.meta.url).pathname, ...args], { env: childEnv, encoding: 'utf8' });
      const out = scrub(r.stdout + r.stderr); console.log(out.trim()); assert.equal(r.status, 0, out); return out;
    };
    const dep0 = JSON.parse(readFileSync(depPath, 'utf8')), PARENT = dep0.ens.name, REGISTRY = dep0.ens.ensv2.ETHRegistry;
    const keys = (l) => (l === 'mandate-1' ? ['throttle.capacity', 'agent-context'] : ['throttle.window', 'throttle.status', 'agent-context', dep0.core[`erc8004_${l}`].key, 'agent-endpoint[web]']);
    const records = async (l) => Object.fromEntries(await Promise.all(keys(l).map(async (k) => [k, await getEnsText(pub, { name: `${l}.${PARENT}`, key: k, universalResolverAddress: UR }).catch(() => null)])));
    const before = Object.fromEntries(await Promise.all(LABELS.map(async (l) => [l, await records(l)])));
    for (const l of LABELS) for (const [k, v] of Object.entries(before[l])) if (!(live && l === 'llm')) assert.ok(v, `${l} ${k} resolves before`);
    if (live) assert.deepEqual(Object.values(before.llm), keys('llm').map(() => null), 'llm was pruned live');
    else {
      assert.equal(before.llm['throttle.status'], 'suspended');
      // missing STEWARD_PK: clear stop, nothing sent
      const noKey = spawnSync(process.execPath, [new URL('./ens-registry.js', import.meta.url).pathname], { env: { ...childEnv, STEWARD_PK: '' }, encoding: 'utf8' });
      assert.notEqual(noKey.status, 0); assert.match(noKey.stderr, /STEWARD_PK is not set/);
    }

    node('./ens-registry.js');
    const c = JSON.parse(readFileSync(depPath, 'utf8')).core, stepKeys = ['ensReg_registry', ...LABELS.map((l) => `ensReg_register_${l}`), 'ensReg_setSubregistry'];
    for (const k of stepKeys) assert.ok(c[k], k);
    const registry = c.ensReg_registry.address;
    assert.equal(c.ensReg_registry.previous.toLowerCase(), dep0.core.ensSubregistry.address.toLowerCase());
    assert.equal((await pub.readContract({ address: REGISTRY, abi, functionName: 'getSubregistry', args: [PARENT.replace(/\.eth$/, '')] })).toLowerCase(), registry.toLowerCase());
    console.log('gas per step', Object.fromEntries(stepKeys.map((k) => [k, c[k].gasUsed])));

    const second = node('./ens-registry.js');
    assert.equal((second.match(/skip ensReg_/g) ?? []).length, stepKeys.length);
    assert.deepEqual(JSON.parse(readFileSync(depPath, 'utf8')).core, c);
    for (const l of LABELS) assert.deepEqual(await records(l), before[l], `${l} records unchanged`);

    // steward --execute: llm (suspended) is pruned, the others stay
    assert.match(node('../agent/steward.js', '--execute'), live ? /pruned: 0/ : /pruned llm\.[\s\S]*pruned: 1/);
    assert.equal(await pub.readContract({ address: registry, abi, functionName: 'getResolver', args: ['llm'] }), '0x0000000000000000000000000000000000000000');
    assert.deepEqual(Object.values(await records('llm')), keys('llm').map(() => null));
    for (const l of ['mandate-1', 'steady', 'slicer']) assert.deepEqual(await records(l), before[l], `${l} still resolves`);

    // the steward key cannot escalate
    const reverts = (req) => assert.rejects(pub.simulateContract({ account: steward, ...req }), `${req.functionName} should revert`);
    const parentId = await pub.readContract({ address: REGISTRY, abi, functionName: 'findTokenId', args: [PARENT.replace(/\.eth$/, '')] });
    const steadyId = await pub.readContract({ address: registry, abi, functionName: 'findTokenId', args: ['steady'] });
    await reverts({ address: REGISTRY, abi, functionName: 'setSubregistry', args: [parentId, steward] });
    await reverts({ address: registry, abi, functionName: 'setResolver', args: [steadyId, steward] });
    await reverts({ address: registry, abi, functionName: 'grantRootRoles', args: [(1n << 24n) | (1n << 152n), steward] }); // SET_RESOLVER (+admin)
    await reverts({ address: registry, abi, functionName: 'grantRootRoles', args: [1n << 128n, steward] }); // REGISTRAR admin
    await reverts({ address: registry, abi, functionName: 'grantRoles', args: [steadyId, 1n << 24n, steward] });
    await reverts({ address: registry, abi, functionName: 'register', args: ['squat', steward, '0x0000000000000000000000000000000000000000', steward, 1n << 24n, 2n ** 63n] }); // remove-only: cannot claim a free label

    // rerun: nothing left to prune
    assert.match(node('../agent/steward.js', '--execute'), /pruned: 0/);
  } finally { anvil.kill(); }
});
