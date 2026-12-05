// Point each agent's ERC-8004 agentURI at the hosted registration file and set its ENSIP-26 web endpoint
// (`agent-endpoint[web]` → the verifier opened on that name), then `agent-endpoint[mcp]` → the hosted MCP. Site URL from deployments `web.url`.
//   node --env-file=.env scripts/set-endpoints.js      (live only after the human gate; resumable)
import { parseAbi } from 'viem';
import { getEnsText } from 'viem/actions';
import { principal, pub, dep, step, log } from './lib.js';

const REG = '0x8004A818BFB912233c491871b3d84c89A494BD9e';
const PARENT = dep.ens.name, UR = dep.ens.ensv2.UniversalResolver, resolver = dep.core.ensResolver.address, site = dep.web.url;
const regAbi = parseAbi(['function setAgentURI(uint256 agentId, string newURI)', 'function tokenURI(uint256) view returns (string)']);
const resAbi = parseAbi(['function setText(string label, string key, string value)']);
const send = async (req) => {
  const { request } = await pub.simulateContract({ account: principal.walletClient.account, ...req });
  const hash = await principal.walletClient.writeContract(request);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${req.functionName} reverted: ${hash}`);
  return { tx: hash, gasUsed: r.gasUsed };
};

for (const label of ['steady', 'slicer', 'llm'].filter((l) => !dep.core[`stewardPrune_${l}`])) { // a pruned name no longer resolves
  const name = `${label}.${PARENT}`, agentId = BigInt(dep.core[`erc8004_${label}`].agentId);
  const uri = `${site}/agents/${label}.json`, web = `${site}/?name=${name}`;
  await step(`agentUri_${label}`, async () => {
    const r = await send({ address: REG, abi: regAbi, functionName: 'setAgentURI', args: [agentId, uri] });
    log(`ERC-8004 setAgentURI ${name} (agentId ${agentId}) → ${uri}`, 'PRINCIPAL → IdentityRegistry', r.tx);
    return r;
  });
  await step(`webEndpoint_${label}`, async () => {
    const r = await send({ address: resolver, abi: resAbi, functionName: 'setText', args: [label, 'agent-endpoint[web]', web] });
    log(`ENSIP-26 setText ${name} agent-endpoint[web] = ${web}`, 'PRINCIPAL → ThrottleResolver', r.tx);
    return r;
  });
  const [tu, ep] = await Promise.all([
    pub.readContract({ address: REG, abi: regAbi, functionName: 'tokenURI', args: [agentId] }),
    getEnsText(pub, { name, key: 'agent-endpoint[web]', universalResolverAddress: UR }),
  ]);
  if (tu !== uri || ep !== web) throw new Error(`${name}: read-back mismatch ${tu} ${ep}`);
  const file = await (await fetch(uri)).json();
  if (file.registrations?.[0]?.agentId !== Number(agentId) || !file.services.some((s) => s.endpoint === name)) throw new Error(`${name}: hosted file does not match`);
  console.log(`${name}: tokenURI ${tu}; agent-endpoint[web] ${ep}; hosted file ok`);
}

// ENSIP-26 MCP endpoint: the hosted read-only MCP (mcp/http.js), so whoever finds an agent by name can query it from any MCP client
for (const label of ['mandate-1', 'steady', 'slicer']) {
  const name = `${label}.${PARENT}`, mcp = `${site}/mcp`;
  await step(`mcpEndpoint_${label}`, async () => {
    const r = await send({ address: resolver, abi: resAbi, functionName: 'setText', args: [label, 'agent-endpoint[mcp]', mcp] });
    log(`ENSIP-26 setText ${name} agent-endpoint[mcp] = ${mcp}`, 'PRINCIPAL → ThrottleResolver', r.tx);
    return r;
  });
  const ep = await getEnsText(pub, { name, key: 'agent-endpoint[mcp]', universalResolverAddress: UR });
  if (ep !== mcp) throw new Error(`${name}: agent-endpoint[mcp] reads ${ep}`);
  console.log(`${name}: agent-endpoint[mcp] ${ep}`);
}
