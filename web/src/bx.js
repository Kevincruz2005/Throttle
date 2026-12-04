// Browser side of the Owner's Bloxchain actions: the wallet signs, the laptop relayer (relayer/server.js) broadcasts.
import {
  BasicFactory, GuardConfigActionType, RoleConfigActionType, MetaTransactionBuilder, MetaTransactionSigner, TxAction,
  GUARD_CONTROLLER_FUNCTION_SELECTORS as GCS, GUARD_CONTROLLER_OPERATION_TYPES, RUNTIME_RBAC_FUNCTION_SELECTORS as RRS, RUNTIME_RBAC_OPERATION_TYPES,
  createBitmapFromActions, encodeAddFunctionToRole, encodeAddTargetToWhitelist, encodeAddWallet, encodeCreateRole, encodeRegisterFunction,
  guardConfigBatchExecutionParams, roleConfigBatchExecutionParams,
} from '@bloxchain/sdk';
import { roleHash, serializeMeta, signAgentCall } from '../../relayer/bloxchain.js';
import { encodeParams, fn, opType } from '../../relayer/wiring.js';

export const RELAYER_URL = import.meta.env.VITE_RELAYER_URL || 'http://127.0.0.1:8787';

/** POST an Owner-signed meta-tx; resolves { hash, gasUsed, receiptStatus, txStatus, error? } (see relayer/server.js header). */
export async function relay(account, signed, base = RELAYER_URL) {
  let r;
  try {
    r = await fetch(`${base}/v1/meta`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account, signed: serializeMeta(signed) }) });
  } catch { throw new Error(`relayer not reachable at ${base}: start relayer/server.js on the laptop (WEB_ORIGIN must include ${location.origin})`); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`relayer ${r.status}: ${j.error ?? 'no answer'}${j.errorName ? ` (${j.errorName})` : ''}`);
  return j;
}
export const relayerHealth = async (base = RELAYER_URL) => {
  try { return await (await fetch(`${base}/v1/health`)).json(); } catch { return null; }
};

/** Owner-signed `name(...args)` on `target` through Bloxchain `account` (request-and-approve meta-tx), broadcast by the relayer. */
export async function ownerCall(signer, account, { target, abi, name, args, gasLimit = 1_500_000n }) {
  const { selector, op } = fn(abi, name);
  return relay(account, await signAgentCall(signer, account, { target, selector, params: encodeParams(abi, name, args), operationType: opType(op), gasLimit }));
}

/** Owner signs a config batch (kind 'guard' | 'role') for `account` (same meta-tx as relayer/bloxchain.js ownerBatch); the relayer broadcasts it. */
async function signBatch(signer, account, kind, actions) {
  const { publicClient, chain } = signer, guard = kind === 'guard';
  const executionParams = (guard ? guardConfigBatchExecutionParams : roleConfigBatchExecutionParams)(publicClient, account, actions);
  const txParams = MetaTransactionBuilder.createTxParams(signer.address, account, 0n, 0n,
    guard ? GUARD_CONTROLLER_OPERATION_TYPES.CONTROLLER_CONFIG_BATCH : RUNTIME_RBAC_OPERATION_TYPES.ROLE_CONFIG_BATCH,
    guard ? GCS.GUARD_CONFIG_BATCH_EXECUTE_SELECTOR : RRS.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR, executionParams);
  const deadline = (await publicClient.getBlock()).timestamp + 3600n; // ABSOLUTE timestamp
  const metaParams = MetaTransactionBuilder.createMetaTxParams(account, guard ? GCS.GUARD_CONFIG_BATCH_META_SELECTOR : RRS.ROLE_CONFIG_BATCH_META_SELECTOR,
    TxAction.SIGN_META_REQUEST_AND_APPROVE, deadline, 0n, signer.address, BigInt(chain.id));
  const s = new MetaTransactionSigner(publicClient, signer.walletClient, account, chain);
  return s.signMetaTransactionWithWallet(await s.createUnsignedMetaTransactionForNew(txParams, metaParams));
}

/** Step 1 batch: register functions, then allowlist targets. fns: [{ sig, op, actions }]; allow: [{ selector, target }]. */
export const registerFunctions = (signer, account, fns, allow) => {
  const c = signer.publicClient;
  return signBatch(signer, account, 'guard', [
    ...fns.map((f) => ({ actionType: GuardConfigActionType.REGISTER_FUNCTION, data: encodeRegisterFunction(c, account, f.sig, f.op, f.actions) })),
    ...allow.map((a) => ({ actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST, data: encodeAddTargetToWhitelist(c, account, a.selector, a.target) })),
  ]);
};
/** Step 2 batch: optional custom role with one wallet, then grants [{ role, selector, actions }]. */
export const grantRoles = (signer, account, { createRole, grants }) => {
  const c = signer.publicClient;
  return signBatch(signer, account, 'role', [
    ...(createRole ? [
      { actionType: RoleConfigActionType.CREATE_ROLE, data: encodeCreateRole(c, account, createRole.name, 1n) },
      { actionType: RoleConfigActionType.ADD_WALLET, data: encodeAddWallet(c, account, roleHash(createRole.name), createRole.wallet) },
    ] : []),
    ...grants.map((g) => ({ actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE,
      data: encodeAddFunctionToRole(c, account, g.role, { functionSelector: g.selector, grantedActionsBitmap: createBitmapFromActions(g.actions) }) })),
  ]);
};

/** Mint a BasicAccount from the official factory with the wallet as owner (a direct wallet tx); the relayer becomes its broadcaster. */
export async function mintAccount(signer, cfg, { broadcaster, recovery, timeLockPeriodSec = 86400n }) {
  const f = new BasicFactory(signer.publicClient, signer.walletClient, cfg.factory, signer.chain, BigInt(cfg.factoryGas));
  const { hash } = await f.cloneBlox({ initialOwner: signer.address, broadcaster, recovery, timeLockPeriodSec }, { from: signer.address });
  const receipt = await signer.publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw Object.assign(new Error('mint reverted'), { hash });
  const account = f.cloneAddressFromReceipt(receipt);
  if (!account) throw new Error('BloxCloned event not found');
  return { account, hash, gasUsed: receipt.gasUsed };
}
export { roleHash, opType };
