// Shared by the deploy scripts: resumable steps in the deployments JSON (under `core`), tx log rows, gate ABI.
// Paths overridable by env: DEPLOYMENTS_PATH, TX_LOG_PATH. RPC: SEPOLIA_RPC_URL (a local anvil fork for dry runs).
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clients } from '../relayer/bloxchain.js';

export const env = process.env;
const DEP = env.DEPLOYMENTS_PATH ?? fileURLToPath(new URL('../deployments/sepolia.json', import.meta.url));
const LOG = env.TX_LOG_PATH ?? fileURLToPath(new URL('../docs/tx-log.md', import.meta.url)); // local only, not in the repo

export const principal = clients(env.SEPOLIA_RPC_URL, env.PRINCIPAL_PK);
export const relayer = clients(env.SEPOLIA_RPC_URL, env.RELAYER_PK);
export const agent = clients(env.SEPOLIA_RPC_URL, env.AGENT_STEADY_PK);
export const pub = principal.publicClient;
if ((await pub.getChainId()) !== 11155111) throw new Error('RPC is not Sepolia (or a Sepolia fork)');

export const dep = existsSync(DEP) ? JSON.parse(readFileSync(DEP, 'utf8')) : { chainId: 11155111 };
dep.core ??= {};
mkdirSync(dirname(DEP), { recursive: true });
mkdirSync(dirname(LOG), { recursive: true }); // docs/ is not in a fresh clone
const save = () => writeFileSync(DEP, JSON.stringify(dep, null, 2) + '\n');
const tx = (h) => `[${h.slice(0, 10)}…](https://sepolia.etherscan.io/tx/${h})`;
export const log = (action, who, hash) => {
  appendFileSync(LOG, `| ${new Date().toISOString()} | ${action} | ${who} | – | ${tx(hash)} |\n`);
  console.log(`${action}: ${hash}`);
};
/** Run `fn` once; its result is saved in dep.core[key] and the step is skipped on rerun. BigInts saved as strings. */
export async function step(key, fn) {
  if (dep.core[key]) { console.log(`skip ${key} (done)`); return dep.core[key]; }
  dep.core[key] = JSON.parse(JSON.stringify(await fn(), (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
  save();
  return dep.core[key];
}

export { gateAbi, erc20Abi, fn, encodeParams, opType, agentWiring, adminWiring } from '../relayer/wiring.js';
