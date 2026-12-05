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
  'function createMandate(Mandate m) returns (uint256)', 'function enroll(uint256 id, address account)', 'function pause(uint256 id, address account)',
  'function reinstate(uint256 id, address account)', 'function setConsent(uint256 id, bool ok)', 'function setCeiling(uint256 id, uint128 c)', 'function setAcceptFrom(uint256 id, uint256 issuer, bool ok)',
  'function swap(uint256 id, bool zeroForOne, uint128 amountIn, uint128 minOut, uint64 deadline) returns (bool, uint256)',
  'function swapEscalated(uint256 id, bool zeroForOne, uint128 amountIn, uint128 minOut, uint64 deadline) returns (uint256)',
  'event MandateCreated(uint256 indexed mandateId, address indexed admin)',
  'event WindowChanged(uint256 indexed mandateId, address indexed account, uint128 oldW, uint128 newW, uint128 S, string why)',
  'event Suspended(uint256 indexed mandateId, address indexed account)',
]);
export const registryAbi = parseAbi(['function tokenURI(uint256) view returns (string)', 'function getAgentWallet(uint256) view returns (address)']);
export const reputationAbi = parseAbi(['function getLastIndex(uint256 agentId, address clientAddress) view returns (uint64)', 'function readFeedback(uint256 agentId, address clientAddress, uint64 feedbackIndex) view returns (int128 value, uint8 valueDecimals, string tag1, string tag2, bool isRevoked)']);
export const erc20Abi = parseAbi(['function approve(address,uint256) returns (bool)', 'function mint(address to, uint256 amount)', 'function owner() view returns (address)']);
export const accountAbi = parseAbi(['function owner() view returns (address)', 'function getRecovery() view returns (address)']);
