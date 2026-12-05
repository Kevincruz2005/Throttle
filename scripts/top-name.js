// top.<parent>.eth: a name that always resolves to the fleet's best agent right now (ThrottleTopResolver: the active, unsuspended
// agent with the largest live window among the labels in mandate-1's `throttle.fleet` policy record).
//   node --env-file=.env scripts/top-name.js      (after `forge build`; resumable steps topName_resolver, topName_register)
// Two principal txs: deploy the resolver, register the `top` label in the fleet's UserRegistry pointing at it. No other name changes.
import { readFileSync } from 'node:fs';
import { parseAbi, toHex } from 'viem';
import { packetToBytes } from 'viem/ens';
import { getEnsAddress, getEnsText } from 'viem/actions';
import { principal, pub, dep, step, log } from './lib.js';

const PARENT = dep.ens.name.replace(/\.eth$/, ''), { ETHRegistry: REGISTRY, UniversalResolver: UR } = dep.ens.ensv2;
const SET_RESOLVER = 1n << 24n, ADMIN = (r) => r << 128n; // as scripts/ens-registry.js
const registry = dep.core.ensReg_registry.address, base = dep.core.ensResolver.address;
const art = JSON.parse(readFileSync(new URL('../contracts/out/ThrottleTopResolver.sol/ThrottleTopResolver.json', import.meta.url), 'utf8'));
const regAbi = parseAbi([
  'function findTokenId(string) view returns (uint256)',
  'function getState(uint256) view returns ((uint8 status, uint64 expiry, address latestOwner, uint256 tokenId, uint256 resource))',
  'function register(string label, address owner, address registry, address resolver, uint256 roles, uint64 expiry) returns (uint256)',
]);
const ens = { universalResolverAddress: UR }, name = (l) => `${l}.${PARENT}.eth`;

const deployed = await step('topName_resolver', async () => {
  const hash = await principal.walletClient.deployContract({ abi: art.abi, bytecode: art.bytecode.object, args: [base, toHex(packetToBytes(name('mandate-1')))] });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success' || !r.contractAddress) throw new Error(`deploy failed: ${hash}`);
  log(`DEPLOY ThrottleTopResolver ${r.contractAddress} (base ${base}, fleet from mandate-1 throttle.fleet)`, 'PRINCIPAL', hash);
  return { address: r.contractAddress, tx: hash, gasUsed: r.gasUsed };
});
const top = await pub.readContract({ address: deployed.address, abi: art.abi, functionName: 'top' });
if (!top) throw new Error('no eligible agent in the fleet');

await step('topName_register', async () => {
  const { expiry } = await pub.readContract({ address: REGISTRY, abi: regAbi, functionName: 'getState', args: [await pub.readContract({ address: REGISTRY, abi: regAbi, functionName: 'findTokenId', args: [PARENT] })] });
  const { request } = await pub.simulateContract({ account: principal.walletClient.account, address: registry, abi: regAbi, functionName: 'register',
    args: ['top', principal.address, '0x0000000000000000000000000000000000000000', deployed.address, SET_RESOLVER | ADMIN(SET_RESOLVER), expiry] });
  const hash = await principal.walletClient.writeContract(request);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`register reverted: ${hash}`);
  log(`REGISTER ${name('top')} → ThrottleTopResolver ${deployed.address}`, 'PRINCIPAL → fleet UserRegistry', hash);
  return { tx: hash, gasUsed: r.gasUsed };
});

// read back through the Universal Resolver, as any ENS client does
const [addr, label, w, want, wantW] = await Promise.all([
  getEnsAddress(pub, { name: name('top'), ...ens }), getEnsText(pub, { name: name('top'), key: 'throttle.top', ...ens }),
  getEnsText(pub, { name: name('top'), key: 'throttle.window', ...ens }),
  getEnsAddress(pub, { name: name(top), ...ens }), getEnsText(pub, { name: name(top), key: 'throttle.window', ...ens })]);
if (label !== top || addr?.toLowerCase() !== want?.toLowerCase() || w !== wantW) throw new Error(`read-back mismatch: ${label} ${addr} ${w} vs ${top} ${want} ${wantW}`);
console.log(`${name('top')} → ${top} (${addr}), throttle.window ${w}`);
