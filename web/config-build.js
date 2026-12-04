// Public config from deployments/sepolia.json (public fields only; the root .env is never read here).
import { readFileSync, readdirSync } from 'node:fs';

const ROOT = new URL('../', import.meta.url);
export const DEFAULT_RPC = 'https://ethereum-sepolia-rpc.publicnode.com';

export async function buildConfig(rpcUrl = DEFAULT_RPC) {
  const dep = JSON.parse(readFileSync(new URL('deployments/sepolia.json', ROOT), 'utf8'));
  const { core } = dep, d = core.deploy;
  const agentFiles = readdirSync(new URL('web/public/agents/', ROOT)).filter((f) => f.endsWith('.json'));
  const agents = agentFiles.map((f) => f.replace(/\.json$/, ''));
  // Gate deploy block: the earliest receipt among the deploy txs (override: VITE_DEPLOY_BLOCK).
  let deployBlock = Number(process.env.VITE_DEPLOY_BLOCK ?? 0);
  if (!deployBlock) {
    const blocks = [];
    for (const hash of d.txs) {
      const r = await (await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: [hash] }) })).json();
      if (r.result) blocks.push(parseInt(r.result.blockNumber, 16));
    }
    if (!blocks.length) throw new Error('cannot find the gate deploy block; set VITE_DEPLOY_BLOCK');
    deployBlock = Math.min(...blocks);
  }
  const accounts = { steady: dep.spike.account.address, slicer: core.slicerAccount.address, llm: core.llmAccount.address };
  return {
    chainId: dep.chainId, deployBlock,
    gate: d.gate, hook: d.hook, tokens: { tUSD: d.tUSD, tWETH: d.tWETH }, poolId: d.poolId,
    mandateId: core.mandate.id,
    parent: dep.ens.name, resolver: core.ensResolver.address, universalResolver: dep.ens.ensv2.UniversalResolver,
    erc8004Registry: '0x8004A818BFB912233c491871b3d84c89A494BD9e',
    stateView: '0xe1dd9c3fa50edb962e442f60dfbc432e24537e4c',
    accounts, agents,
    labels: Object.keys(accounts),
  };
}
