// Bloxchain account helpers. SDK 2.0.2 where it works, viem where it does not.
import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, encodeFunctionData, http, keccak256, toBytes, toFunctionSelector } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import {
  BasicFactory, GuardController, RuntimeRBAC, MetaTransactionSigner, MetaTransactionBuilder,
  TxAction, createBitmapFromActions, resolveOfficialNetwork, getOfficialBasicMint, basicFactorySendGasLimit,
  GuardConfigActionType, RoleConfigActionType, encodeRegisterFunction, encodeAddTargetToWhitelist,
  encodeCreateRole, encodeAddWallet, encodeRemoveFunctionFromRole, encodeUnregisterFunction, encodeAddFunctionToRole, guardConfigBatchExecutionParams,
  roleConfigBatchExecutionParams, txIdFromReceipt, GUARD_CONTROLLER_FUNCTION_SELECTORS as GCS, GUARD_CONTROLLER_OPERATION_TYPES,
  RUNTIME_RBAC_FUNCTION_SELECTORS as RRS, RUNTIME_RBAC_OPERATION_TYPES, waitForTransactionAndAssertInner,
} from '@bloxchain/sdk';

const ADDRESSES_JSON = new URL('../node_modules/@bloxchain/contracts/official-deployed-addresses.json', import.meta.url);
/** keccak256(roleName): custom role hash (BaseStateMachine.sol:648) */
export const roleHash = (name) => keccak256(toBytes(name));
export const AGENT_ROLE = roleHash('AGENT');
export const BROADCASTER_ROLE = roleHash('BROADCASTER_ROLE');
// Explicit send gas: the inner call's failure is caught, so eth_estimateGas under-provisions it (inner OOG -> FAILED).
const SEND_GAS = 60_000_000n; // 15M OOG-ed a 6-function register batch (~1.2M gas per registered selector)
const { SIGN_META_REQUEST_AND_APPROVE: SIGN, EXECUTE_META_REQUEST_AND_APPROVE: EXEC } = TxAction;

/** @param {string} rpcUrl @param {`0x${string}`} [pk] */
export function clients(rpcUrl, pk, chain = sepolia) {
  const transport = http(rpcUrl, { timeout: 30_000 }); // a fork executes a tx inside eth_sendRawTransaction, fetching cold state upstream: 10 s default is too short
  const publicClient = createPublicClient({ chain, transport });
  const account = pk && privateKeyToAccount(pk);
  return { publicClient, walletClient: account && createWalletClient({ chain, transport, account }), address: account?.address, chain };
}

/** Official factory address + send gas limit, read from the JSON (never hard-coded). */
export function officialMint(chainId = sepolia.id) {
  const net = resolveOfficialNetwork(JSON.parse(readFileSync(ADDRESSES_JSON, 'utf8')), chainId);
  return { ...getOfficialBasicMint(net), gas: basicFactorySendGasLimit(net) };
}

/** Mint a BasicAccount via the official factory; Principal must be the sender (RestrictedOwner). */
export async function mintAccount(principal, { broadcaster, recovery, timeLockPeriodSec = 86400n }) {
  const { factory, gas } = officialMint(principal.chain.id);
  const f = new BasicFactory(principal.publicClient, principal.walletClient, factory, principal.chain, gas);
  const { hash } = await f.cloneBlox({ initialOwner: principal.address, broadcaster, recovery, timeLockPeriodSec }, { from: principal.address });
  const receipt = await principal.publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`mint reverted ${hash}`);
  const account = f.cloneAddressFromReceipt(receipt); // BloxCloned event
  if (!account) throw new Error('BloxCloned not found');
  return { account, hash, gasUsed: receipt.gasUsed };
}

/**
 * Owner signs a config batch meta-tx, broadcaster submits it. kind: 'guard' | 'role'.
 * Waits for the mined receipt and asserts the inner outcome.
 */
export async function ownerBatch(owner, relayer, account, kind, actions) {
  const guard = kind === 'guard';
  const { publicClient, chain } = owner;
  const executionParams = guard
    ? guardConfigBatchExecutionParams(publicClient, account, actions)
    : roleConfigBatchExecutionParams(publicClient, account, actions);
  const handlerSelector = guard ? GCS.GUARD_CONFIG_BATCH_META_SELECTOR : RRS.ROLE_CONFIG_BATCH_META_SELECTOR;
  const signed = await signMeta(owner, account, {
    requester: owner.address, target: account, gasLimit: 0n,
    operationType: guard ? GUARD_CONTROLLER_OPERATION_TYPES.CONTROLLER_CONFIG_BATCH : RUNTIME_RBAC_OPERATION_TYPES.ROLE_CONFIG_BATCH,
    executionSelector: guard ? GCS.GUARD_CONFIG_BATCH_EXECUTE_SELECTOR : RRS.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR,
    executionParams, handlerSelector,
  });
  const C = guard ? GuardController : RuntimeRBAC;
  const c = new C(publicClient, relayer.walletClient, account, chain);
  const { hash } = await (guard ? c.guardConfigBatchRequestAndApprove : c.roleConfigBatchRequestAndApprove).call(c, signed, { from: relayer.address, gas: SEND_GAS });
  const receipt = await waitForTransactionAndAssertInner(publicClient, hash, { address: account });
  return { hash, gasUsed: receipt.gasUsed };
}

