// Enroll the rest of the fleet on the mandate: one BasicAccount each for AGENT_SLICER and AGENT_LLM, wired exactly
// like AGENT_STEADY's, funded with test tokens, consented and enrolled at W = F.
//   node --env-file=.env scripts/enroll-fleet.js      (live only after the human gate; resumable, needs setup-mandate.js)
import { maxUint256, parseAbi } from 'viem';
import { TxAction as T } from '@bloxchain/sdk';
import { mintAccount, registerFunctions, grantRoles, agentCall, AGENT_ROLE, GCS } from '../relayer/bloxchain.js';
import { env, principal, relayer, pub, dep, step, log, gateAbi, erc20Abi, encodeParams, opType, agentWiring, fn } from './lib.js';

const { gate, tUSD, tWETH } = dep.core.deploy;
const mid = BigInt(dep.core.mandate.id);
const admin = dep.core.admin.address;
const w = agentWiring(gate, tUSD, tWETH);
const mintAbi = parseAbi(['function mint(address to, uint256 amount)']);
const sel = { ...w.F, enroll: fn(gateAbi, 'enroll', [1n, admin]) };
/** Owner-signed call through `acct` (an agent's account or the admin account), submitted by the relayer. */
const ownerCall = (acct, target, name, abi, args) =>
  agentCall(principal, relayer, acct, { target, selector: sel[name].selector, params: encodeParams(abi, name, args), operationType: opType(sel[name].op), gasLimit: 1_500_000n });

for (const name of ['SLICER', 'LLM']) {
  const wallet = env[`AGENT_${name}_ADDR`];
  if (!wallet) throw new Error(`AGENT_${name}_ADDR unset`);
  const k = (s) => `${name.toLowerCase()}${s}`;

  const acct = (await step(k('Account'), async () => {
    const m = await mintAccount(principal, { broadcaster: relayer.address, recovery: env.RECOVERY_ADDR });
    log(`mint AGENT_${name} BasicAccount ${m.account}`, 'PRINCIPAL → official BasicFactory', m.hash);
    return { address: m.account, tx: m.hash, gasUsed: m.gasUsed };
  })).address;

  await step(k('Register'), async () => {
    const { hash, gasUsed } = await registerFunctions(principal, relayer, acct, w.fns, w.allow);
    log(`AGENT_${name} account: register swap/swapEscalated/approve/setConsent + allowlist gate, tUSD, tWETH`, 'RELAYER → account', hash);
    return { tx: hash, gasUsed };
  });
  await step(k('Grant'), async () => {
    const { hash, gasUsed } = await grantRoles(principal, relayer, acct, { createRole: { name: 'AGENT', wallet }, grants: [
      ...w.grants,
      // the handler grant AGENT_STEADY's account got in the Bloxchain spike (grantAgent); without it: SignerNotAuthorized
      { role: AGENT_ROLE, selector: GCS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, actions: [T.SIGN_META_REQUEST_AND_APPROVE] },
    ] });
    log(`AGENT_${name} account: AGENT role for its wallet; grants (AGENT sign swap, request escalation; OWNER approve/consent; BROADCASTER exec)`, 'RELAYER → account', hash);
    return { tx: hash, gasUsed };
  });

  await step(k('Tokens'), async () => { // same test-token float as AGENT_STEADY: 600 tUSD + ~0.1333 tWETH
    const txs = [];
    for (const [token, amount] of [[tUSD, 600_000_000n], [tWETH, 133_333_333_333_333_333n]]) {
      const hash = await principal.walletClient.writeContract({ address: token, abi: mintAbi, functionName: 'mint', args: [acct, amount] });
      if ((await pub.waitForTransactionReceipt({ hash })).status !== 'success') throw new Error(`mint to ${acct} failed`);
      log(`mint test tokens to AGENT_${name}'s account`, 'PRINCIPAL → token', hash);
      txs.push(hash);
    }
    return { txs };
  });
  for (const [sym, token] of [['tUSD', tUSD], ['tWETH', tWETH]]) {
    await step(k(`Approve${sym}`), async () => {
      const { hash, gasUsed } = await ownerCall(acct, token, 'approve', erc20Abi, [gate, maxUint256]);
      if ((await pub.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [acct, gate] })) !== maxUint256) throw new Error(`${sym} allowance not set`);
      log(`owner-signed approve(gate, max) on ${sym} from AGENT_${name}'s account`, 'RELAYER → account → token', hash);
      return { tx: hash, gasUsed };
    });
  }
  await step(k('Consent'), async () => {
    const { hash, gasUsed } = await ownerCall(acct, gate, 'setConsent', gateAbi, [mid, true]);
    log(`owner-signed setConsent(${mid}, true) from AGENT_${name}'s account`, 'RELAYER → account → gate', hash);
    return { tx: hash, gasUsed };
  });
  await step(k('Enroll'), async () => {
    const { hash, gasUsed } = await ownerCall(admin, gate, 'enroll', gateAbi, [mid, acct]);
    const [s, m] = await Promise.all([pub.readContract({ address: gate, abi: gateAbi, functionName: 'seatOf', args: [mid, acct] }), pub.readContract({ address: gate, abi: gateAbi, functionName: 'mandateOf', args: [mid] })]);
    if (!s.active || s.W !== m.floor) throw new Error(`unexpected seat W=${s.W}`);
    log(`enroll AGENT_${name}'s account (W = F = ${m.floor / 10n ** 6n} tUSD; fleet capacity used ${m.capacityUsed / 10n ** 6n} tUSD), owner-signed via admin account`, 'RELAYER → admin account → gate', hash);
    return { tx: hash, gasUsed };
  });
}
