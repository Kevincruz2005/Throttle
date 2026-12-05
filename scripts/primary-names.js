// ENS primary names for the agents' signing keys, so the key that signs an agent's trades reads back as its name (and a rotated-out
// key does not: its forward record moved to the new key).
//   node --env-file=.env scripts/primary-names.js      (resumable steps primaryFund_<label>, primaryName_<label>)
// Per agent: the principal sends the wallet a little Sepolia ETH, then the wallet calls ReverseRegistrar.setName on itself.
// The ENSv1 ReverseRegistrar stays the write path under ENSv2; the Universal Resolver reads it and checks the name resolves back.
import { parseAbi, parseEther } from 'viem';
import { getEnsName } from 'viem/actions';
import { clients } from '../relayer/bloxchain.js';
import { env, principal, pub, dep, step, log } from './lib.js';

const REVERSE_REGISTRAR = '0xA0a1AbcDAe1a2a4A2EF8e9113Ff0e02DD81DC0C6'; // owner of addr.reverse in the ENS registry on Sepolia
const UR = dep.ens.ensv2.UniversalResolver, FUND = parseEther('0.001');
const abi = parseAbi(['function setName(string name) returns (bytes32)']);
const agents = { steady: env.AGENT_STEADY_PK, slicer: env.AGENT_SLICER_PK };

for (const [label, pk] of Object.entries(agents)) {
  const name = `${label}.${dep.ens.name}`, w = clients(env.SEPOLIA_RPC_URL, pk);
  await step(`primaryFund_${label}`, async () => {
    const hash = await principal.walletClient.sendTransaction({ to: w.address, value: FUND });
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`fund reverted: ${hash}`);
    log(`FUND ${label} signing key ${w.address} with ${FUND} wei for its primary-name tx`, 'PRINCIPAL → agent wallet', hash);
    return { wallet: w.address, tx: hash, gasUsed: r.gasUsed };
  });
  await step(`primaryName_${label}`, async () => {
    const { request } = await pub.simulateContract({ account: w.walletClient.account, address: REVERSE_REGISTRAR, abi, functionName: 'setName', args: [name] });
    const hash = await w.walletClient.writeContract(request);
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`setName reverted: ${hash}`);
    log(`PRIMARY NAME ${w.address} → ${name}`, 'agent wallet → ReverseRegistrar', hash);
    return { wallet: w.address, tx: hash, gasUsed: r.gasUsed };
  });
  const got = await getEnsName(pub, { address: w.address, universalResolverAddress: UR });
  if (got !== name) throw new Error(`${w.address} reads back as ${got}, expected ${name}`);
  console.log(`${w.address} ↔ ${name}`);
}
if (env.AGENT_STEADY_OLD_PK) { // the rotated-out key: no name, because steady's forward record now points to the new key
  const old = clients(env.SEPOLIA_RPC_URL, env.AGENT_STEADY_OLD_PK).address;
  console.log(`old steady key ${old} → ${await getEnsName(pub, { address: old, universalResolverAddress: UR })}`);
}