/** Build + EIP-712 sign a request-and-approve meta-tx with `signer`'s wallet. */
async function signMeta(signer, account, { requester, target, value = 0n, gasLimit, operationType, executionSelector, executionParams, handlerSelector }) {
  const { publicClient, chain } = signer;
  const txParams = MetaTransactionBuilder.createTxParams(requester, target, value, gasLimit, operationType, executionSelector, executionParams);
  const deadline = (await publicClient.getBlock()).timestamp + 3600n; // ABSOLUTE ts (SDK builder does not add now)
  const metaTxParams = MetaTransactionBuilder.createMetaTxParams(account, handlerSelector, SIGN, deadline, 0n, signer.address, BigInt(chain.id));
  const s = new MetaTransactionSigner(publicClient, signer.walletClient, account, chain);
  return s.signMetaTransactionWithWallet(await s.createUnsignedMetaTransactionForNew(txParams, metaTxParams));
}

const PING_SIG = 'ping()';
export const pingSelector = toFunctionSelector(PING_SIG);
export const pingOpType = keccak256(toBytes('PING'));
export const OWNER_ROLE = roleHash('OWNER_ROLE');
export const opType = (name) => keccak256(toBytes(name));
export { TxAction, GCS };

/**
 * Step 1 (guard batch): register functions then allowlist targets. Must be mined before grants.
 * fns: [{ sig (canonical), op (operation name), actions: TxAction[] }]; allow: [{ selector, target }]
 */
export function registerFunctions(owner, relayer, account, fns, allow) {
  const c = owner.publicClient;
  return ownerBatch(owner, relayer, account, 'guard', [
    ...fns.map((f) => ({ actionType: GuardConfigActionType.REGISTER_FUNCTION, data: encodeRegisterFunction(c, account, f.sig, f.op, f.actions) })),
    ...allow.map((a) => ({ actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST, data: encodeAddTargetToWhitelist(c, account, a.selector, a.target) })),
  ]);
}

/**
 * Step 2 (role batch): optional custom role (1 wallet) + grants [{ role, selector, actions: TxAction[] }].
 * Sign and execute actions must be in separate grants (ConflictingMetaTxPermissions).
 */
export function grantRoles(owner, relayer, account, { createRole, grants }) {
  const c = owner.publicClient;
  return ownerBatch(owner, relayer, account, 'role', [
    ...(createRole ? [
      { actionType: RoleConfigActionType.CREATE_ROLE, data: encodeCreateRole(c, account, createRole.name, 1n) },
      { actionType: RoleConfigActionType.ADD_WALLET, data: encodeAddWallet(c, account, roleHash(createRole.name), createRole.wallet) },
    ] : []),
    ...grants.map((g) => ({
      actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE,
      data: encodeAddFunctionToRole(c, account, g.role, { functionSelector: g.selector, grantedActionsBitmap: createBitmapFromActions(g.actions) }),
    })),
  ]);
}

export const registerPing = (owner, relayer, account, ping) =>
  registerFunctions(owner, relayer, account, [{ sig: PING_SIG, op: 'PING', actions: [SIGN, EXEC] }], [{ selector: pingSelector, target: ping }]);

export const grantAgent = (owner, relayer, account, agent) =>
  grantRoles(owner, relayer, account, {
    createRole: { name: 'AGENT', wallet: agent },
    grants: [
      { role: AGENT_ROLE, selector: pingSelector, actions: [SIGN] },
      { role: AGENT_ROLE, selector: GCS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, actions: [SIGN] },
      { role: BROADCASTER_ROLE, selector: pingSelector, actions: [EXEC] },
    ],
  });

/**
 * Fork/proposed wiring: let the Owner cancel a function's pending time-lock txs (SIGN_META_CANCEL) and the BROADCASTER relay it (EXECUTE_META_CANCEL).
 * The schema's action set is fixed at registration, so this removes the grants, unregisters, re-registers the function with cancel added, and re-grants (four Owner batches).
 * `f` = { selector, sig, op } of an already-wired function that the AGENT requests by time lock and the Owner approves by meta-tx.
 */
