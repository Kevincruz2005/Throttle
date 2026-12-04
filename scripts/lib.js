// Shared by the deploy scripts: resumable steps in the deployments JSON (under `core`), tx log rows, gate ABI.
// Paths overridable by env: DEPLOYMENTS_PATH, TX_LOG_PATH. RPC: SEPOLIA_RPC_URL (a local anvil fork for dry runs).
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeFunctionData, getAbiItem, parseAbi, toFunctionSelector, toFunctionSignature } from 'viem';
import { TxAction as T } from '@bloxchain/sdk';
import { clients, opType, AGENT_ROLE, OWNER_ROLE, BROADCASTER_ROLE, GCS } from '../relayer/bloxchain.js';

export const env = process.env;
const DEP = env.DEPLOYMENTS_PATH ?? fileURLToPath(new URL('../deployments/sepolia.json', import.meta.url));
const LOG = env.TX_LOG_PATH ?? fileURLToPath(new URL('../docs/tx-log.md', import.meta.url)); // local only, not in the repo

export const principal = clients(env.SEPOLIA_RPC_URL, env.PRINCIPAL_PK);
export const relayer = clients(env.SEPOLIA_RPC_URL, env.RELAYER_PK);
export const agent = clients(env.SEPOLIA_RPC_URL, env.AGENT_STEADY_PK);
export const pub = principal.publicClient;
if ((await pub.getChainId()) !== 11155111) throw new Error('RPC is not Sepolia (or a Sepolia fork)');

