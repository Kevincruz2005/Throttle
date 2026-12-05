// Public playground: a mandate of its own (mandate 1's terms but a 60 s epoch, same pool and admin) and one agent whose key the hosted
// relayer holds on purpose, so anyone can make it trade from the site (relayer/playground.js). The gate bounds what that
// costs: the agent can only call gate.swap, within a window it has to earn. Funded with tWETH only, so its clean trades
// (selling toward the 60% tUSD target) keep earning credit for a long time. The 60 s epoch makes a visitor see the window
// grow, and strikes reset, within a minute: a window grows once its credit reaches W, and one epoch's fills credit just under W.
//   node --env-file=.env scripts/playground.js      (live only after the human gate; resumable; needs PLAYGROUND_ADDR)
import { maxUint256, parseAbi, parseEventLogs } from 'viem';
import { TxAction as T } from '@bloxchain/sdk';
import { mintAccount, registerFunctions, grantRoles, agentCall, AGENT_ROLE, GCS } from '../relayer/bloxchain.js';
import { env, principal, relayer, pub, dep, step, log, gateAbi, erc20Abi, encodeParams, opType, agentWiring, fn } from './lib.js';

const { gate, tUSD, tWETH } = dep.core.deploy;
const admin = dep.core.admin.address;
const wallet = env.PLAYGROUND_ADDR;
if (!wallet) throw new Error('PLAYGROUND_ADDR unset');
const FUND_TWETH = 5n * 10n ** 18n; // ~15,000 tUSD at the pool price: 9,000 tUSD of distance to the target to earn credit on
const w = agentWiring(gate, tUSD, tWETH);
const sel = { ...w.F, enroll: fn(gateAbi, 'enroll', [1n, admin]), createMandate: fn(gateAbi, 'createMandate') };
const ownerCall = (acct, target, name, abi, args) =>
  agentCall(principal, relayer, acct, { target, selector: sel[name].selector, params: encodeParams(abi, name, args), operationType: opType(sel[name].op), gasLimit: 1_500_000n });
const read = (functionName, args) => pub.readContract({ address: gate, abi: gateAbi, functionName, args });

const mid = BigInt((await step('play_mandate', async () => {
  const { admin: _a, ...terms } = await read('mandateOf', [1n]);
  const { hash, gasUsed } = await ownerCall(admin, gate, 'createMandate', gateAbi, [{ ...terms, epoch: 60, admin, capacityUsed: 0n }]);
  const [ev] = parseEventLogs({ abi: gateAbi, eventName: 'MandateCreated', logs: (await pub.getTransactionReceipt({ hash })).logs.filter((l) => l.address.toLowerCase() === gate.toLowerCase()) });
  if (!ev) throw new Error('no MandateCreated');
  log(`createMandate (public playground; mandate 1's terms, 60 s epoch), id ${ev.args.mandateId}, owner-signed via admin account`, 'RELAYER → admin account → gate', hash);
  return { id: ev.args.mandateId, tx: hash, gasUsed };
})).id);

const acct = (await step('play_account', async () => {
  const m = await mintAccount(principal, { broadcaster: relayer.address, recovery: env.RECOVERY_ADDR });
  log(`mint PLAYGROUND BasicAccount ${m.account}`, 'PRINCIPAL → official BasicFactory', m.hash);
  return { address: m.account, tx: m.hash, gasUsed: m.gasUsed };
})).address;

await step('play_register', async () => {
  const { hash, gasUsed } = await registerFunctions(principal, relayer, acct, w.fns, w.allow);
  log('PLAYGROUND account: register swap/swapEscalated/approve/setConsent + allowlist gate, tUSD, tWETH', 'RELAYER → account', hash);
  return { tx: hash, gasUsed };
});
await step('play_grant', async () => {
  const { hash, gasUsed } = await grantRoles(principal, relayer, acct, { createRole: { name: 'AGENT', wallet }, grants: [
    ...w.grants,
    { role: AGENT_ROLE, selector: GCS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, actions: [T.SIGN_META_REQUEST_AND_APPROVE] },
  ] });
  log('PLAYGROUND account: AGENT role for the public key; same grants as the fleet', 'RELAYER → account', hash);
  return { tx: hash, gasUsed };
});
await step('play_tokens', async () => {
  const hash = await principal.walletClient.writeContract({ address: tWETH, abi: parseAbi(['function mint(address to, uint256 amount)']), functionName: 'mint', args: [acct, FUND_TWETH] });
  if ((await pub.waitForTransactionReceipt({ hash })).status !== 'success') throw new Error(`mint to ${acct} failed`);
  log("mint 5 tWETH to the PLAYGROUND account", 'PRINCIPAL → token', hash);
  return { tx: hash };
});
for (const [sym, token] of [['tUSD', tUSD], ['tWETH', tWETH]]) {
  await step(`play_approve${sym}`, async () => {
    const { hash, gasUsed } = await ownerCall(acct, token, 'approve', erc20Abi, [gate, maxUint256]);
    if ((await pub.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [acct, gate] })) !== maxUint256) throw new Error(`${sym} allowance not set`);
    log(`owner-signed approve(gate, max) on ${sym} from the PLAYGROUND account`, 'RELAYER → account → token', hash);
    return { tx: hash, gasUsed };
  });
}
await step('play_consent', async () => {
  const { hash, gasUsed } = await ownerCall(acct, gate, 'setConsent', gateAbi, [mid, true]);
  log(`owner-signed setConsent(${mid}, true) from the PLAYGROUND account`, 'RELAYER → account → gate', hash);
  return { tx: hash, gasUsed };
});
await step('play_enroll', async () => {
  const { hash, gasUsed } = await ownerCall(admin, gate, 'enroll', gateAbi, [mid, acct]);
  const [s, m] = await Promise.all([read('seatOf', [mid, acct]), read('mandateOf', [mid])]);
  if (!s.active || s.W !== m.floor) throw new Error(`unexpected seat W=${s.W}`);
  log(`enroll the PLAYGROUND account in mandate ${mid} (W = F = ${m.floor / 10n ** 6n} tUSD), owner-signed via admin account`, 'RELAYER → admin account → gate', hash);
  return { tx: hash, gasUsed };
});
console.log(`playground: mandate ${mid}, account ${acct}, agent key ${wallet}`);
