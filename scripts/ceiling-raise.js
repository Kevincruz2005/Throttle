// The time-locked ceiling raise (core.ceilingRequest) on the admin account.
//   node --env-file=.env scripts/ceiling-raise.js --early   before releaseTime: send the approve anyway so it is MINED and reverts
//                                                           (BeforeReleaseTime), a public proof that the lock holds
//   node --env-file=.env scripts/ceiling-raise.js           after releaseTime: approve, then check the gate's ceiling
// Resumable steps: ceilingEarlyRevert, ceilingRaise. Overrides: DEPLOYMENTS_PATH, TX_LOG_PATH, SEPOLIA_RPC_URL.
import { encodeFunctionData } from 'viem';
import { GuardController, txStatusName, explainError } from '@bloxchain/sdk';
import { approveTimeLock } from '../relayer/bloxchain.js';
import { principal, pub, dep, step, log, gateAbi } from './lib.js';

const admin = dep.core.admin.address, { gate } = dep.core.deploy, mid = BigInt(dep.core.mandate.id);
const { txId, releaseTime } = dep.core.ceilingRequest;
const g = new GuardController(pub, null, admin);
const ceiling = async () => (await pub.readContract({ address: gate, abi: gateAbi, functionName: 'mandateOf', args: [mid] })).ceiling;
const status = async () => txStatusName((await g.getTransaction(BigInt(txId), principal.address)).status);
const now = (await pub.getBlock()).timestamp;
console.log(`txId ${txId}: ${await status()}, releaseTime ${releaseTime} (${new Date(Number(releaseTime) * 1000).toISOString()}), now ${now}, ceiling ${await ceiling()}`);

if (process.argv.includes('--early')) {
  await step('ceilingEarlyRevert', async () => {
    if (now >= BigInt(releaseTime)) throw new Error('the lock has already passed; nothing to prove early');
    const data = encodeFunctionData({ abi: g.abi, functionName: 'approveTimeLockExecution', args: [BigInt(txId)] });
    // explicit gas: viem skips estimation, so the revert happens on chain instead of in a local simulation
    const hash = await principal.walletClient.sendTransaction({ to: admin, data, gas: 2_000_000n });
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'reverted') throw new Error(`early approve did not revert: ${hash}`);
    let reason = 'unknown';
    try { await pub.call({ account: principal.address, to: admin, data, blockNumber: r.blockNumber }); }
    catch (e) { reason = explainError(e)?.errorName ?? e.shortMessage; }
    if (await status() !== 'PENDING') throw new Error('the request is no longer pending');
    log(`EARLY approve of ceiling raise txId ${txId} before releaseTime: mined and reverted (${reason}); still PENDING`, 'PRINCIPAL → admin account', hash);
    return { tx: hash, reason, gasUsed: r.gasUsed };
  });
} else {
  await step('ceilingRaise', async () => {
    if (now < BigInt(releaseTime)) throw new Error(`the lock holds until ${releaseTime}; run with --early before then`);
    const before = await ceiling();
    const { hash, gasUsed } = await approveTimeLock(principal, admin, BigInt(txId));
    const after = await ceiling();
    if (after !== 2_000_000_000n) throw new Error(`ceiling is ${after}, expected 2000 tUSD`);
    log(`APPROVE time-locked ceiling raise txId ${txId} after the 24 h lock: ceiling ${before} → ${after}`, 'PRINCIPAL → admin account → gate', hash);
    return { tx: hash, gasUsed, before, after };
  });
}
console.log(`txId ${txId}: ${await status()}, ceiling ${await ceiling()}`);
