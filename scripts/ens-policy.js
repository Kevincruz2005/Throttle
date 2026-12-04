// Write the fleet policy as ENS text records on the mandate name (ThrottleResolver.setText, parent owner), plus the fleet list.
//   node --env-file=.env scripts/ens-policy.js [--maxAgentFaults 8 --hireMinWindow 50000000 --hireIfSuspended false --maxFleet 4 --fleet steady,slicer] [--force]
// Env POLICY_<KEY> also works. Resumable: a key already recorded in the deployments file is skipped (--force rewrites it);
// a record already on chain with the same value costs no transaction.
import { parseAbi } from 'viem';
import { getEnsText } from 'viem/actions';
import { principal, pub, dep, step, log } from './lib.js';

const UR = dep.ens.ensv2.UniversalResolver, resolver = dep.core.ensResolver.address;
const MANDATE = 'mandate-1', name = `${MANDATE}.${dep.ens.name}`;
const DEFAULTS = { maxAgentFaults: '8', hireMinWindow: '50000000', hireIfSuspended: 'false', maxFleet: '4', fleet: 'steady,slicer' }; // llm was pruned by the steward on Sepolia
const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const force = process.argv.includes('--force');
const abi = parseAbi(['function setText(string label, string key, string value)']);

let txs = 0;
for (const [k, d] of Object.entries(DEFAULTS)) {
  const value = String(arg(k) ?? process.env[`POLICY_${k.toUpperCase()}`] ?? d), key = k === 'fleet' ? 'throttle.fleet' : `throttle.policy.${k}`;
  if (k !== 'fleet' && k !== 'hireIfSuspended' && !/^\d+$/.test(value)) throw new Error(`${k} must be a non-negative integer`);
  if (k === 'hireIfSuspended' && !['true', 'false'].includes(value)) throw new Error('hireIfSuspended must be true or false');
  const prev = dep.core[`ensPolicy_${k}`];
  if (force && (prev?.value ?? prev?.unchanged) !== value) delete dep.core[`ensPolicy_${k}`]; // only a changed value is redone; the old record is kept as `previous`
  await step(`ensPolicy_${k}`, async () => {
    if ((await getEnsText(pub, { name, key, universalResolverAddress: UR })) === value) return { unchanged: value };
    const { request } = await pub.simulateContract({ account: principal.walletClient.account, address: resolver, abi, functionName: 'setText', args: [MANDATE, key, value] });
    const hash = await principal.walletClient.writeContract(request);
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`setText ${key} reverted: ${hash}`);
    log(`ENS setText ${name} ${key} = ${value}`, 'PRINCIPAL → ThrottleResolver', hash);
    txs++;
    return { value, tx: hash, gasUsed: r.gasUsed, ...(prev ? { previous: prev } : {}) };
  });
  const got = await getEnsText(pub, { name, key, universalResolverAddress: UR });
  if (got !== value) throw new Error(`${name} ${key}: read-back ${got} != ${value}`);
  console.log(`${name} ${key} = ${got}`);
}
console.log(`transactions sent: ${txs}`);
