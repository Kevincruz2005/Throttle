// Pure helpers (no network): unit-tested in test/lib.test.js.
import { encodeAbiParameters, keccak256 } from 'viem';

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
