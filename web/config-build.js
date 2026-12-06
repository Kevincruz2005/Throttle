// Public config from deployments/sepolia.json (public fields only; the root .env is never read here).
import { readFileSync, readdirSync } from 'node:fs';
import { basicFactorySendGasLimit, getOfficialBasicMint, resolveOfficialNetwork } from '@bloxchain/sdk';

const ROOT = new URL('../', import.meta.url);
export const DEFAULT_RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
// public RPCs often prune old receipts; this one has served them reliably, so it is asked when the first has none
export const RECEIPT_RPC = 'https://sepolia.gateway.tenderly.co';

export async function buildConfig(rpcUrl = DEFAULT_RPC) {
  const dep = JSON.parse(readFileSync(new URL('deployments/sepolia.json', ROOT), 'utf8'));
  const { core } = dep, d = core.deploy;
  const agentFiles = readdirSync(new URL('web/public/agents/', ROOT)).filter((f) => f.endsWith('.json'));
  const agents = agentFiles.map((f) => f.replace(/\.json$/, ''));
  // Gate deploy block: the earliest receipt among the deploy txs (override: VITE_DEPLOY_BLOCK).
  const blockOf = async (hash) => {
    for (const url of [rpcUrl, RECEIPT_RPC, rpcUrl, RECEIPT_RPC]) {
      const r = await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: [hash] }) })).json().catch(() => ({}));
      if (r.result) return parseInt(r.result.blockNumber, 16);
    }
    return null;
  };
  let deployBlock = Number(process.env.VITE_DEPLOY_BLOCK ?? 0);
  if (!deployBlock) { // every deploy receipt is needed: a missing earliest one would start the history too late
    const blocks = await Promise.all(d.txs.map(blockOf));
    if (blocks.includes(null)) throw new Error('cannot find every gate deploy receipt; set VITE_DEPLOY_BLOCK');
    deployBlock = Math.min(...blocks);
  }
  // official Bloxchain BasicFactory (the browser mints accounts straight from the wallet) and ENS write targets: all public
  const official = resolveOfficialNetwork(JSON.parse(readFileSync(new URL('node_modules/@bloxchain/contracts/official-deployed-addresses.json', ROOT), 'utf8')), dep.chainId);
  const accounts = { steady: dep.spike.account.address, slicer: core.slicerAccount.address, llm: core.llmAccount.address };
  return {
    chainId: dep.chainId, deployBlock,
    gate: d.gate, hook: d.hook, tokens: { tUSD: d.tUSD, tWETH: d.tWETH }, poolId: d.poolId,
    mandateId: core.mandate.id, mandateIds: [core.mandate.id, core.mandate2.id, core.router_mandate.id, core.play_mandate?.id].filter(Boolean).map(String),
    router: { hook: core.router_hook.address, pool: core.router_pool.pool, poolId: core.router_pool.poolId }, admin: core.admin.address, pool: d.pool,
    factory: getOfficialBasicMint(official).factory, factoryGas: String(basicFactorySendGasLimit(official)),
    ens: { registry: dep.ens.ensv2.ETHRegistry, subregistry: (core.ensReg_registry ?? core.ensSubregistry).address }, // the pruneable one once scripts/ens-registry.js ran
    parent: dep.ens.name, resolver: core.ensResolver.address, topResolver: core.topName_resolver?.address, // top.<parent>: ThrottleTopResolver
    universalResolver: dep.ens.ensv2.UniversalResolver,
    erc8004Registry: '0x8004A818BFB912233c491871b3d84c89A494BD9e',
    reputationRegistry: '0x8004B663056A597Dffe9eCcC1965A193B7388713', attestor: core.attestor_deploy?.address, // ThrottleAttestor: ERC-8004 reviews from the gate
    stateView: '0xe1dd9c3fa50edb962e442f60dfbc432e24537e4c',
    accounts, agents,
    // public playground agent (scripts/playground.js), once its live setup finished
    play: core.play_enroll ? { account: core.play_account.address, mandateId: String(core.play_mandate.id), block: (await blockOf(core.play_mandate.tx)) ?? deployBlock } : null,
    labels: Object.keys(accounts),
  };
}
