// M3 setup (BUILD.md §6, §8 M3): deployment record, admin account, mandate, agent wiring, enroll, start the 24 h ceiling raise.
//   node --env-file=.env scripts/setup-mandate.js      (live only after the human gate)
// Resumable: finished steps live in deployments JSON under `m3`. Overrides: DEPLOYMENTS_PATH, TX_LOG_PATH, BROADCAST_JSON, SEPOLIA_RPC_URL.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, keccak256, maxUint256, parseEventLogs } from 'viem';
import { TxAction as T } from '@bloxchain/sdk';
import { mintAccount, registerFunctions, grantRoles, agentCall, requestTimeLock, OWNER_ROLE, AGENT_ROLE, BROADCASTER_ROLE, GCS } from '../relayer/bloxchain.js';
import { env, principal, relayer, agent, pub, dep, step, log, gateAbi, erc20Abi, fn, encodeParams, opType } from './m3-lib.js';

const BROADCAST = env.BROADCAST_JSON ?? fileURLToPath(new URL('../contracts/broadcast/Deploy.s.sol/11155111/run-latest.json', import.meta.url));
const SIGN = T.SIGN_META_REQUEST_AND_APPROVE, EXEC = T.EXECUTE_META_REQUEST_AND_APPROVE;
const U = (n) => BigInt(n) * 10n ** 6n; // tUSD base units

// 1. record the forge deployment (addresses from the broadcast file) -------------------------------------------------
const d = await step('deploy', async () => {
  const b = JSON.parse(readFileSync(BROADCAST, 'utf8'));
  if (b.receipts.some((r) => r.status !== '0x1')) throw new Error('a deploy tx failed');
  const by = (n) => b.transactions.filter((t) => t.contractName === n);
  const [gate] = by('ThrottleGate'), [hook] = by('ThrottleHook');
  const tokens = {};
  for (const t of by('TestToken')) tokens[await pub.readContract({ address: t.contractAddress, abi: erc20Abi, functionName: 'symbol' })] = t;
  if (!gate || !hook || !tokens.tUSD || !tokens.tWETH) throw new Error('broadcast file is missing a deployment');
  if (BigInt(tokens.tUSD.contractAddress) >= BigInt(tokens.tWETH.contractAddress)) throw new Error('tUSD must be currency0');
  const pool = { currency0: tokens.tUSD.contractAddress, currency1: tokens.tWETH.contractAddress, fee: 3000, tickSpacing: 60, hooks: hook.contractAddress };
  const poolId = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }], Object.values(pool)));
  const label = (t) => ({ tUSD: 'tUSD (TEST TOKEN)', tWETH: 'tWETH (TEST TOKEN)' }[Object.keys(tokens).find((k) => tokens[k] === t)] ?? t.contractName);
  for (const t of b.transactions) {
    const h = t.hash;
    const what = t.transactionType.startsWith('CREATE') ? `deploy ${label(t)} ${t.contractAddress}` : t.function?.startsWith('initialize') ? 'initialize pool (team-seeded)' : t.function?.startsWith('modifyLiquidity') ? 'add team-seeded full-range liquidity' : `${t.contractName ?? 'call'} ${t.function?.split('(')[0]}`;
    log(what, 'PRINCIPAL', h);
  }
  return { gate: gate.contractAddress, hook: hook.contractAddress, tUSD: tokens.tUSD.contractAddress, tWETH: tokens.tWETH.contractAddress, pool, poolId,
    gasUsed: b.receipts.reduce((a, r) => a + BigInt(r.gasUsed), 0n), txs: b.transactions.map((t) => t.hash) };
});
const gate = d.gate;
const steadyAcct = dep.spike.account.address;

// 2. admin BasicAccount ---------------------------------------------------------------------------------------------
const admin = (await step('admin', async () => {
  const m = await mintAccount(principal, { broadcaster: relayer.address, recovery: env.RECOVERY_ADDR });
  log(`mint ADMIN BasicAccount ${m.account}`, 'PRINCIPAL → official BasicFactory', m.hash);
  return { address: m.account, tx: m.hash, gasUsed: m.gasUsed };
})).address;

