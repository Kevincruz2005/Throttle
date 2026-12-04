// Fleet steward: the policy lives in ENS text records on the mandate name, the agents' live state in their throttle.* records.
// Everything is read ONLY through ENS (Universal Resolver text()). Default is a dry run: decisions are printed, nothing is sent.
// --execute: the STEWARD_PK key unregisters each pruned label on the registry from scripts/ens-registry.js (core.ensReg_registry);
// hires stay advisory (printed only).
//   node --env-file=.env agent/steward.js [--mandate mandate-1.throttle-kevin.eth] [--json] [--execute]
import { getEnsText } from 'viem/actions';

export const UR = '0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe';
export const POLICY_KEYS = ['maxAgentFaults', 'hireMinWindow', 'hireIfSuspended', 'maxFleet'];
const FALLBACK = 'steady,slicer,llm'; // used until throttle.fleet is set
const REC = ['window', 'status', 'agentFaults'];
const num = (v) => (v == null || v === '' || !/^\d+$/.test(v) ? null : BigInt(v));

/** Can this agent be hired / kept under the policy? `records` = its throttle.* text values (strings or null). */
export function canHire(policy, records) {
  const w = num(records.window), f = num(records.agentFaults);
  if (!records.status || w == null) return { ok: false, reason: 'no live throttle.* records (not a Throttle agent?)', key: null };
  if (records.status === 'suspended' && policy.hireIfSuspended !== 'true') return { ok: false, reason: 'suspended', key: 'throttle.policy.hireIfSuspended' };
  const maxF = num(policy.maxAgentFaults), minW = num(policy.hireMinWindow);
  if (maxF != null && f != null && f > maxF) return { ok: false, reason: `agentFaults ${f} > ${maxF}`, key: 'throttle.policy.maxAgentFaults' };
  if (minW != null && w < minW) return { ok: false, reason: `window ${w} < ${minW}`, key: 'throttle.policy.hireMinWindow' };
  return { ok: true, reason: 'within policy', key: null };
}

/** Pure: policy + agents [{ name, records }] -> actions [{ kind: prune|keep|hire|refuse, name, reason, key }]. */
export function decide(policy, agents) {
  const out = agents.map((a) => {
    const v = canHire(policy, a.records);
    return { kind: v.ok ? 'keep' : a.records.status ? 'prune' : 'refuse', name: a.name, reason: v.reason, key: v.key };
  });
  const maxFleet = num(policy.maxFleet), kept = out.filter((a) => a.kind === 'keep').length;
  if (maxFleet != null) {
    if (kept < maxFleet) out.push({ kind: 'hire', name: '(open slots)', reason: `${maxFleet - BigInt(kept)} free of maxFleet ${maxFleet}`, key: 'throttle.policy.maxFleet' });
    else out.push({ kind: 'refuse', name: '(new hires)', reason: `fleet full: ${kept} kept >= maxFleet ${maxFleet}`, key: 'throttle.policy.maxFleet' });
  }
  return out;
}

/** Reader. getText(name, key) -> string | null. Fleet = comma-separated labels in `throttle.fleet` on the mandate name. */
export async function readFleet(getText, mandate) {
  const parent = mandate.split('.').slice(1).join('.');
  const policy = {};
  await Promise.all(POLICY_KEYS.map(async (k) => { policy[k] = await getText(mandate, `throttle.policy.${k}`); }));
  const fleet = await getText(mandate, 'throttle.fleet');
  const labels = (fleet ?? FALLBACK).split(',').map((s) => s.trim()).filter(Boolean);
  const agents = await Promise.all(labels.map(async (l) => {
    const name = `${l}.${parent}`, records = {};
    await Promise.all(REC.map(async (k) => { records[k] = await getText(name, `throttle.${k}`); }));
    return { name, records };
  }));
  return { policy, fleet, agents };
}

export const ensGetText = (pub) => (name, key) => getEnsText(pub, { name, key, universalResolverAddress: UR });

