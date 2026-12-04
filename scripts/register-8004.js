// ERC-8004 agent registration + ENSIP-25 link for steady / slicer / llm (resumable; keys erc8004_ / ensip25_ / erc8004Wallet_<label>).
//   node --env-file=.env scripts/register-8004.js     (live only after the human gate)
// Per agent: IdentityRegistry.register(agentURI) -> agentId from Registered; ThrottleResolver.setText(label,
// "agent-registration[<erc7930>][<agentId>]","1"); setAgentWallet (agent key signs EIP-712); write agentId into the JSON; verify.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseAbi, parseEventLogs } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getEnsText } from 'viem/actions';
import { env, principal, pub, dep, step, log } from './lib.js';

const PARENT = dep.ens.name.replace(/\.eth$/, ''); // the parent name lives in deployments/sepolia.json, not in code
const REG = '0x8004A818BFB912233c491871b3d84c89A494BD9e';
const URI_BASE = env.AGENT_URI_BASE ?? 'https://raw.githubusercontent.com/Kevincruz2005/Throttle/main/web/public/agents';
// ERC-7930: version 0001 | chain type 0000 (eip155) | ref len 03 | 0xaa36a7 (11155111) | addr len 14 | registry
const ERC7930 = `0x0001000003aa36a714${REG.slice(2).toLowerCase()}`;
if (ERC7930.length !== 2 + 2 * (2 + 2 + 1 + 3 + 1 + 20)) throw new Error('bad ERC-7930 length');
const UR = dep.ens.ensv2.UniversalResolver, resolver = dep.core.ensResolver.address;
const abi = parseAbi([
  'function register(string agentURI) returns (uint256 agentId)',
  'event Registered(uint256 indexed agentId, string agentURI, address indexed owner)',
  'function ownerOf(uint256) view returns (address)', 'function tokenURI(uint256) view returns (string)',
  'function getAgentWallet(uint256) view returns (address)',
  'function setAgentWallet(uint256 agentId, address newWallet, uint256 deadline, bytes signature)',
]);
const resolverAbi = parseAbi(['function setText(string label, string key, string value)']);
const agents = [
  { label: 'steady', pk: env.AGENT_STEADY_PK, wallet: env.AGENT_STEADY_ADDR },
  { label: 'slicer', pk: env.AGENT_SLICER_PK, wallet: env.AGENT_SLICER_ADDR },
  { label: 'llm', pk: env.AGENT_LLM_PK, wallet: env.AGENT_LLM_ADDR },
];
const send = async (req) => {
  const { request, result } = await pub.simulateContract({ account: principal.walletClient.account, ...req });
  const hash = await principal.walletClient.writeContract(request);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${req.functionName} reverted: ${hash}`);
  return { hash, receipt: r, gasUsed: r.gasUsed };
};

let total = 0n;
for (const a of agents) {
  const name = `${a.label}.${PARENT}.eth`, uri = `${URI_BASE}/${a.label}.json`;
  // one step per tx, so a crash never repeats a mined tx on rerun (a repeated register would mint a second agentId)
  const reg = await step(`erc8004_${a.label}`, async () => {
    const r = await send({ address: REG, abi, functionName: 'register', args: [uri] });
    const agentId = parseEventLogs({ abi, logs: r.receipt.logs, eventName: 'Registered' })[0].args.agentId;
    log(`ERC-8004 register ${name} → agentId ${agentId} (agentURI ${uri})`, 'PRINCIPAL → IdentityRegistry', r.hash);
    return { agentId, key: `agent-registration[${ERC7930}][${agentId}]`, tx: r.hash, gasUsed: r.gasUsed };
  });
  const link = await step(`ensip25_${a.label}`, async () => {
    const r = await send({ address: resolver, abi: resolverAbi, functionName: 'setText', args: [a.label, reg.key, '1'] });
    log(`ENSIP-25 setText ${name} ${reg.key} = 1`, 'PRINCIPAL → ThrottleResolver', r.hash);
    return { tx: r.hash, gasUsed: r.gasUsed };
  });
  const wallet = await step(`erc8004Wallet_${a.label}`, async () => {
    // agentWallet defaults to the owner (PRINCIPAL); move it to the agent's own wallet, which must sign (EIP-712, <=5 min deadline)
    const agentId = BigInt(reg.agentId), deadline = (await pub.getBlock()).timestamp + 240n;
    const signature = await privateKeyToAccount(a.pk).signTypedData({
      domain: { name: 'ERC8004IdentityRegistry', version: '1', chainId: 11155111, verifyingContract: REG },
      types: { AgentWalletSet: [{ name: 'agentId', type: 'uint256' }, { name: 'newWallet', type: 'address' }, { name: 'owner', type: 'address' }, { name: 'deadline', type: 'uint256' }] },
      primaryType: 'AgentWalletSet', message: { agentId, newWallet: a.wallet, owner: principal.address, deadline },
    });
    const r = await send({ address: REG, abi, functionName: 'setAgentWallet', args: [agentId, a.wallet, deadline, signature] });
    log(`ERC-8004 setAgentWallet ${name} → ${a.wallet}`, 'PRINCIPAL → IdentityRegistry', r.hash);
    return { tx: r.hash, gasUsed: r.gasUsed };
  });
  const gas = [reg.gasUsed, link.gasUsed, wallet.gasUsed]; // never mutate a stored step record
  total += gas.reduce((s, g) => s + BigInt(g), 0n);
  console.log(`${a.label}: gas register/setText/setAgentWallet = ${gas.join('/')}`);

  // write the agentId into the registration file (idempotent)
  const file = new URL(`../web/public/agents/${a.label}.json`, import.meta.url);
  const json = JSON.parse(readFileSync(file, 'utf8'));
  json.registrations[0].agentId = Number(reg.agentId);
  writeFileSync(file, JSON.stringify(json, null, 2) + '\n');

  // verify both directions
  const id = BigInt(reg.agentId);
  const v = await getEnsText(pub, { name, key: reg.key, universalResolverAddress: UR });
  if (v !== '1') throw new Error(`${name}: ENSIP-25 record not resolving (got ${v})`);
  const [own, tu, w] = await Promise.all(['ownerOf', 'tokenURI', 'getAgentWallet'].map((functionName) => pub.readContract({ address: REG, abi, functionName, args: [id] })));
  if (own.toLowerCase() !== principal.address.toLowerCase() || tu !== uri || w.toLowerCase() !== a.wallet.toLowerCase()) throw new Error(`${name}: registry entry mismatch ${own} ${tu} ${w}`);
  console.log(`${name}: verified agentId ${id}; ENS text = 1; owner ${own}; agentWallet ${w}`);
}
console.log(`total gas (recorded steps) ${total}`);
