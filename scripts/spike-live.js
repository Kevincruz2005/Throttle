// Bloxchain spike: agent-signed ping on a live account (official factory). Sends real Sepolia txs.
//   node --env-file=.env scripts/spike-live.js
// Resumable: each finished step is saved to deployments/sepolia.json and skipped on rerun.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toFunctionSelector } from 'viem';
import { GuardConfigActionType, encodeAddTargetToWhitelist } from '@bloxchain/sdk';
import { clients, mintAccount, registerPing, grantAgent, agentCall, ownerBatch, pingSelector } from '../relayer/bloxchain.js';

const env = process.env;
const DEP = env.DEPLOYMENTS_PATH ?? fileURLToPath(new URL('../deployments/sepolia.json', import.meta.url));
const LOG = env.TX_LOG_PATH ?? fileURLToPath(new URL('../docs/tx-log.md', import.meta.url));
const ART = JSON.parse(readFileSync(new URL('../contracts/out/Ping.sol/Ping.json', import.meta.url), 'utf8'));

const principal = clients(env.SEPOLIA_RPC_URL, env.PRINCIPAL_PK);
const relayer = clients(env.SEPOLIA_RPC_URL, env.RELAYER_PK);
const agent = clients(env.SEPOLIA_RPC_URL, env.AGENT_STEADY_PK);
const chainId = await principal.publicClient.getChainId();
if (chainId !== 11155111) throw new Error(`RPC is chain ${chainId}, expected Sepolia`);

const dep = existsSync(DEP) ? JSON.parse(readFileSync(DEP, 'utf8')) : { chainId };
dep.spike ??= {};
mkdirSync(dirname(DEP), { recursive: true });
const save = () => writeFileSync(DEP, JSON.stringify(dep, null, 2) + '\n');
const tx = (h) => `[${h.slice(0, 10)}…](https://sepolia.etherscan.io/tx/${h})`;
const log = (action, who, hash) => {
  appendFileSync(LOG, `| ${new Date().toISOString()} | ${action} | ${who} | – | ${tx(hash)} |\n`);
  console.log(`${action}: ${hash}`);
};
async function step(key, fn) {
  if (dep.spike[key]) return console.log(`skip ${key} (done)`);
  dep.spike[key] = await fn();
  save();
}
const deployPing = async (label) => {
  const hash = await principal.walletClient.deployContract({ abi: ART.abi, bytecode: ART.bytecode.object });
  const r = await principal.publicClient.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`deploy reverted ${hash}`);
  log(`deploy ${label} (spike target)`, 'PRINCIPAL', hash);
  return { address: r.contractAddress, tx: hash };
};

await step('ping', () => deployPing('Ping'));
await step('account', async () => {
  const m = await mintAccount(principal, { broadcaster: relayer.address, recovery: env.RECOVERY_ADDR });
  log(`mint BasicAccount ${m.account} (AGENT_STEADY's account)`, 'PRINCIPAL → official BasicFactory', m.hash);
  return { address: m.account, tx: m.hash, gasUsed: String(m.gasUsed) };
});
const account = dep.spike.account.address;
await step('register', async () => {
  const { hash } = await registerPing(principal, relayer, account, dep.spike.ping.address);
  log('register ping() + allowlist Ping (owner-signed)', 'RELAYER → account', hash);
  return { tx: hash };
});
await step('grant', async () => {
  const { hash } = await grantAgent(principal, relayer, account, agent.address);
  log('create AGENT role, add AGENT_STEADY, grants (owner-signed)', 'RELAYER → account', hash);
  return { tx: hash };
});
await step('allowedPing', async () => {
  const { hash } = await agentCall(agent, relayer, account, { target: dep.spike.ping.address, selector: pingSelector });
  log('ALLOWED: agent-signed ping()', 'RELAYER → account → Ping', hash);
  return { tx: hash };
});
await step('rejectedPong', async () => {
  try {
    await agentCall(agent, relayer, account, { target: dep.spike.ping.address, selector: toFunctionSelector('pong()'), simulationMode: 'skip' });
  } catch (e) {
    const hash = e.hash ?? e.message.match(/0x[0-9a-fA-F]{64}/)?.[0];
    if (!hash) throw e; // not an on-chain rejection: stop and look
    log('REJECTED: agent-signed pong() (unregistered selector, ResourceNotFound)', 'RELAYER → account', hash);
    return { tx: hash };
  }
  throw new Error('pong() was not rejected');
});
await step('ping2', () => deployPing('Ping #2'));
await step('ownerConfig', async () => {
  const { hash } = await ownerBatch(principal, relayer, account, 'guard', [
    { actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST, data: encodeAddTargetToWhitelist(principal.publicClient, account, pingSelector, dep.spike.ping2.address) },
  ]);
  log('OWNER CONFIG: allowlist Ping #2 for ping() (owner-signed)', 'RELAYER → account', hash);
  return { tx: hash };
});
await step('ping2Allowed', async () => {
  const { hash } = await agentCall(agent, relayer, account, { target: dep.spike.ping2.address, selector: pingSelector });
  log('ALLOWED after owner change: agent-signed ping() on Ping #2', 'RELAYER → account → Ping #2', hash);
  return { tx: hash };
});
console.log(`done: AGENT_STEADY account ${account}`);
