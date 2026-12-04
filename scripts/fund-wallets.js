// Tops up test wallets from Principal (BUILD.md §14.2).
// Usage: node --env-file=.env scripts/fund-wallets.js
import { appendFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPublicClient, createWalletClient, http, parseEther, formatEther, isAddress, getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

// Agents get nothing: they only sign meta-txs and the relayer pays gas (docs/decisions.md).
export const TARGETS = { RELAYER: '0.02', ATTACKER: '0.005', RECOVERY: '0.001' };

const DEFAULT_LOG = fileURLToPath(new URL('../docs/tx-log.md', import.meta.url));

/** @returns {Promise<{sent: {name:string,to:string,value:bigint,hash:string}[], shortBy: bigint}>} */
export async function fund({ env = process.env, logPath = DEFAULT_LOG, expectChainId = 11155111, log = console.log } = {}) {
  if (!env.SEPOLIA_RPC_URL) throw new Error('SEPOLIA_RPC_URL is not set in .env');
  const account = privateKeyToAccount(env.PRINCIPAL_PK);
  if (account.address !== getAddress(env.PRINCIPAL_ADDR ?? '0x0')) throw new Error('PRINCIPAL_PK does not match PRINCIPAL_ADDR');
  const transport = http(env.SEPOLIA_RPC_URL);
  const pub = createPublicClient({ transport });
  const wallet = createWalletClient({ account, transport });
  const chainId = await pub.getChainId();
  if (chainId !== expectChainId) throw new Error(`RPC is chain ${chainId}, expected ${expectChainId} (Sepolia): refusing to send`);

  const plan = [];
  for (const [name, eth] of Object.entries(TARGETS)) {
    const to = env[`${name}_ADDR`];
    if (!to || !isAddress(to)) throw new Error(`${name}_ADDR missing or invalid in .env`);
    const target = parseEther(eth);
    const bal = await pub.getBalance({ address: to });
    if (bal >= target) log(`skip ${name} ${to}: has ${formatEther(bal)} ETH (target ${eth})`);
    else plan.push({ name, to: getAddress(to), value: target - bal });
  }
  if (!plan.length) return { sent: [], shortBy: 0n };

  const { maxFeePerGas } = await pub.estimateFeesPerGas();
  const need = plan.reduce((s, p) => s + p.value + maxFeePerGas * 21000n, 0n);
  const have = await pub.getBalance({ address: account.address });
  log(`Principal ${account.address}: ${formatEther(have)} ETH, needs ${formatEther(need)} ETH incl. gas`);
  if (have < need) {
    log(`Principal is short by ${formatEther(need - have)} ETH: nothing sent`);
    return { sent: [], shortBy: need - have };
  }

  if (!existsSync(logPath)) appendFileSync(logPath, '# Sepolia transaction log\n\n| Time (UTC) | Action | From → To | Value | Tx |\n|---|---|---|---|---|\n');
  const sent = [];
  for (const p of plan) {
    const hash = await wallet.sendTransaction({ to: p.to, value: p.value, chain: null });
    // Log before waiting: if the receipt wait fails, a rerun must not blindly send again.
    const link = chainId === 11155111 ? `[${hash.slice(0, 10)}…](https://sepolia.etherscan.io/tx/${hash})` : `${hash} (chain ${chainId})`;
    appendFileSync(logPath, `| ${new Date().toISOString()} | fund wallet | PRINCIPAL → ${p.name} \`${p.to}\` | ${formatEther(p.value)} ETH | ${link} |\n`);
    const rcpt = await pub.waitForTransactionReceipt({ hash }).catch((e) => {
      throw new Error(`no receipt for ${p.name} tx ${hash} (logged): check it on Etherscan before rerunning. ${e.shortMessage ?? e.message}`);
    });
    if (rcpt.status !== 'success') throw new Error(`funding ${p.name} reverted: ${hash}`);
    log(`funded ${p.name} ${p.to} +${formatEther(p.value)} ETH: ${hash}`);
    sent.push({ ...p, hash });
  }
  return { sent, shortBy: 0n };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  fund().then((r) => process.exit(r.shortBy > 0n ? 2 : 0), (e) => { console.error(e.shortMessage ?? e.message); process.exit(1); });
}