export function table({ policy, fleet, agents }, actions) {
  const rows = [['name', 'window', 'status', 'agentFaults', 'decision', 'reason', 'ENS record']];
  for (const a of actions) {
    const r = agents.find((x) => x.name === a.name)?.records ?? {};
    rows.push([a.name, r.window ?? '-', r.status ?? '-', r.agentFaults ?? '-', a.kind, a.reason, a.key ?? '-']);
  }
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  const lines = rows.map((r) => r.map((c, i) => String(c).padEnd(w[i])).join('  '));
  const missing = POLICY_KEYS.filter((k) => policy[k] == null);
  const head = `policy: ${POLICY_KEYS.map((k) => `${k}=${policy[k] ?? '(unset)'}`).join(' ')}\nfleet:  ${fleet ?? `(throttle.fleet unset, using ${FALLBACK})`}`;
  return [head, ...(missing.length ? [`note: policy records missing (${missing.join(', ')}); those checks are skipped. Run scripts/ens-policy.js.`] : []), '', ...lines].join('\n');
}

/** Prune: `unregister(label)` -> { hash, gasUsed } for each `prune` action, in order; hires are only printed. */
export async function execute(actions, unregister, print = console.log) {
  const done = [];
  for (const a of actions) {
    if (a.kind === 'hire') print(`hire (advisory, not executed): ${a.reason}`);
    if (a.kind !== 'prune') continue;
    const label = a.name.split('.')[0], r = await unregister(label);
    print(`pruned ${a.name} (${a.reason}): ${r.hash} gas ${r.gasUsed}`);
    done.push({ name: a.name, label, ...r });
  }
  return done;
}

if (import.meta.url === `file://${globalThis.process?.argv?.[1]}`) { // guarded: the web launcher imports this module in the browser
  const { createPublicClient, http } = await import('viem');
  const { sepolia } = await import('viem/chains');
  const { appendFileSync, mkdirSync, readFileSync } = await import('node:fs');
  const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
  const dep = JSON.parse(readFileSync(process.env.DEPLOYMENTS_PATH ?? new URL('../deployments/sepolia.json', import.meta.url), 'utf8'));
  const mandate = arg('mandate') ?? `mandate-1.${dep.ens.name}`;
  const pub = createPublicClient({ chain: sepolia, transport: http(process.env.SEPOLIA_RPC_URL) });
  const state = await readFleet(ensGetText(pub), mandate), actions = decide(state.policy, state.agents);
  console.log(process.argv.includes('--json') ? JSON.stringify({ mandate, ...state, actions }, null, 2) : table(state, actions));
  if (process.argv.includes('--execute')) {
    const { parseAbi } = await import('viem');
    const { clients } = await import('../relayer/bloxchain.js');
    const logPath = process.env.TX_LOG_PATH ?? new URL('../docs/tx-log.md', import.meta.url).pathname; // same rows as scripts/lib.js log()
    const registry = dep.core.ensReg_registry?.address;
    if (!registry) throw new Error('no core.ensReg_registry in deployments: run scripts/ens-registry.js first');
    if (!process.env.STEWARD_PK) throw new Error('STEWARD_PK is not set');
    const { walletClient } = clients(process.env.SEPOLIA_RPC_URL, process.env.STEWARD_PK);
    const abi = parseAbi(['function findTokenId(string) view returns (uint256)', 'function unregister(uint256 anyId)']);
    const done = await execute(actions, async (label) => {
      const tokenId = await pub.readContract({ address: registry, abi, functionName: 'findTokenId', args: [label] });
      const { request } = await pub.simulateContract({ account: walletClient.account, address: registry, abi, functionName: 'unregister', args: [tokenId] });
      const hash = await walletClient.writeContract(request);
      const r = await pub.waitForTransactionReceipt({ hash });
      if (r.status !== 'success') throw new Error(`unregister ${label} reverted: ${hash}`);
      mkdirSync(new URL('.', `file://${logPath}`).pathname, { recursive: true });
      appendFileSync(logPath, `| ${new Date().toISOString()} | steward unregister ${label}.${dep.ens.name} (pruned by policy) | STEWARD → UserRegistry | – | [${hash.slice(0, 10)}…](https://sepolia.etherscan.io/tx/${hash}) |\n`);
      return { hash, gasUsed: r.gasUsed };
    });
    console.log(`pruned: ${done.length}`);
  }
}
