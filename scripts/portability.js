// Portability proof: a second mandate (same pool, same terms, same admin account) accepts mandate 1 as an issuer, and an
// agent already earned there is enrolled at slow start (S = half its best maxW, clamped to [F, C]), not at the default S = F.
//   node --env-file=.env scripts/portability.js      (live only after the human gate; resumable, needs setup-mandate.js)
// CONTROL=1 also creates a mandate WITHOUT acceptFrom and enrolls the same account there (the visible difference); fork runs only.
// Overrides: DEPLOYMENTS_PATH, TX_LOG_PATH, SEPOLIA_RPC_URL.
import { parseEventLogs } from 'viem';
import { agentCall } from '../relayer/bloxchain.js';
import { env, principal, relayer, pub, dep, step, log, gateAbi, fn, encodeParams, opType } from './lib.js';

const { gate } = dep.core.deploy;
const admin = dep.core.admin.address;
const steadyAcct = dep.spike.account.address;
const read = (functionName, args) => pub.readContract({ address: gate, abi: gateAbi, functionName, args });
const F = Object.fromEntries(['createMandate', 'enroll', 'setAcceptFrom', 'setConsent'].map((n) => [n, fn(gateAbi, n)]));
/** Owner-signed call through `acct`, submitted by the relayer (same as setup-mandate.js). */
const ownerCall = (acct, name, args) =>
  agentCall(principal, relayer, acct, { target: gate, selector: F[name].selector, params: encodeParams(gateAbi, name, args), operationType: opType(F[name].op), gasLimit: 1_500_000n });

// mandate 2 = mandate 1's terms (read from the gate), a fresh capacity counter, the same admin account
const { admin: _a, ...terms } = await read('mandateOf', [1n]);
const struct = { ...terms, admin, capacityUsed: 0n };
const create = (key, why) => step(key, async () => {
  const { hash, gasUsed } = await ownerCall(admin, 'createMandate', [struct]);
  const [ev] = parseEventLogs({ abi: gateAbi, eventName: 'MandateCreated', logs: (await pub.getTransactionReceipt({ hash })).logs.filter((l) => l.address.toLowerCase() === gate.toLowerCase()) });
  if (!ev) throw new Error('no MandateCreated');
  log(`createMandate (${why}; mandate 1's terms), id ${ev.args.mandateId}, owner-signed via admin account`, 'RELAYER → admin account → gate', hash);
  return { id: ev.args.mandateId, tx: hash, gasUsed };
}).then((r) => BigInt(r.id));
const consent = (key, id) => step(key, async () => {
  const { hash, gasUsed } = await ownerCall(steadyAcct, 'setConsent', [id, true]);
  log(`owner-signed setConsent(${id}, true) from AGENT_STEADY's account`, 'RELAYER → account → gate', hash);
  return { tx: hash, gasUsed };
});
const enroll = (key, id) => step(key, async () => {
  const { hash, gasUsed } = await ownerCall(admin, 'enroll', [id, steadyAcct]);
  const s = await read('seatOf', [id, steadyAcct]);
  log(`enroll AGENT_STEADY account in mandate ${id} (W = F, S = ${s.S}), owner-signed via admin account`, 'RELAYER → admin account → gate', hash);
  return { tx: hash, gasUsed, W: s.W, S: s.S };
});

const m2 = await create('mandate2', 'portability, accepts mandate 1');
await step('mandate2AcceptFrom', async () => {
  const { hash, gasUsed } = await ownerCall(admin, 'setAcceptFrom', [m2, 1n, true]);
  log(`setAcceptFrom(${m2}, 1, true), owner-signed via admin account`, 'RELAYER → admin account → gate', hash);
  return { tx: hash, gasUsed };
});
await consent('mandate2Consent_steady', m2);
await enroll('mandate2Enroll_steady', m2);
let ctl;
if (env.CONTROL) {
  ctl = await create('mandate2Control', 'control, no acceptFrom');
  await consent('mandate2ControlConsent_steady', ctl);
  await enroll('mandate2ControlEnroll_steady', ctl);
}

// read back
const Fl = terms.floor, C = terms.ceiling;
const seats = { 'mandate 1 (issuer)': await read('seatOf', [1n, steadyAcct]), [`mandate ${m2} (acceptFrom 1)`]: await read('seatOf', [m2, steadyAcct]) };
if (ctl) seats[`mandate ${ctl} (control, none)`] = await read('seatOf', [ctl, steadyAcct]);
const half = seats['mandate 1 (issuer)'].maxW / 2n;
const expected = half > C ? C : half > Fl ? half : Fl;
console.log(`rule: S = max(F, min(C, maxW1/2)) = max(${Fl}, min(${C}, ${half})) = ${expected}`);
console.table(Object.entries(seats).map(([mandate, s]) => ({ mandate, W: s.W, S: s.S, maxW: s.maxW, active: s.active })));
if (seats[`mandate ${m2} (acceptFrom 1)`].S !== expected) throw new Error('S in the new mandate does not match the gate rule');
console.log(`done: mandate ${m2}${ctl ? `, control ${ctl}` : ''}, steady ${steadyAcct}`);
