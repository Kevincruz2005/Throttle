// External-agent swap intents: the UNSIGNED Bloxchain meta-tx for gate.swap (what relayer/bloxchain.js signAgentCall signs,
// minus the wallet) and the checks the relayer runs on the signed one. Used by mcp/server.js and relayer/server.js.
import { hashTypedData, recoverAddress, decodeFunctionData } from 'viem';
import { MetaTransactionBuilder, MetaTransactionSigner, TxAction, buildMetaTxTypedData, resolveProtocolVersion, META_TX_TYPES } from '@bloxchain/sdk';
import { GCS, serializeMeta } from './bloxchain.js';
import { swapCall, swapAbi } from './outbox.js';

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const jsonSafe = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x)));

/** @returns {{ intent, typedData, digest }} intent = opaque JSON to send back with the signature; typedData = what the agent's wallet signs. */
export async function buildSwapIntent(pub, { gate, account, agent, swap }) {
  const call = swapCall(gate, swap);
  const chainId = BigInt(await pub.getChainId());
  const txParams = MetaTransactionBuilder.createTxParams(agent, call.target, 0n, call.gasLimit, call.operationType, call.selector, call.params);
  const metaParams = MetaTransactionBuilder.createMetaTxParams(account, GCS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, TxAction.SIGN_META_REQUEST_AND_APPROVE, BigInt(swap.deadline), 0n, agent, chainId);
  // no wallet: the contract only needs the agent as eth_call sender (role-gated read) to compute the signer's nonce and the digest
  const s = new MetaTransactionSigner(pub, { account: { address: agent } }, account, pub.chain);
  const unsigned = await s.createUnsignedMetaTransactionForNew(txParams, metaParams);
  const typedData = await s.buildTypedData(unsigned);
  const digest = hashTypedData({ domain: typedData.domain, types: META_TX_TYPES, primaryType: 'MetaTransaction', message: typedData.message });
  if (digest.toLowerCase() !== unsigned.message.toLowerCase()) throw new Error('local EIP-712 digest differs from the account digest');
  return {
    intent: { v: 1, account, agent, swap: { ...swap, mandateId: String(swap.mandateId), amountIn: String(swap.amountIn), minOut: String(swap.minOut), deadline: String(swap.deadline) }, meta: serializeMeta(unsigned) },
    typedData: jsonSafe(typedData), digest,
  };
}

/**
 * Relayer-side check of a signed swap meta-tx (`meta` parsed with parseMeta). Throws on any mismatch; returns { signer, swap }.
 * The digest is recomputed here from the fields, never taken from the client; the swap is decoded from what was signed.
 */
export async function verifySignedSwap(pub, { gate, account, meta, signature }) {
  const p = meta.txRecord.params, mp = meta.params, chainId = BigInt(await pub.getChainId());
  const bad = (m) => { throw new Error(m); };
  if (!same(p.target, gate)) bad('target is not the gate');
  if (!same(p.executionSelector, swapCall(gate, { mandateId: 0, zeroForOne: true, amountIn: 0, minOut: 0, deadline: 0 }).selector)) bad('call is not gate.swap');
  if (!same(p.requester, mp.signer)) bad('requester is not the signer');
  if (p.value !== 0n || meta.txRecord.payment.nativeTokenAmount !== 0n || meta.txRecord.payment.erc20TokenAmount !== 0n) bad('value/payment must be zero');
  if (!same(mp.handlerContract, account)) bad('handlerContract is not the account');
  if (!same(mp.handlerSelector, GCS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR) || Number(mp.action) !== TxAction.SIGN_META_REQUEST_AND_APPROVE) bad('not a request-and-approve meta-tx');
  if (mp.chainId !== chainId) bad('wrong chainId');
  const version = await resolveProtocolVersion(pub, account);
  const digest = hashTypedData({ ...buildMetaTxTypedData(meta, account, chainId, version), types: META_TX_TYPES });
  let recovered;
  try { recovered = await recoverAddress({ hash: digest, signature }); } catch { bad('malformed signature'); }
  if (!same(recovered, mp.signer)) bad(`signature recovers to ${recovered}, not the signer ${mp.signer}`);
  const [id, zeroForOne, amountIn, minOut, deadline] = decodeFunctionData({ abi: swapAbi, data: `${p.executionSelector}${p.executionParams.slice(2)}` }).args;
  return { signer: mp.signer, swap: { mandateId: String(id), zeroForOne, amountIn: String(amountIn), minOut: String(minOut), deadline: String(deadline) } };
}