// 3. admin: register + grants ---------------------------------------------------------------------------------------
const mandateStruct = { admin: admin, pool: d.pool, targetBps0: 6000, budget: U(20), maxImpactBps: 50, devBps: 100, floor: U(50), ceiling: U(1000), step: U(25), epoch: 600, decayBps: 500, strikesMax: 3, capacityUsed: 0n };
const F = {
  createMandate: fn(gateAbi, 'createMandate', [mandateStruct]),
  enroll: fn(gateAbi, 'enroll', [1n, admin]), pause: fn(gateAbi, 'pause', [1n, admin]), reinstate: fn(gateAbi, 'reinstate', [1n, admin]),
  setAcceptFrom: fn(gateAbi, 'setAcceptFrom', [1n, 1n, true]), setCeiling: fn(gateAbi, 'setCeiling', [1n, 1n]),
  swap: fn(gateAbi, 'swap', [1n, true, 1n, 1n, 1n]), swapEscalated: fn(gateAbi, 'swapEscalated', [1n, true, 1n, 1n, 1n]),
  setConsent: fn(gateAbi, 'setConsent', [1n, true]),
  approve: fn(erc20Abi, 'approve', [gate, 1n]),
};
const metaFns = ['createMandate', 'enroll', 'pause', 'reinstate', 'setAcceptFrom'];
const reg = (n, actions) => ({ ...F[n], actions });
await step('adminRegister', async () => {
  const { hash, gasUsed } = await registerFunctions(principal, relayer, admin,
    [...metaFns.map((n) => reg(n, [SIGN, EXEC])), reg('setCeiling', [T.EXECUTE_TIME_DELAY_REQUEST, T.EXECUTE_TIME_DELAY_APPROVE])],
    [...metaFns, 'setCeiling'].map((n) => ({ selector: F[n].selector, target: gate })));
  log('ADMIN: register createMandate/enroll/pause/reinstate/setAcceptFrom (meta) and setCeiling (time-lock only) + allowlist gate', 'RELAYER → admin account', hash);
  return { tx: hash, gasUsed };
});
await step('adminGrant', async () => {
  const { hash, gasUsed } = await grantRoles(principal, relayer, admin, { grants: [
    ...metaFns.flatMap((n) => [{ role: OWNER_ROLE, selector: F[n].selector, actions: [SIGN] }, { role: BROADCASTER_ROLE, selector: F[n].selector, actions: [EXEC] }]),
    { role: OWNER_ROLE, selector: F.setCeiling.selector, actions: [T.EXECUTE_TIME_DELAY_REQUEST, T.EXECUTE_TIME_DELAY_APPROVE] },
  ] });
  log('ADMIN: grants (OWNER sign meta fns; BROADCASTER exec; OWNER time-lock request+approve on setCeiling only)', 'RELAYER → admin account', hash);
  return { tx: hash, gasUsed };
});

// 4. createMandate by owner-signed meta-tx from the admin account ---------------------------------------------------
const ownerCall = (acct, target, name, args, gasLimit = 1_500_000n) =>
  agentCall(principal, relayer, acct, { target, selector: F[name].selector, params: encodeParams(name.match(/^(approve)$/) ? erc20Abi : gateAbi, name, args), operationType: opType(F[name].op), gasLimit });
const mid = BigInt((await step('mandate', async () => {
  const { hash, gasUsed } = await ownerCall(admin, gate, 'createMandate', [mandateStruct]);
  const rc = await pub.getTransactionReceipt({ hash });
  const [ev] = parseEventLogs({ abi: gateAbi, eventName: 'MandateCreated', logs: rc.logs.filter((l) => l.address.toLowerCase() === gate.toLowerCase()) });
  if (!ev) throw new Error('no MandateCreated');
  const m = await pub.readContract({ address: gate, abi: gateAbi, functionName: 'mandateOf', args: [ev.args.mandateId] });
  if (m.admin.toLowerCase() !== admin.toLowerCase()) throw new Error('mandate admin is not the admin account');
  log(`createMandate (owner-signed via admin account), id ${ev.args.mandateId}`, 'RELAYER → admin account → gate', hash);
  return { id: ev.args.mandateId, tx: hash, gasUsed };
})).id);

