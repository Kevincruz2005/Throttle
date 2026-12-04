// Give the Owner a cancel on held escalations for agent accounts wired before cancel existed (new accounts get it from agentWiring).
//   node --env-file=.env scripts/enable-cancel.js [steady,slicer,llm]
// Per account: four Owner batches (remove grants, unregister swapEscalated, re-register with cancel and re-grant). Resumable per account.
import { enableMetaCancel } from '../relayer/bloxchain.js';
import { principal, relayer, dep, step, log, agentWiring } from './lib.js';

const accounts = { steady: dep.spike.account.address, slicer: dep.core.slicerAccount.address, llm: dep.core.llmAccount.address };
const names = (process.argv[2] ?? 'steady,slicer,llm').split(',');
const { gate, tUSD, tWETH } = dep.core.deploy, f = agentWiring(gate, tUSD, tWETH).F.swapEscalated;
for (const name of names) {
  const account = accounts[name];
  if (!account) throw new Error(`unknown agent ${name}`);
  await step(`cancelWiring_${name}`, async () => {
    const r = await enableMetaCancel(principal, relayer, account, f);
    for (const [what, { hash }] of Object.entries(r)) log(`WIRE Owner meta-cancel on swapEscalated for ${name}: ${what}`, 'PRINCIPAL signs → RELAYER → account', hash);
    return { account, ...Object.fromEntries(Object.entries(r).map(([k, v]) => [k, { tx: v.hash, gasUsed: v.gasUsed }])) };
  });
}
