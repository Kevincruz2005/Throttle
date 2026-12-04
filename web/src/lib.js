// Pure helpers (no network): unit-tested in test/lib.test.js.
import { encodeAbiParameters, isAddress, keccak256, parseUnits } from 'viem';

/** ERC-7930 interoperable address for an EVM chain: version 0001 | type 0000 (eip155) | ref len | chain id | addr len 14 | address. */
export function erc7930(chainId, address) {
  const ref = BigInt(chainId).toString(16);
  const refHex = ref.length % 2 ? '0' + ref : ref;
  return `0x00010000${(refHex.length / 2).toString(16).padStart(2, '0')}${refHex}14${address.slice(2).toLowerCase()}`;
}
export const ensip25Key = (registry7930, agentId) => `agent-registration[${registry7930}][${agentId}]`;

const MANDATE = [
  { type: 'address' },
  { type: 'tuple', components: [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }] },
  { type: 'uint16' }, { type: 'uint128' }, { type: 'uint16' }, { type: 'uint16' }, { type: 'uint128' }, { type: 'uint128' },
  { type: 'uint128' }, { type: 'uint32' }, { type: 'uint16' }, { type: 'uint8' }, { type: 'uint128' },
];
/** ThrottleResolver.policyHash: keccak256(abi.encode(mandate with capacityUsed = 0)); m is gate.mandateOf's struct. */
export function policyHash(m) {
  const v = [m.admin, [m.pool.currency0, m.pool.currency1, m.pool.fee, m.pool.tickSpacing, m.pool.hooks], m.targetBps0, m.budget,
    m.maxImpactBps, m.devBps, m.floor, m.ceiling, m.step, m.epoch, m.decayBps, m.strikesMax, 0n];
  return keccak256(encodeAbiParameters(MANDATE, v));
}

export const AGENT_KEYS = ['window', 'ssthresh', 'used', 'fills', 'agentFaults', 'marketFaults', 'worstCaseLoss', 'status'];
export const MANDATE_KEYS = ['budget', 'floor', 'ceiling', 'capacityUsed', 'capacity', 'maxImpactBps'];

/** Parse the ENSIP-26 agent-context text; null when absent or not a Throttle context. */
export function parseContext(text) {
  try {
    const c = JSON.parse(text);
    return c && (c.kind === 'throttle-agent' || c.kind === 'throttle-mandate') ? c : null;
  } catch { return null; }
}

/** Registration file's ENS service endpoint and its (registry, agentId) pairs. */
export function parseRegistration(file) {
  const ens = file.services?.find((s) => s.name === 'ENS')?.endpoint ?? null;
  const regs = (file.registrations ?? []).map((r) => ({ agentId: String(r.agentId), registry: r.agentRegistry.split(':')[2].toLowerCase() }));
  return { ens, regs };
}

/** K = budget * 10000 / maxImpactBps (fleet capacity). */
export const capacityK = (m) => (m.budget * 10000n) / BigInt(m.maxImpactBps);

/** Defaults are mandate 1's (tUSD, 6 decimals); the other mandate parameters are fixed as in setup-mandate.js. */
export const DEFAULTS = { mix: '60', budget: '20', floor: '50', ceiling: '1000', agent: '', ens: '' };

/** Validate the form; returns { mandate params, agent, ens } or throws a readable message. */
export function parseInputs(i) {
  const num = (name, v) => { if (!/^\d+(\.\d{1,6})?$/.test(String(v).trim()) || Number(v) <= 0) throw new Error(`${name} must be a positive tUSD amount`); return parseUnits(String(v), 6); };
  const mix = Number(i.mix);
  if (!(mix > 0 && mix < 100)) throw new Error('target mix must be between 0 and 100 %');
  const budget = num('budget B', i.budget), floor = num('floor', i.floor), ceiling = num('ceiling', i.ceiling);
  if (floor > ceiling) throw new Error('floor must not exceed ceiling');
  if (!isAddress(i.agent)) throw new Error('agent wallet must be an address');
  return { targetBps0: Math.round(mix * 100), budget, floor, ceiling, step: floor / 2n > 0n ? floor / 2n : 1n, agent: i.agent, ens: i.ens.trim().toLowerCase() };
}
