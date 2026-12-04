import { createPublicClient, http, parseAbi } from 'viem';
import { sepolia } from 'viem/chains';

export const makePublicClient = (rpcUrl) => createPublicClient({ chain: sepolia, transport: http(rpcUrl, { batch: true, retryCount: 3 }) });

export const gateAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'struct Mandate { address admin; PoolKey pool; uint16 targetBps0; uint128 budget; uint16 maxImpactBps; uint16 devBps; uint128 floor; uint128 ceiling; uint128 step; uint32 epoch; uint16 decayBps; uint8 strikesMax; uint128 capacityUsed; }',
  'struct Seat { bool active; bool suspended; uint128 W; uint128 S; uint128 used; uint64 epochStart; uint128 credited; uint32 qualityAcc; uint16 qualityN; uint8 strikes; uint64 lastBlock; uint128 maxW; uint32 fills; uint32 agentFaults; uint32 marketFaults; uint128 minDev; }',
  'function mandateOf(uint256 id) view returns (Mandate)',
  'function seatOf(uint256 id, address account) view returns (Seat)',
  'function consent(uint256 id, address account) view returns (bool)',
  'function capacity(uint256 id) view returns (uint256)',
  'event WindowChanged(uint256 indexed mandateId, address indexed account, uint128 oldW, uint128 newW, uint128 S, string why)',
  'event Suspended(uint256 indexed mandateId, address indexed account)',
]);
export const registryAbi = parseAbi(['function tokenURI(uint256) view returns (string)', 'function getAgentWallet(uint256) view returns (address)']);
