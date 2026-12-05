// Key-compromise drill: steady's agent signing key leaks. The Owner rotates the AGENT wallet on steady's BasicAccount in ONE
// owner-signed role batch (relayed by the RELAYER); the old key is then refused on chain, the new key fills, and the account's
// gate seats (keyed by account, not key) are untouched. Then the ENS addr and the ERC-8004 agentWallet follow the new wallet.
//   node --env-file=.env scripts/key-drill.js      (live only after the human gate; resumable; run on an anvil fork first)
// Env: NEW_AGENT_PK (generated outside this script, never printed), AGENT_STEADY_OLD_PK (optional: the leaked key once
// AGENT_STEADY_PK already holds the new one; default AGENT_STEADY_PK). Overrides: SEPOLIA_RPC_URL, DEPLOYMENTS_PATH, TX_LOG_PATH.
// Steps: keyDrill_rotate, keyDrill_oldRejected, keyDrill_newFilled, keyDrill_ens, keyDrill_8004.
import { keccak256, parseAbi, toBytes } from 'viem';
import { getEnsAddress } from 'viem/actions';
import { RuntimeRBAC, RoleConfigActionType as R, encodeRevokeWallet, encodeAddWallet, explainError } from '@bloxchain/sdk';
import { ownerBatch, clients, signAgentCall, requestAndApproveData, AGENT_ROLE } from '../relayer/bloxchain.js';
import { openOutbox, enqueue, drain, policyOf, swapCall } from '../relayer/outbox.js';
import { quote, minOutFrom } from '../agent/quote.js';
import { env, principal, relayer, pub, dep, step, log, gateAbi, erc20Abi } from './lib.js';

if (!env.NEW_AGENT_PK) { console.error('NEW_AGENT_PK is not set: generate the new agent key outside this script, add it to .env, then rerun'); process.exit(1); }
const oldKey = clients(env.SEPOLIA_RPC_URL, env.AGENT_STEADY_OLD_PK ?? env.AGENT_STEADY_PK), newKey = clients(env.SEPOLIA_RPC_URL, env.NEW_AGENT_PK);
if (oldKey.address === newKey.address) { console.error('NEW_AGENT_PK is the old key: set AGENT_STEADY_OLD_PK to the leaked key'); process.exit(1); }

const acct = dep.spike.account.address, { gate, tUSD, tWETH, pool } = dep.core.deploy;
const mids = [dep.core.mandate.id, dep.core.mandate2.id, dep.core.router_mandate.id].map(BigInt);
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const rbac = new RuntimeRBAC(pub, undefined, acct, pub.chain);
rbac.setReadSender(relayer.address); // role-gated reads; the relayer holds BROADCASTER_ROLE
const holders = () => rbac.getAuthorizedWallets(AGENT_ROLE);
const isAgent = (w) => rbac.hasRole(AGENT_ROLE, w);
const seats = async () => Object.fromEntries(await Promise.all(mids.map(async (id) => {
  const s = await pub.readContract({ address: gate, abi: gateAbi, functionName: 'seatOf', args: [id, acct] });
  return [id, { W: s.W, S: s.S, fills: s.fills, active: s.active, suspended: s.suspended }];
})));
const show = (x) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? String(v) : v));
const balances = () => Promise.all([tUSD, tWETH].map((t) => pub.readContract({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [acct] })));

/** One gate.swap of 2 tUSD on mandate 1, signed by `signer` and relayed exactly like agent/run.js does (outbox, explicit gas, no simulation). */
async function fleetSwap(signer) {
  const amountIn = 2_000_000n, { timestamp } = await pub.getBlock();
  const minOut = minOutFrom(await quote(pub, { poolKey: pool, zeroForOne: true, amountIn }), 50);
  const m = await pub.readContract({ address: gate, abi: gateAbi, functionName: 'mandateOf', args: [mids[0]] });
  const db = openOutbox(); // in memory: this drill's intent only
  enqueue(db, { mandateId: String(mids[0]), account: acct, zeroForOne: true, amountIn: String(amountIn), minOut: String(minOut), deadline: String(timestamp + 300n) }, policyOf(m));
  const { rows } = await drain(db, { relayer, sign: (i) => signAgentCall(signer, i.account, swapCall(gate, i)) });
  return rows[0];
}