export async function enableMetaCancel(owner, relayer, account, f) {
  const c = owner.publicClient, A = { REQ: TxAction.EXECUTE_TIME_DELAY_REQUEST, SA: TxAction.SIGN_META_APPROVE, EA: TxAction.EXECUTE_META_APPROVE, SC: TxAction.SIGN_META_CANCEL, EC: TxAction.EXECUTE_META_CANCEL };
  const removed = await ownerBatch(owner, relayer, account, 'role', [AGENT_ROLE, OWNER_ROLE, BROADCASTER_ROLE].map((r) => ({ actionType: RoleConfigActionType.REMOVE_FUNCTION_FROM_ROLE, data: encodeRemoveFunctionFromRole(c, account, r, f.selector) })));
  const unregistered = await ownerBatch(owner, relayer, account, 'guard', [{ actionType: GuardConfigActionType.UNREGISTER_FUNCTION, data: encodeUnregisterFunction(c, account, f.selector, true) }]);
  const registered = await registerFunctions(owner, relayer, account, [{ sig: f.sig, op: f.op, actions: Object.values(A) }], []);
  const granted = await grantRoles(owner, relayer, account, { grants: [
    { role: AGENT_ROLE, selector: f.selector, actions: [A.REQ] }, { role: OWNER_ROLE, selector: f.selector, actions: [A.SA, A.SC] }, { role: BROADCASTER_ROLE, selector: f.selector, actions: [A.EA, A.EC] },
  ] });
  return { removed, unregistered, registered, granted }; // each { hash, gasUsed }
}

/** Time-delay path, called directly by `from` (wallet with EXECUTE_TIME_DELAY_REQUEST). Returns { hash, txId, releaseTime }. */
export async function requestTimeLock(from, account, { target, selector, params = '0x', operationType, gasLimit = 500000n }) {
  const g = new GuardController(from.publicClient, from.walletClient, account, from.chain);
  const { hash } = await g.executeWithTimeLock(target, 0n, selector, params, gasLimit, operationType, { from: from.address, gas: SEND_GAS });
  const receipt = await from.publicClient.waitForTransactionReceipt({ hash });
  const txId = txIdFromReceipt(receipt, { address: account });
  const tx = await g.getTransaction(txId, from.address);
  return { hash, txId, releaseTime: tx.releaseTime, gasUsed: receipt.gasUsed };
}

/** Direct approve of a pending time-lock tx (reverts BeforeReleaseTime if early). */
export async function approveTimeLock(from, account, txId) {
  const g = new GuardController(from.publicClient, from.walletClient, account, from.chain);
  const { hash } = await g.approveTimeLockExecution(txId, { from: from.address, gas: SEND_GAS });
  const receipt = await waitForTransactionAndAssertInner(from.publicClient, hash, { address: account });
  return { hash, gasUsed: receipt.gasUsed };
}

/** Signer signs a SIGN_META_APPROVE meta-tx for the existing pending `txId` (handler: approveTimeLockExecutionWithMetaTx). */
export async function signMetaApprove(signer, account, txId) {
  const { publicClient, chain } = signer;
  const deadline = (await publicClient.getBlock()).timestamp + 3600n; // ABSOLUTE ts, as signMeta
  const params = MetaTransactionBuilder.createMetaTxParams(account, GCS.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR, TxAction.SIGN_META_APPROVE, deadline, 0n, signer.address, BigInt(chain.id));
  const s = new MetaTransactionSigner(publicClient, signer.walletClient, account, chain);
  return s.signMetaTransactionWithWallet(await s.createUnsignedMetaTransactionForExisting(txId, params));
}

/** Broadcaster submits the signed meta-approve. Mines even if the inner call fails (tx status FAILED): caller reads the status. */
export async function broadcastMetaApprove(relayer, account, signed) {
  const g = new GuardController(relayer.publicClient, relayer.walletClient, account, relayer.chain);
  const { hash } = await g.approveTimeLockExecutionWithMetaTx(signed, { from: relayer.address, gas: SEND_GAS });
  const receipt = await relayer.publicClient.waitForTransactionReceipt({ hash });
  return { hash, gasUsed: receipt.gasUsed, receipt };
}

