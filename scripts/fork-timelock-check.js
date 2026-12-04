// FORK ONLY (needs anvil_* RPCs): early approve of the pending ceiling raise reverts BeforeReleaseTime; after +86401 s it executes.
// Live we only REQUEST (setup-mandate.js); the approve happens in M11. Refuses to run unless the RPC supports evm_increaseTime.
import { explainError } from '@bloxchain/sdk';
import { approveTimeLock } from '../relayer/bloxchain.js';
import { principal, pub, dep, step, gateAbi } from './m3-lib.js';

const admin = dep.m3.admin.address, { gate } = dep.m3.deploy, { txId } = dep.m3.ceilingRequest, mid = BigInt(dep.m3.mandate.id);
await step('forkTimelock', async () => {
  let early;
  try { await approveTimeLock(principal, admin, BigInt(txId)); } catch (e) { early = explainError(e)?.errorName ?? e.message; }
  if (early !== 'BeforeReleaseTime') throw new Error(`early approve did not revert with BeforeReleaseTime: ${early}`);
  await pub.request({ method: 'evm_increaseTime', params: [86401] });
  await pub.request({ method: 'evm_mine', params: [] });
  const { hash, gasUsed } = await approveTimeLock(principal, admin, BigInt(txId));
  const c = (await pub.readContract({ address: gate, abi: gateAbi, functionName: 'mandateOf', args: [mid] })).ceiling;
  if (c !== 2_000_000_000n) throw new Error(`ceiling is ${c}`);
  console.log(`early approve: ${early}; after +86401 s approve ${hash}; ceiling ${c}`);
  return { early, tx: hash, gasUsed, ceiling: c };
});