// 1. rotate: REVOKE the old wallet, then ADD the new one (the AGENT role was created with maxWallets 1) --------------
await step('keyDrill_rotate', async () => {
  const before = await seats(), [, , maxWallets] = await rbac.getRole(AGENT_ROLE), was = await holders(); // [roleName, hash, maxWallets, walletCount, isProtected]
  if (!was.some((w) => same(w, oldKey.address))) throw new Error('the old wallet does not hold AGENT: nothing to rotate');
  console.log(`AGENT role: maxWallets ${maxWallets}, holders ${was.join(', ')}`);
  const { hash, gasUsed } = await ownerBatch(principal, relayer, acct, 'role', [
    { actionType: R.REVOKE_WALLET, data: encodeRevokeWallet(pub, acct, AGENT_ROLE, oldKey.address) },
    { actionType: R.ADD_WALLET, data: encodeAddWallet(pub, acct, AGENT_ROLE, newKey.address) },
  ]);
  const now = await holders(), after = await seats();
  if (now.length !== 1 || !same(now[0], newKey.address) || await isAgent(oldKey.address) || !(await isAgent(newKey.address))) throw new Error(`AGENT holders after rotation: ${now}`);
  if (show(after) !== show(before)) throw new Error(`seats changed by the rotation: ${show(before)} -> ${show(after)}`);
  log(`KEY DRILL: rotate steady's AGENT wallet ${oldKey.address} → ${newKey.address} (one owner-signed role batch: REVOKE_WALLET, ADD_WALLET); seats on mandates ${mids.join(', ')} unchanged`, 'RELAYER → account', hash);
  console.log('seats (before = after rotation)', show(after));
  return { tx: hash, gasUsed, oldWallet: oldKey.address, newWallet: newKey.address, maxWallets, seats: after };
});

// 2. the leaked key signs an in-window swap like the fleet does; the relayer broadcasts it; the account refuses it on chain
await step('keyDrill_oldRejected', async () => {
  const [b0, s0] = [await balances(), await seats()];
  const row = await fleetSwap(oldKey);
  if (row.status !== 'failed' || !row.tx_hash) throw new Error(`old key: expected an on-chain rejection, got ${row.status} ${show(row.payload.outcome)}`);
  const r = await pub.getTransactionReceipt({ hash: row.tx_hash });
  let reason = 'unknown';
  try { await pub.call({ account: relayer.address, to: acct, data: requestAndApproveData(acct, row.payload.signed), blockNumber: r.blockNumber }); }
  catch (e) { reason = explainError(e)?.errorName ?? e.shortMessage; }
  const [b1, s1] = [await balances(), await seats()];
  if (r.status !== 'reverted' || show(b1) !== show(b0) || show(s1) !== show(s0)) throw new Error(`old key: receipt ${r.status}, balances ${b0} -> ${b1}`);
  log(`KEY DRILL: leaked key ${oldKey.address} signs gate.swap(2 tUSD, mandate ${mids[0]}); relayed, mined and REVERTED (${reason}); no funds moved`, 'RELAYER → account', row.tx_hash);
  return { tx: row.tx_hash, gasUsed: r.gasUsed, reason, balances: b1 };
});

// 3. the new key fills; the seats keep their state except mandate 1's fill --------------------------------------------
await step('keyDrill_newFilled', async () => {
  const before = await seats();
  const row = await fleetSwap(newKey);
  const out = row.payload.outcome;
  if (row.status !== 'done' || out.event !== 'Filled') throw new Error(`new key: expected Filled, got ${row.status} ${show(out)}`);
  const after = await seats(), [m1, ...rest] = mids;
  if (after[m1].fills !== before[m1].fills + 1) throw new Error('mandate 1 fills did not grow by one');
  for (const id of rest) if (show(after[id]) !== show(before[id])) throw new Error(`mandate ${id} seat changed`);
  const r = await pub.getTransactionReceipt({ hash: row.tx_hash });
  log(`KEY DRILL: new key ${newKey.address} signs gate.swap(2 tUSD, mandate ${m1}) → Filled (out ${out.amountOut}); seat fills ${before[m1].fills} → ${after[m1].fills}`, 'RELAYER → account → gate', row.tx_hash);
  console.log('seats before fill', show(before), '\nseats after fill ', show(after));
  return { tx: row.tx_hash, gasUsed: r.gasUsed, amountOut: out.amountOut, seatsBefore: before, seatsAfter: after };
});

