// ENS names for the mandate and its agents: deploy ThrottleResolver, attach a UserRegistry to the parent name,
// register mandate-1 / steady / slicer / llm with the resolver, and bind each to its gate seat.
//   node --env-file=.env scripts/setup-ens.js     (live only after the human gate; resumable; run `forge build` first)
// Call sequence proven on a fork in contracts/test/fork/ThrottleResolverFork.t.sol (see docs/verification.md).
import { readFileSync } from 'node:fs';
import { encodeFunctionData, keccak256, parseAbi, toBytes } from 'viem';
import { getEnsAddress, getEnsText } from 'viem/actions';
import { env, principal, pub, dep, step, log } from './lib.js';

const PARENT = dep.ens.name.replace(/\.eth$/, ''); // the parent name lives in deployments/sepolia.json, not in code
const { ETHRegistry: REGISTRY, UniversalResolver: UR } = dep.ens.ensv2;
const FACTORY = '0xda70306c98e97ece36f997a21368e53298572991', USER_REGISTRY_IMPL = '0x9bd8a88719068d09ecee662f36c0e3856708366a';
const ROLE_REGISTRAR = 1n, ROLE_SET_RESOLVER = 1n << 24n, ADMIN = (r) => r << 128n;
const { gate } = dep.core.deploy;
const names = [
  { label: 'mandate-1', mandate: true, account: '0x0000000000000000000000000000000000000000', wallet: '0x0000000000000000000000000000000000000000' },
  { label: 'steady', account: dep.spike.account.address, wallet: env.AGENT_STEADY_ADDR },
  { label: 'slicer', account: dep.core.slicerAccount.address, wallet: env.AGENT_SLICER_ADDR },
  { label: 'llm', account: dep.core.llmAccount.address, wallet: env.AGENT_LLM_ADDR },
];
const regAbi = parseAbi([
  'function findOwner(string) view returns (address)', 'function findTokenId(string) view returns (uint256)',
  'function getState(uint256) view returns ((uint8 status, uint64 expiry, address latestOwner, uint256 tokenId, uint256 resource))',
  'function setSubregistry(uint256 tokenId, address registry)', 'function getSubregistry(string) view returns (address)',
]);
const factoryAbi = parseAbi(['function deployProxy(address impl, uint256 salt, bytes data) returns (address)']);
const userRegAbi = parseAbi(['function register(string label, address owner, address registry, address resolver, uint256 roles, uint64 expiry) returns (uint256)', 'function getResolver(string) view returns (address)']);
const initAbi = parseAbi(['function initialize((address account, uint256 roles)[] grants)']);
const resolverAbi = parseAbi(['function setBinding(string label, uint256 mandateId, address account, address agentWallet)']);

const owner = await pub.readContract({ address: REGISTRY, abi: regAbi, functionName: 'findOwner', args: [PARENT] });
if (owner.toLowerCase() !== principal.address.toLowerCase()) throw new Error(`${PARENT}.eth is not owned by Principal`);
const send = async (req) => {
  const { request, result } = await pub.simulateContract({ account: principal.walletClient.account, ...req });
  const hash = await principal.walletClient.writeContract(request);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${req.functionName} reverted: ${hash}`);
  return { hash, result, gasUsed: r.gasUsed };
};

const resolver = (await step('ensResolver', async () => {
  const art = JSON.parse(readFileSync(new URL('../contracts/out/ThrottleResolver.sol/ThrottleResolver.json', import.meta.url), 'utf8'));
  const hash = await principal.walletClient.deployContract({ abi: art.abi, bytecode: art.bytecode.object, args: [gate, REGISTRY, PARENT] });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success' || !r.contractAddress) throw new Error(`resolver deploy failed: ${hash}`);
  log(`deploy ThrottleResolver ${r.contractAddress} (ENSIP-10, live records from the gate)`, 'PRINCIPAL', hash);
  return { address: r.contractAddress, tx: hash, gasUsed: r.gasUsed };
})).address;

const subregistry = (await step('ensSubregistry', async () => {
  const init = encodeFunctionData({ abi: initAbi, functionName: 'initialize', args: [[{ account: principal.address, roles: ROLE_REGISTRAR | ADMIN(ROLE_REGISTRAR) }]] });
  const { hash, result, gasUsed } = await send({ address: FACTORY, abi: factoryAbi, functionName: 'deployProxy', args: [USER_REGISTRY_IMPL, BigInt(keccak256(toBytes(`${PARENT}.eth/agents`))), init] });
  log(`deploy UserRegistry ${result} for ${PARENT}.eth subnames (ENSv2 VerifiableFactory)`, 'PRINCIPAL', hash);
  return { address: result, tx: hash, gasUsed };
})).address;

await step('ensSetSubregistry', async () => {
  const tokenId = await pub.readContract({ address: REGISTRY, abi: regAbi, functionName: 'findTokenId', args: [PARENT] });
  const { hash, gasUsed } = await send({ address: REGISTRY, abi: regAbi, functionName: 'setSubregistry', args: [tokenId, subregistry] });
  log(`setSubregistry(${PARENT}.eth → UserRegistry)`, 'PRINCIPAL → ETHRegistry', hash);
  return { tx: hash, gasUsed };
});

const tokenId = await pub.readContract({ address: REGISTRY, abi: regAbi, functionName: 'findTokenId', args: [PARENT] });
const { expiry } = await pub.readContract({ address: REGISTRY, abi: regAbi, functionName: 'getState', args: [tokenId] });
for (const n of names) {
  await step(`ensRegister_${n.label}`, async () => {
    const { hash, gasUsed } = await send({ address: subregistry, abi: userRegAbi, functionName: 'register',
      args: [n.label, principal.address, '0x0000000000000000000000000000000000000000', resolver, ROLE_SET_RESOLVER | ADMIN(ROLE_SET_RESOLVER), expiry] });
    log(`register ${n.label}.${PARENT}.eth (resolver = ThrottleResolver)`, 'PRINCIPAL → UserRegistry', hash);
    return { tx: hash, gasUsed };
  });
  await step(`ensBind_${n.label}`, async () => {
    const { hash, gasUsed } = await send({ address: resolver, abi: resolverAbi, functionName: 'setBinding', args: [n.label, BigInt(dep.core.mandate.id), n.account, n.wallet] });
    log(`bind ${n.label}.${PARENT}.eth → mandate ${dep.core.mandate.id}${n.mandate ? '' : `, account ${n.account}, agent wallet ${n.wallet}`}`, 'PRINCIPAL → ThrottleResolver', hash);
    return { tx: hash, gasUsed };
  });
}

// read back through the Universal Resolver, the way any ENS client does
for (const n of names) {
  const name = `${n.label}.${PARENT}.eth`;
  const key = n.mandate ? 'throttle.capacity' : 'throttle.window';
  const [v, ctx, addr] = await Promise.all([
    getEnsText(pub, { name, key, universalResolverAddress: UR }),
    getEnsText(pub, { name, key: 'agent-context', universalResolverAddress: UR }),
    getEnsAddress(pub, { name, universalResolverAddress: UR }),
  ]);
  if (!v || !ctx?.includes(gate.toLowerCase())) throw new Error(`${name} does not resolve live records`);
  console.log(`${name}: ${key}=${v} addr=${addr} agent-context=${ctx}`);
}
