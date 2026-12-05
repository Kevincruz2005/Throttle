// ERC-8004 reputation from the gate: deploy ThrottleAttestor (no owner, no settings), then attest steady, slicer and the retired,
// suspended llm once. Each
// attestation posts the window the gate lets the agent use now to the official ERC-8004 Reputation Registry, as feedback from the
// attestor's address. Anyone may call attest again once per mandate epoch; these steps record the first ones.
//   node --env-file=.env scripts/attest.js      (after `forge build`; resumable steps attestor_deploy, attest_<label>)
import { readFileSync } from 'node:fs';
import { decodeEventLog, keccak256, parseAbi, toHex } from 'viem';
import { principal, pub, dep, step, log, gateAbi } from './lib.js';

const IDENTITY = '0x8004A818BFB912233c491871b3d84c89A494BD9e', REPUTATION = '0x8004B663056A597Dffe9eCcC1965A193B7388713';
const art = JSON.parse(readFileSync(new URL('../contracts/out/ThrottleAttestor.sol/ThrottleAttestor.json', import.meta.url), 'utf8'));
const repAbi = parseAbi([
  'event NewFeedback(uint256 indexed agentId, address indexed clientAddress, uint64 feedbackIndex, int128 value, uint8 valueDecimals, string indexed indexedTag1, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)',
  'function getSummary(uint256 agentId, address[] clientAddresses, string tag1, string tag2) view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)',
  'function getLastIndex(uint256 agentId, address clientAddress) view returns (uint64)',
  'function readFeedback(uint256 agentId, address clientAddress, uint64 feedbackIndex) view returns (int128 value, uint8 valueDecimals, string tag1, string tag2, bool isRevoked)',
]);
const resAbi = parseAbi(['function bindings(bytes32) view returns (uint256 mandateId, address account, address agentWallet)']);

const deployed = await step('attestor_deploy', async () => {
  const hash = await principal.walletClient.deployContract({ abi: art.abi, bytecode: art.bytecode.object, args: [dep.core.ensResolver.address, IDENTITY, REPUTATION] });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success' || !r.contractAddress) throw new Error(`deploy failed: ${hash}`);
  log(`DEPLOY ThrottleAttestor ${r.contractAddress} (ERC-8004 reputation from the gate; no owner)`, 'PRINCIPAL', hash);
  return { address: r.contractAddress, tx: hash, gasUsed: r.gasUsed };
});
const attestor = deployed.address;

for (const label of ['steady', 'slicer', 'llm']) { // llm: suspended, so 0 though the gate keeps its W
  const agentId = BigInt(dep.core[`erc8004_${label}`].agentId);
  await step(`attest_${label}`, async () => {
    const { request } = await pub.simulateContract({ account: principal.walletClient.account, address: attestor, abi: art.abi, functionName: 'attest', args: [label, agentId] });
    const hash = await principal.walletClient.writeContract(request);
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`attest reverted: ${hash}`);
    const ev = r.logs.filter((l) => l.address.toLowerCase() === REPUTATION.toLowerCase()).map((l) => decodeEventLog({ abi: repAbi, ...l }))[0];
    if (!ev) throw new Error(`no NewFeedback in ${hash}`);
    const { value, tag2, feedbackIndex } = ev.args;
    log(`ATTEST ${label} (ERC-8004 agent ${agentId}): throttle.window ${value} (6 dp), ${tag2}, feedback #${feedbackIndex}`, 'anyone → ThrottleAttestor → ReputationRegistry', hash);
    return { agentId: String(agentId), value: String(value), status: tag2, feedbackIndex: String(feedbackIndex), tx: hash, gasUsed: r.gasUsed, block: String(r.blockNumber) };
  });

  // read back from the registry, filtered by the attestor's address as ERC-8004 readers must, and compare with the gate
  const [[mandateId, account], last] = await Promise.all([
    pub.readContract({ address: dep.core.ensResolver.address, abi: resAbi, functionName: 'bindings', args: [keccak256(toHex(label))] }),
    pub.readContract({ address: REPUTATION, abi: repAbi, functionName: 'getLastIndex', args: [agentId, attestor] }),
  ]);
  const [fb, seat, [count]] = await Promise.all([
    pub.readContract({ address: REPUTATION, abi: repAbi, functionName: 'readFeedback', args: [agentId, attestor, last] }),
    pub.readContract({ address: dep.core.deploy.gate, abi: gateAbi, functionName: 'seatOf', args: [mandateId, account] }),
    pub.readContract({ address: REPUTATION, abi: repAbi, functionName: 'getSummary', args: [agentId, [attestor], 'throttle.window', ''] }),
  ]);
  const usable = seat.active && !seat.suspended ? seat.W : 0n;
  if (fb[0] !== usable || fb[2] !== 'throttle.window') throw new Error(`${label}: feedback ${fb[0]} ${fb[2]} vs gate ${usable}`);
  console.log(`${label}: ERC-8004 agent ${agentId} ← ${attestor}: throttle.window ${fb[0]} = what the gate lets it use (W ${seat.W}), ${fb[3]}, ${count} attestation(s)`);
}