const send = async (req) => {
  const { request } = await pub.simulateContract({ account: principal.walletClient.account, ...req });
  const hash = await principal.walletClient.writeContract(request);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${req.functionName} reverted: ${hash}`);
  return { hash, gasUsed: r.gasUsed };
};
const name = `steady.${dep.ens.name}`, UR = dep.ens.ensv2.UniversalResolver;

// 4. ENS: steady's binding keeps mandate + account, agentWallet (the addr record) → new wallet (parent owner only) ----
await step('keyDrill_ens', async () => {
  const resolver = dep.core.ensResolver.address;
  const abi = parseAbi(['function bindings(bytes32) view returns (uint256 mandateId, address account, address agentWallet)', 'function setBinding(string label, uint256 mandateId, address account, address agentWallet)']);
  const [mandateId, account] = await pub.readContract({ address: resolver, abi, functionName: 'bindings', args: [keccak256(toBytes('steady'))] });
  if (!same(account, acct)) throw new Error(`steady is bound to ${account}, not ${acct}`);
  const { hash, gasUsed } = await send({ address: resolver, abi, functionName: 'setBinding', args: ['steady', mandateId, account, newKey.address] });
  const addr = await getEnsAddress(pub, { name, universalResolverAddress: UR });
  if (!same(addr, newKey.address)) throw new Error(`${name} resolves to ${addr}`);
  log(`KEY DRILL: ${name} addr → ${newKey.address} (setBinding, mandate ${mandateId}, account unchanged)`, 'PRINCIPAL → ThrottleResolver', hash);
  return { tx: hash, gasUsed, addr };
});

// 5. ERC-8004: the Owner sets agentWallet; only the NEW wallet signs (EIP-712), the old key is not needed ---------------
await step('keyDrill_8004', async () => {
  const REG = '0x8004A818BFB912233c491871b3d84c89A494BD9e', agentId = BigInt(dep.core.erc8004_steady.agentId);
  const abi = parseAbi(['function getAgentWallet(uint256) view returns (address)', 'function setAgentWallet(uint256 agentId, address newWallet, uint256 deadline, bytes signature)']);
  const deadline = (await pub.getBlock()).timestamp + 240n; // the registry caps it at 5 min
  const signature = await newKey.walletClient.account.signTypedData({
    domain: { name: 'ERC8004IdentityRegistry', version: '1', chainId: 11155111, verifyingContract: REG },
    types: { AgentWalletSet: [{ name: 'agentId', type: 'uint256' }, { name: 'newWallet', type: 'address' }, { name: 'owner', type: 'address' }, { name: 'deadline', type: 'uint256' }] },
    primaryType: 'AgentWalletSet', message: { agentId, newWallet: newKey.address, owner: principal.address, deadline },
  });
  const { hash, gasUsed } = await send({ address: REG, abi, functionName: 'setAgentWallet', args: [agentId, newKey.address, deadline, signature] });
  const w = await pub.readContract({ address: REG, abi, functionName: 'getAgentWallet', args: [agentId] });
  if (!same(w, newKey.address)) throw new Error(`agentWallet is ${w}`);
  log(`KEY DRILL: ERC-8004 agentId ${agentId} agentWallet → ${newKey.address} (signed by the new wallet)`, 'PRINCIPAL → IdentityRegistry', hash);
  return { tx: hash, gasUsed, agentWallet: w };
});
console.log(`key drill done: steady ${acct} AGENT = ${(await holders()).join(', ')}; ${name} addr = ${await getEnsAddress(pub, { name, universalResolverAddress: UR })}`);