// 5. AGENT_STEADY's account: register, grants, approvals ------------------------------------------------------------
await step('agentRegister', async () => {
  const { hash, gasUsed } = await registerFunctions(principal, relayer, steadyAcct, [
    reg('swap', [SIGN, EXEC]), reg('swapEscalated', [T.EXECUTE_TIME_DELAY_REQUEST, T.SIGN_META_APPROVE, T.EXECUTE_META_APPROVE]), reg('approve', [SIGN, EXEC]), reg('setConsent', [SIGN, EXEC]),
  ], [{ selector: F.setConsent.selector, target: gate },
      { selector: F.swap.selector, target: gate }, { selector: F.swapEscalated.selector, target: gate },
      { selector: F.approve.selector, target: d.tUSD }, { selector: F.approve.selector, target: d.tWETH }]);
  log('AGENT_STEADY account: register swap/swapEscalated/approve + allowlist gate, tUSD, tWETH', 'RELAYER → account', hash);
  return { tx: hash, gasUsed };
});
await step('agentGrant', async () => {
  const { hash, gasUsed } = await grantRoles(principal, relayer, steadyAcct, { grants: [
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
  ] });
  log('AGENT_STEADY account: grants (AGENT sign swap, request swapEscalated; OWNER approve/escalation; BROADCASTER exec)', 'RELAYER → account', hash);
  return { tx: hash, gasUsed };
});
for (const [sym, token] of [['tUSD', d.tUSD], ['tWETH', d.tWETH]]) {
  await step(`approve${sym}`, async () => {
    const { hash, gasUsed } = await ownerCall(steadyAcct, token, 'approve', [gate, maxUint256]);
    const a = await pub.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [steadyAcct, gate] });
    if (a !== maxUint256) throw new Error(`${sym} allowance not set`);
    log(`owner-signed approve(gate, max) on ${sym} from AGENT_STEADY's account`, 'RELAYER → account → token', hash);
    return { tx: hash, gasUsed };
  });
}

// 6. account consent (owner-signed from the agent account), then enroll -----------------------------------------------
await step('consent', async () => {
  const { hash, gasUsed } = await ownerCall(steadyAcct, gate, 'setConsent', [mid, true]);
  log(`owner-signed setConsent(${mid}, true) from AGENT_STEADY's account`, 'RELAYER → account → gate', hash);
  return { tx: hash, gasUsed };
});
// ---------------------------------------------------------------------------------------------------------
await step('enroll', async () => {
  const { hash, gasUsed } = await ownerCall(admin, gate, 'enroll', [mid, steadyAcct]);
  const s = await pub.readContract({ address: gate, abi: gateAbi, functionName: 'seatOf', args: [mid, steadyAcct] });
  if (!s.active || s.W !== U(50)) throw new Error(`unexpected seat W=${s.W}`);
  log('enroll AGENT_STEADY account (W = F = 50 tUSD), owner-signed via admin account', 'RELAYER → admin account → gate', hash);
  return { tx: hash, gasUsed };
});

// 7. start the 24 h ceiling raise (direct, owner calls executeWithTimeLock) -----------------------------------------
await step('ceilingRequest', async () => {
  const r = await requestTimeLock(principal, admin, { target: gate, selector: F.setCeiling.selector, params: encodeParams(gateAbi, 'setCeiling', [mid, U(2000)]), operationType: opType(F.setCeiling.op) });
  log(`REQUEST ceiling raise to 2000 tUSD via 24 h time lock (txId ${r.txId}, releaseTime ${r.releaseTime})`, 'PRINCIPAL → admin account', r.hash);
  return { tx: r.hash, txId: r.txId, releaseTime: r.releaseTime, gasUsed: r.gasUsed };
});
console.log(`done: mandate ${mid}, admin ${admin}, steady ${steadyAcct}`);
