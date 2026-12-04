// Escalation: the agent REQUESTS swapEscalated (time-delay path, agent wallet pays gas); a human looks; the Owner then signs
// a meta-approve and the RELAYER broadcasts it (executes at once, by design: no lock on the meta-approve path).
//   node --env-file=.env scripts/escalate.js <steady|slicer|llm> <zeroForOne true|false> <amountIn base units>
//   node --env-file=.env scripts/escalate.js <agent> --approve <txId>
//   node --env-file=.env scripts/escalate.js <agent> --cancel <txId>   (Owner-signed cancel, relayer broadcasts; nothing executes)
// Overrides: SEPOLIA_RPC_URL (use an anvil fork for dry runs), TX_LOG_PATH, DEPLOYMENTS_PATH.
import { decodeAbiParameters, decodeErrorResult, parseAbi, parseEventLogs } from 'viem';
import { GuardController, txStatusName } from '@bloxchain/sdk';
import { requestTimeLock, signMetaApprove, broadcastMetaApprove, signMetaCancel, broadcastMetaCancel, clients, opType } from '../relayer/bloxchain.js';
import { quote, minOutFrom } from '../agent/quote.js';
import { env, principal, relayer, pub, dep, log, gateAbi, fn, encodeParams } from './lib.js';

const [name, a1, a2] = process.argv.slice(2).filter((x) => x !== '--approve' && x !== '--cancel');
const cancelling = process.argv.includes('--cancel'), approving = process.argv.includes('--approve') || cancelling;
const who = { steady: [dep.spike.account.address, env.AGENT_STEADY_PK], slicer: [dep.core.slicerAccount.address, env.AGENT_SLICER_PK], llm: [dep.core.llmAccount.address, env.AGENT_LLM_PK] }[name];
if (!who || (approving ? !a1 : !a2 || !['true', 'false'].includes(a1))) throw new Error('usage: escalate.js <steady|slicer|llm> <true|false> <amountIn>  |  escalate.js <agent> --approve|--cancel <txId>');
const [account, pk] = who, { gate, pool } = dep.core.deploy, mid = BigInt(dep.core.mandate.id);
const escAbi = parseAbi(['event Escalated(uint256 indexed mandateId, address indexed account, uint256 amountIn, uint256 amountOut)']); // not in lib's gateAbi
const resultAbi = parseAbi(['event TxExecutionResult(uint256 indexed txId, bytes result)']); // Bloxchain records the inner revert here
const errAbi = parseAbi(['error NotEnrolled()', 'error NoConsent()', 'error SuspendedSeat()', 'error ZeroAmount()', 'error Expired()', 'error OverCeiling()', 'error MinOutNotMet(uint256 out, uint256 minOut)']);
const why = (data) => { try { return decodeErrorResult({ abi: errAbi, data }).errorName; } catch { return data; } };
const f = fn(gateAbi, 'swapEscalated', [1n, true, 1n, 1n, 1n]);

if (!approving) {
  const agent = clients(env.SEPOLIA_RPC_URL, pk), zeroForOne = a1 === 'true', amountIn = BigInt(a2);
  const minOut = minOutFrom(await quote(pub, { poolKey: pool, zeroForOne, amountIn }), 50);
  const deadline = (await pub.getBlock()).timestamp + 3600n;
  const r = await requestTimeLock(agent, account, { target: gate, selector: f.selector, params: encodeParams(gateAbi, 'swapEscalated', [mid, zeroForOne, amountIn, minOut, deadline]), operationType: opType(f.op), gasLimit: 3_000_000n });
  const fee = (await pub.getTransactionReceipt({ hash: r.hash })).effectiveGasPrice * r.gasUsed;
  log(`ESCALATION REQUESTED ${name}: swapEscalated ${amountIn} (zeroForOne ${zeroForOne}, minOut ${minOut}) txId ${r.txId}`, `AGENT ${name}`, r.hash);
  console.log(`txId ${r.txId}  releaseTime ${r.releaseTime}  gas ${r.gasUsed}  agent paid ${fee} wei\nnothing executed. Approve: scripts/escalate.js ${name} --approve ${r.txId}`);
} else {
  const txId = BigInt(a1), g = new GuardController(pub, null, account);
  // show the Owner exactly what the signature executes, and refuse anything but a pending swapEscalated on the gate
  const rec = await g.getTransaction(txId, relayer.address);
  if (txStatusName(rec.status) !== 'PENDING' || rec.params.target.toLowerCase() !== gate.toLowerCase() || rec.params.executionSelector.toLowerCase() !== f.selector.toLowerCase())
    throw new Error(`txId ${txId} is not a pending swapEscalated on the gate (${txStatusName(rec.status)} ${rec.params.target} ${rec.params.executionSelector})`);
  const [, zfo, amt, minOut, dl] = decodeAbiParameters(gateAbi.find((x) => x.name === 'swapEscalated').inputs, rec.params.executionParams);
  console.log(`${cancelling ? 'cancelling' : 'approving'} ${name} txId ${txId}: swapEscalated zeroForOne ${zfo} amountIn ${amt} minOut ${minOut} deadline ${dl}`);
  if (cancelling) {
    const { hash, gasUsed } = await broadcastMetaCancel(relayer, account, await signMetaCancel(principal, account, txId));
    const status = txStatusName((await g.getTransaction(txId, relayer.address)).status);
    log(`ESCALATION CANCELLED (Owner-signed meta-cancel) ${name} txId ${txId}: ${status}`, 'RELAYER → account', hash);
    console.log(`status ${status}  gas ${gasUsed}`);
    process.exit(status === 'CANCELLED' ? 0 : 1);
  }
  const signed = await signMetaApprove(principal, account, txId);
  const { hash, gasUsed, receipt } = await broadcastMetaApprove(relayer, account, signed);
  const tx = await g.getTransaction(txId, relayer.address), status = txStatusName(tx.status);
  log(`ESCALATION APPROVED (Owner-signed meta-approve) ${name} txId ${txId}: ${status}`, 'RELAYER → account → gate', hash);
  const esc = parseEventLogs({ abi: escAbi, logs: receipt.logs.filter((l) => l.address.toLowerCase() === gate.toLowerCase()) }).find((e) => e.eventName === 'Escalated');
  const res = parseEventLogs({ abi: resultAbi, logs: receipt.logs.filter((l) => l.address.toLowerCase() === account.toLowerCase()) })[0];
  console.log(`status ${status}  gas ${gasUsed}  Escalated ${esc ? `in ${esc.args.amountIn} out ${esc.args.amountOut}` : `NOT emitted (${res ? why(res.args.result) : 'no result'})`}`);
  if (status !== 'COMPLETED' || !esc) process.exit(1);
}
