// Replace the parent name's subregistry with one the steward can prune: a fresh ENSv2 UserRegistry where PRINCIPAL holds
// REGISTRAR|UNREGISTER (+ their admin roles) and STEWARD holds REGISTRAR|UNREGISTER only. The four subnames are registered
// on it first (resolver = ThrottleResolver, as setup-ens.js), THEN the parent is switched in one tx, so they never stop resolving.
//   node --env-file=.env scripts/ens-registry.js     (live only after the human gate; resumable, step keys ensReg_*; needs STEWARD_PK)
// Role bits and unregister(): ENS UserRegistry 0x0822d199…, src/registry/libraries/RegistryRolesLib.sol, PermissionedRegistry.sol.
import { encodeFunctionData, keccak256, parseAbi, toBytes } from 'viem';
import { getEnsAddress, getEnsText } from 'viem/actions';
import { clients } from '../relayer/bloxchain.js';
import { env, principal, pub, dep, step, log } from './lib.js';

if (!env.STEWARD_PK) throw new Error('STEWARD_PK is not set: add a fresh key as STEWARD_PK to .env and fund its address with ~0.01 Sepolia ETH (it only sends unregister txs), then rerun');
const steward = clients(env.SEPOLIA_RPC_URL, env.STEWARD_PK).address;
const PARENT = dep.ens.name.replace(/\.eth$/, '');
const { ETHRegistry: REGISTRY, UniversalResolver: UR } = dep.ens.ensv2;
const FACTORY = '0xda70306c98e97ece36f997a21368e53298572991';
const USER_REGISTRY_IMPL = '0x0822d199699f0a9d378617817a1439663234a126'; // its unregister() also clears the resolver
const REGISTRAR = 1n, UNREGISTER = 1n << 12n, SET_RESOLVER = 1n << 24n, ADMIN = (r) => r << 128n;
const PRINCIPAL_ROLES = REGISTRAR | UNREGISTER | ADMIN(REGISTRAR | UNREGISTER), STEWARD_ROLES = UNREGISTER; // remove-only: with REGISTRAR it could claim any free or pruned label for any owner and resolver
const resolver = dep.core.ensResolver.address;
const labels = ['mandate-1', 'steady', 'slicer', 'llm'];
const regAbi = parseAbi([
  'function findOwner(string) view returns (address)', 'function findTokenId(string) view returns (uint256)',
  'function getState(uint256) view returns ((uint8 status, uint64 expiry, address latestOwner, uint256 tokenId, uint256 resource))',
  'function setSubregistry(uint256 tokenId, address registry)', 'function getSubregistry(string) view returns (address)',
  'function register(string label, address owner, address registry, address resolver, uint256 roles, uint64 expiry) returns (uint256)',
  'function getResolver(string) view returns (address)', 'function roles(uint256 resource, address account) view returns (uint256)',
]);
const factoryAbi = parseAbi(['function deployProxy(address impl, uint256 salt, bytes data) returns (address)']);
const initAbi = parseAbi(['function initialize((address account, uint256 roles)[] grants)']);