export const dep = existsSync(DEP) ? JSON.parse(readFileSync(DEP, 'utf8')) : { chainId: 11155111 };
dep.core ??= {};
mkdirSync(dirname(DEP), { recursive: true });
mkdirSync(dirname(LOG), { recursive: true }); // docs/ is not in a fresh clone
const save = () => writeFileSync(DEP, JSON.stringify(dep, null, 2) + '\n');
const tx = (h) => `[${h.slice(0, 10)}…](https://sepolia.etherscan.io/tx/${h})`;
export const log = (action, who, hash) => {
  appendFileSync(LOG, `| ${new Date().toISOString()} | ${action} | ${who} | – | ${tx(hash)} |\n`);
  console.log(`${action}: ${hash}`);
};
/** Run `fn` once; its result is saved in dep.core[key] and the step is skipped on rerun. BigInts saved as strings. */
export async function step(key, fn) {
  if (dep.core[key]) { console.log(`skip ${key} (done)`); return dep.core[key]; }
  dep.core[key] = JSON.parse(JSON.stringify(await fn(), (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
  save();
  return dep.core[key];
}

export const gateAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'struct Mandate { address admin; PoolKey pool; uint16 targetBps0; uint128 budget; uint16 maxImpactBps; uint16 devBps; uint128 floor; uint128 ceiling; uint128 step; uint32 epoch; uint16 decayBps; uint8 strikesMax; uint128 capacityUsed; }',
  'struct Seat { bool active; bool suspended; uint128 W; uint128 S; uint128 used; uint64 epochStart; uint128 credited; uint32 qualityAcc; uint16 qualityN; uint8 strikes; uint64 lastBlock; uint128 maxW; uint32 fills; uint32 agentFaults; uint32 marketFaults; uint128 minDev; }',
  'function createMandate(Mandate m) returns (uint256)',
  'function enroll(uint256 id, address account)',
  'function pause(uint256 id, address account)',
  'function reinstate(uint256 id, address account)',
  'function setConsent(uint256 id, bool ok)',
  'function setAcceptFrom(uint256 id, uint256 issuer, bool ok)',
  'function setCeiling(uint256 id, uint128 c)',
  'function swap(uint256 id, bool zeroForOne, uint128 amountIn, uint128 minOut, uint64 deadline) returns (bool, uint256)',
  'function swapEscalated(uint256 id, bool zeroForOne, uint128 amountIn, uint128 minOut, uint64 deadline) returns (uint256)',
  'function mandateOf(uint256 id) view returns (Mandate)',
  'function seatOf(uint256 id, address account) view returns (Seat)',
  'event MandateCreated(uint256 indexed mandateId, address indexed admin)',
  'event Filled(uint256 indexed mandateId, address indexed account, uint256 amountIn, uint256 amountOut, uint16 impactBps, uint256 credited)',
  'event Refused(uint256 indexed mandateId, address indexed account, uint8 reason, uint8 fault, uint256 amountIn)',
  'event WindowChanged(uint256 indexed mandateId, address indexed account, uint128 oldW, uint128 newW, uint128 S, string why)',
  'event CeilingSet(uint256 indexed mandateId, uint128 oldCeiling, uint128 newCeiling)',
]);
export const erc20Abi = parseAbi([
  'function approve(address,uint256) returns (bool)', 'function transfer(address,uint256) returns (bool)',
  'function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)',
  'function symbol() view returns (string)',
]);

/** Canonical signature (tuples expanded) and selector for a gate / token function; asserts they match the ABI encoder. */
export function fn(abi, name, sample) {
  const item = getAbiItem({ abi, name });
  const sig = toFunctionSignature(item);
  const selector = toFunctionSelector(sig);
  if (sample && encodeFunctionData({ abi, functionName: name, args: sample }).slice(0, 10) !== selector) throw new Error(`selector mismatch ${sig}`);
  return { sig, selector, op: name.toUpperCase() };
}
export const encodeParams = (abi, functionName, args) => `0x${encodeFunctionData({ abi, functionName, args }).slice(10)}`;
export { opType };

/**
 * Wiring for an agent's account (identical for every agent): registrations + allowlist, then grants.
 * AGENT signs swap and requests escalations; only the OWNER signs approvals, consent and escalation approvals.
 */
export function agentWiring(gate, tUSD, tWETH) {
  const SIGN = T.SIGN_META_REQUEST_AND_APPROVE, EXEC = T.EXECUTE_META_REQUEST_AND_APPROVE;
  const F = {
    swap: fn(gateAbi, 'swap', [1n, true, 1n, 1n, 1n]), swapEscalated: fn(gateAbi, 'swapEscalated', [1n, true, 1n, 1n, 1n]),
    approve: fn(erc20Abi, 'approve', [gate, 1n]), setConsent: fn(gateAbi, 'setConsent', [1n, true]),
  };
  const reg = (n, actions) => ({ ...F[n], actions });
  return {
    F,
    fns: [reg('swap', [SIGN, EXEC]), reg('swapEscalated', [T.EXECUTE_TIME_DELAY_REQUEST, T.SIGN_META_APPROVE, T.EXECUTE_META_APPROVE]), reg('approve', [SIGN, EXEC]), reg('setConsent', [SIGN, EXEC])],
    allow: [{ selector: F.setConsent.selector, target: gate }, { selector: F.swap.selector, target: gate }, { selector: F.swapEscalated.selector, target: gate },
      { selector: F.approve.selector, target: tUSD }, { selector: F.approve.selector, target: tWETH }],
    grants: [
      { role: AGENT_ROLE, selector: F.swap.selector, actions: [SIGN] },
      { role: AGENT_ROLE, selector: F.swapEscalated.selector, actions: [T.EXECUTE_TIME_DELAY_REQUEST] },
      { role: AGENT_ROLE, selector: GCS.EXECUTE_WITH_TIMELOCK_SELECTOR, actions: [T.EXECUTE_TIME_DELAY_REQUEST] },
      { role: OWNER_ROLE, selector: F.approve.selector, actions: [SIGN] },
      { role: OWNER_ROLE, selector: F.setConsent.selector, actions: [SIGN] }, // NOT the AGENT role
      { role: BROADCASTER_ROLE, selector: F.setConsent.selector, actions: [EXEC] },
      { role: OWNER_ROLE, selector: F.swapEscalated.selector, actions: [T.SIGN_META_APPROVE] },
      { role: BROADCASTER_ROLE, selector: F.swap.selector, actions: [EXEC] },
      { role: BROADCASTER_ROLE, selector: F.approve.selector, actions: [EXEC] },
      { role: BROADCASTER_ROLE, selector: F.swapEscalated.selector, actions: [T.EXECUTE_META_APPROVE] },
    ],
  };
}
