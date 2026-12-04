// Execution lanes (Bloxchain review-before-settle) and congestion back-off (ECN at the sender).
import { GuardController, txStatusName } from '@bloxchain/sdk';
import { toFunctionSelector } from 'viem';
import { opType, requestTimeLock } from '../relayer/bloxchain.js';
import { encodeParams } from '../relayer/wiring.js';
import { gateAbi, routerHookAbi } from './abi.js';

const SWAP_ESC_SIG = 'swapEscalated(uint256,bool,uint128,uint128,uint64)';
export const SWAP_ESC_SELECTOR = toFunctionSelector(SWAP_ESC_SIG);

/** amount, W, used, ceiling in window-value units (tUSD, 6 dp). pendingHeld: txId of this agent's pending held request, or null. */
export function chooseLane({ amount, W, used, ceiling, suspended, pendingHeld = null, active = true }) {
  if (suspended) return { lane: 'refused', reason: 'seat suspended' };
  if (!active) return { lane: 'refused', reason: 'seat not active' };
  if (amount > ceiling) return { lane: 'refused', reason: `amount ${amount} over ceiling ${ceiling}` };
  if (amount <= (W > used ? W - used : 0n)) return { lane: 'fast' };
  if (pendingHeld !== null && pendingHeld !== undefined) return { lane: 'held', skip: true, reason: `held: one already pending txId ${pendingHeld}` };
  return { lane: 'held', skip: false };
}

/** Multiplicative decrease: halve on a congestion signal, skip when the block cap is used up. congestion = { congestingFee, blockTicksUsed, blockCapTicks }. */
export function backoff({ amount, congestion: c, baseFee }) {
  if (c.blockCapTicks > 0 && c.blockTicksUsed >= c.blockCapTicks) return { action: 'skip', amount: 0n };
  const signal = c.blockTicksUsed * 2 >= c.blockCapTicks || c.congestingFee >= 2 * baseFee;
  return signal ? { action: 'halve', amount: amount / 2n } : { action: 'ok', amount };
}

/** { congestingFee, deviation, blockTicksUsed, blockCapTicks, baseFee } if the pool's hook is the router hook (congestion() answers), else null. */
export async function readCongestion(pub, hook, poolKey, blockNumber) {
  try {
    const [congestingFee, deviation, blockTicksUsed, blockCapTicks] = await pub.readContract({ address: hook, abi: routerHookAbi, functionName: 'congestion', args: [poolKey], blockNumber });
    const baseFee = await pub.readContract({ address: hook, abi: routerHookAbi, functionName: 'baseFee', blockNumber });
    return { congestingFee, deviation, blockTicksUsed, blockCapTicks, baseFee };
  } catch { return null; } // a revert means "not a router pool"
}

/** txId of a PENDING swapEscalated on the gate in this account's time lock, or null. */
export async function pendingHeldOf(pub, account, agentAddress, gate) {
  const g = new GuardController(pub, null, account);
  for (const id of await g.getPendingTransactions(agentAddress)) {
    const r = await g.getTransaction(id, agentAddress);
    if (txStatusName(r.status) === 'PENDING' && r.params.target.toLowerCase() === gate.toLowerCase() && r.params.executionSelector.toLowerCase() === SWAP_ESC_SELECTOR.toLowerCase()) return id;
  }
  return null;
}

/** The agent key requests swapEscalated through the time lock, as scripts/escalate.js does. Nothing moves until the Owner approves. */
export const requestHeld = (agent, account, gate, args) =>
  requestTimeLock(agent, account, { target: gate, selector: SWAP_ESC_SELECTOR, params: encodeParams(gateAbi, 'swapEscalated', args), operationType: opType('SWAPESCALATED'), gasLimit: 3_000_000n });