if ((await pub.readContract({ address: REGISTRY, abi: regAbi, functionName: 'findOwner', args: [PARENT] })).toLowerCase() !== principal.address.toLowerCase()) throw new Error(`${PARENT}.eth is not owned by Principal`);
const send = async (req) => {
  const { request, result } = await pub.simulateContract({ account: principal.walletClient.account, ...req });
  const hash = await principal.walletClient.writeContract(request);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${req.functionName} reverted: ${hash}`);
  return { hash, result, gasUsed: r.gasUsed };
};

// what every ENS client sees, read through the Universal Resolver (compared before vs after the switch)
const snapshot = async () => Object.fromEntries(await Promise.all(labels.map(async (label) => {
  const name = `${label}.${PARENT}.eth`, ensip25 = dep.core[`erc8004_${label}`]?.key;
  const keys = label === 'mandate-1' ? ['throttle.capacity', 'agent-context'] : ['throttle.window', 'throttle.status', 'agent-context', ensip25, 'agent-endpoint[web]'];
  const vals = await Promise.all(keys.map((key) => getEnsText(pub, { name, key, universalResolverAddress: UR }).catch(() => null)));
  const addr = await getEnsAddress(pub, { name, universalResolverAddress: UR }).catch(() => null);
  return [name, { addr, ...Object.fromEntries(keys.map((k, i) => [k, vals[i]])) }];
})));
const switched = !!dep.core.ensReg_setSubregistry; // on a rerun after a prune, a pruned name no longer resolves: compare only
const before = await snapshot(); // addr is not required: mandate-1 has no wallet
if (!switched) for (const [name, { addr: _, ...r }] of Object.entries(before)) if (Object.values(r).some((v) => v == null)) throw new Error(`${name} does not resolve fully before the switch: ${JSON.stringify(r)}`);

const tokenId = await pub.readContract({ address: REGISTRY, abi: regAbi, functionName: 'findTokenId', args: [PARENT] });
const { expiry } = await pub.readContract({ address: REGISTRY, abi: regAbi, functionName: 'getState', args: [tokenId] });

const registry = (await step('ensReg_registry', async () => {
  const previous = await pub.readContract({ address: REGISTRY, abi: regAbi, functionName: 'getSubregistry', args: [PARENT] });
  const init = encodeFunctionData({ abi: initAbi, functionName: 'initialize', args: [[{ account: principal.address, roles: PRINCIPAL_ROLES }, { account: steward, roles: STEWARD_ROLES }]] });
  const { hash, result, gasUsed } = await send({ address: FACTORY, abi: factoryAbi, functionName: 'deployProxy', args: [USER_REGISTRY_IMPL, BigInt(keccak256(toBytes(`${PARENT}.eth/fleet`))), init] });
  log(`deploy UserRegistry ${result} for ${PARENT}.eth subnames (steward ${steward} may unregister; replaces ${previous})`, 'PRINCIPAL', hash);
  return { address: result, previous, impl: USER_REGISTRY_IMPL, steward, tx: hash, gasUsed };
})).address;

for (const label of labels) {
  await step(`ensReg_register_${label}`, async () => {
    const { hash, gasUsed } = await send({ address: registry, abi: regAbi, functionName: 'register',
      args: [label, principal.address, '0x0000000000000000000000000000000000000000', resolver, SET_RESOLVER | ADMIN(SET_RESOLVER), expiry] });
    log(`register ${label}.${PARENT}.eth on the new UserRegistry (resolver = ThrottleResolver)`, 'PRINCIPAL → UserRegistry', hash);
    return { tx: hash, gasUsed };
  });
}

await step('ensReg_setSubregistry', async () => {
  const { hash, gasUsed } = await send({ address: REGISTRY, abi: regAbi, functionName: 'setSubregistry', args: [tokenId, registry] });
  log(`setSubregistry(${PARENT}.eth → UserRegistry ${registry})`, 'PRINCIPAL → ETHRegistry', hash);
  return { tx: hash, gasUsed };
});

// verify: parent points here, roles are as intended, and every name resolves with the same records as before
const sub = await pub.readContract({ address: REGISTRY, abi: regAbi, functionName: 'getSubregistry', args: [PARENT] });
if (sub.toLowerCase() !== registry.toLowerCase()) throw new Error(`${PARENT}.eth subregistry is ${sub}, not ${registry}`);
const [pr, sr] = await Promise.all([principal.address, steward].map((a) => pub.readContract({ address: registry, abi: regAbi, functionName: 'roles', args: [0n, a] })));
if (pr !== PRINCIPAL_ROLES || sr !== STEWARD_ROLES) throw new Error(`unexpected root roles: principal ${pr}, steward ${sr}`);
if (!switched) for (const label of labels) {
  if ((await pub.readContract({ address: registry, abi: regAbi, functionName: 'getResolver', args: [label] })).toLowerCase() !== resolver.toLowerCase()) throw new Error(`${label}: resolver is not ThrottleResolver`);
}
const after = await snapshot();
for (const name of Object.keys(before)) {
  if (JSON.stringify(after[name]) !== JSON.stringify(before[name])) throw new Error(`${name} changed:\n before ${JSON.stringify(before[name])}\n after  ${JSON.stringify(after[name])}`);
  console.log(`${name}: unchanged ${JSON.stringify(after[name])}`);
}
console.log(`${PARENT}.eth subregistry ${registry} (was ${dep.core.ensReg_registry.previous}); steward ${steward} roles ${sr}`);
