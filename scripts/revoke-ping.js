// Remove the spike's ping() wiring from AGENT_STEADY's account so its AGENT role reaches only what slicer/llm reach.
//   node --env-file=.env scripts/revoke-ping.js      (resumable; step steadyRevokePing; run on an anvil fork first)
// Owner signs, RELAYER broadcasts. Two batches: (1) role: drop ping from AGENT and BROADCASTER; (2) guard: drop every
// ping whitelist target, then unregister ping (safeRemoval: reverts if any role still references it).
// Overrides: SEPOLIA_RPC_URL, DEPLOYMENTS_PATH, TX_LOG_PATH.
import assert from 'node:assert/strict';
import { GuardController, GuardConfigActionType, RoleConfigActionType, encodeRemoveFunctionFromRole, encodeRemoveTargetFromWhitelist, encodeUnregisterFunction } from '@bloxchain/sdk';
import { ownerBatch, pingSelector, AGENT_ROLE, BROADCASTER_ROLE } from '../relayer/bloxchain.js';
import { principal, relayer, pub, dep, step, log } from './lib.js';

const steady = dep.spike.account.address, slicer = dep.core.slicerAccount.address;
const reader = async (account) => { const g = new GuardController(pub, undefined, account, pub.chain); g.setReadSender(await g.owner()); return g; };
/** AGENT role's reach: { selector -> sorted whitelisted targets } (what web verify check (d) reads). */
async function reach(account) {
  const g = await reader(account), perms = await g.getActiveRolePermissions(AGENT_ROLE);
  const out = {};
  for (const p of perms) out[p.functionSelector] = (await g.getFunctionWhitelistTargets(p.functionSelector)).map((a) => a.toLowerCase()).sort();
  return out;
}
const show = (r) => JSON.stringify(r, null, 1);

await step('steadyRevokePing', async () => {
  const g = await reader(steady), c = pub, txs = [];
  const before = await reach(steady);
  console.log('steady AGENT reach before', show(before));
  const held = async (role) => (await g.getActiveRolePermissions(role)).some((p) => p.functionSelector === pingSelector);
  const toRemove = [];
  for (const r of [AGENT_ROLE, BROADCASTER_ROLE]) if (await held(r)) toRemove.push(r);
  if (toRemove.length) {
    const b = await ownerBatch(principal, relayer, steady, 'role', toRemove.map((r) => ({ actionType: RoleConfigActionType.REMOVE_FUNCTION_FROM_ROLE, data: encodeRemoveFunctionFromRole(c, steady, r, pingSelector) })));
    log('steady account: remove ping() from AGENT and BROADCASTER roles (owner-signed)', 'RELAYER → account', b.hash); txs.push({ tx: b.hash, gasUsed: b.gasUsed });
  }
  const targets = await g.getFunctionWhitelistTargets(pingSelector).catch(() => []);
  const registered = await g.getFunctionSchema(pingSelector).then(() => true, () => false);
  const actions = [...targets.map((t) => ({ actionType: GuardConfigActionType.REMOVE_TARGET_FROM_WHITELIST, data: encodeRemoveTargetFromWhitelist(c, steady, pingSelector, t) })),
    ...(registered ? [{ actionType: GuardConfigActionType.UNREGISTER_FUNCTION, data: encodeUnregisterFunction(c, steady, pingSelector, true) }] : [])];
  if (actions.length) {
    const b = await ownerBatch(principal, relayer, steady, 'guard', actions);
    log(`steady account: remove ${targets.length} ping whitelist targets, unregister ping() (owner-signed)`, 'RELAYER → account', b.hash); txs.push({ tx: b.hash, gasUsed: b.gasUsed });
  }
  const after = await reach(steady), ref = await reach(slicer);
  console.log('steady AGENT reach after', show(after), '\nslicer AGENT reach', show(ref));
  assert.deepEqual(after, ref, 'steady AGENT reach must equal slicer AGENT reach');
  assert.equal((await g.getFunctionWhitelistTargets(pingSelector).catch(() => [])).length, 0, 'ping whitelist not empty');
  return { txs, before, after };
});