/** Signer signs a SIGN_META_CANCEL meta-tx for the existing pending `txId` (handler: cancelTimeLockExecutionWithMetaTx). */
export async function signMetaCancel(signer, account, txId) {
  const { publicClient, chain } = signer;
  const deadline = (await publicClient.getBlock()).timestamp + 3600n; // ABSOLUTE ts, as signMeta
  const params = MetaTransactionBuilder.createMetaTxParams(account, GCS.CANCEL_TIMELOCK_EXECUTION_META_SELECTOR, TxAction.SIGN_META_CANCEL, deadline, 0n, signer.address, BigInt(chain.id));
  const s = new MetaTransactionSigner(publicClient, signer.walletClient, account, chain);
  return s.signMetaTransactionWithWallet(await s.createUnsignedMetaTransactionForExisting(txId, params));
}

/** Broadcaster submits the signed meta-cancel. Reverts if the account refuses (no inner call runs, so no FAILED record). */
export async function broadcastMetaCancel(relayer, account, signed) {
  const g = new GuardController(relayer.publicClient, relayer.walletClient, account, relayer.chain);
  const { hash } = await g.cancelTimeLockExecutionWithMetaTx(signed, { from: relayer.address, gas: SEND_GAS });
  const receipt = await relayer.publicClient.waitForTransactionReceipt({ hash });
  return { hash, gasUsed: receipt.gasUsed, receipt };
}

/** Agent side only: sign a call to `target.selector` through `account` (signer nonce read from chain). */
export const signAgentCall = (agent, account, { target, selector, params = '0x', operationType = pingOpType, gasLimit = 200000n }) =>
  signMeta(agent, account, {
    requester: agent.address, target, gasLimit, operationType, executionSelector: selector,
    executionParams: params, handlerSelector: GCS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR,
  });

/** Calldata for the broadcaster's requestAndApproveExecution(signed) on the account. */
export const requestAndApproveData = (account, signed) =>
  encodeFunctionData({ abi: new GuardController(null, null, account).abi, functionName: 'requestAndApproveExecution', args: [signed] });

export { SEND_GAS };

/**
 * Agent signs `selector` call on `target` through the account; relayer submits requestAndApproveExecution.
 * Throws on outer revert (simulation) or on inner failure (assertInnerSuccess).
 * simulationMode 'skip' mines a rejected call anyway, so the rejection has an on-chain tx hash (err.hash).
 */
export async function agentCall(agent, relayer, account, { simulationMode = 'strict', ...call }) {
  const signed = await signAgentCall(agent, account, call);
  const g = new GuardController(relayer.publicClient, relayer.walletClient, account, relayer.chain);
  const { hash } = await g.requestAndApproveExecution(signed, { from: relayer.address, gas: SEND_GAS, simulationMode });
  const mined = await relayer.publicClient.waitForTransactionReceipt({ hash });
  if (mined.status !== 'success') throw Object.assign(new Error(`account rejected the call on chain: ${hash}`), { hash });
  const receipt = await waitForTransactionAndAssertInner(relayer.publicClient, hash, { address: account });
  return { hash, gasUsed: receipt.gasUsed };
}

// --- JSON wire format for a signed MetaTransaction (browser <-> relayer/server.js) ---------------------------------
// Same shape as the SDK's MetaTransaction { txRecord{ txId, releaseTime, status, params{ requester, target, value, gasLimit,
// operationType, executionSelector, executionParams }, message, resultHash, payment{ recipient, nativeTokenAmount,
// erc20TokenAddress, erc20TokenAmount } }, params{ chainId, nonce, handlerContract, handlerSelector, action, deadline,
// maxGasPrice, signer }, message, signature, data }. Every bigint is a decimal string; status/action stay numbers.
const BIGINT_PATHS = [['txRecord', 'txId'], ['txRecord', 'releaseTime'], ['txRecord', 'params', 'value'], ['txRecord', 'params', 'gasLimit'],
  ['txRecord', 'payment', 'nativeTokenAmount'], ['txRecord', 'payment', 'erc20TokenAmount'], ['params', 'chainId'], ['params', 'nonce'],
  ['params', 'deadline'], ['params', 'maxGasPrice']];
/** SDK MetaTransaction -> JSON-safe object (bigints as decimal strings). */
export const serializeMeta = (signed) => JSON.parse(JSON.stringify(signed, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
/** JSON object -> SDK MetaTransaction (decimal strings back to bigint). Throws on a missing or non-numeric field. */
export function parseMeta(json) {
  const out = structuredClone(json);
  for (const path of BIGINT_PATHS) {
    const key = path.at(-1), holder = path.slice(0, -1).reduce((o, k) => o?.[k], out);
    if (!holder || !/^\d+$/.test(String(holder[key] ?? ''))) throw new Error(`meta-tx field ${path.join('.')} must be a decimal string`);
    holder[key] = BigInt(holder[key]);
  }
  return out;
}
