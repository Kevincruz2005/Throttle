import { parseAbi } from 'viem';

// copied from scripts/lib.js (that file has top-level side effects); `consent` added from ThrottleGate.sol
export const gateAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'struct Mandate { address admin; PoolKey pool; uint16 targetBps0; uint128 budget; uint16 maxImpactBps; uint16 devBps; uint128 floor; uint128 ceiling; uint128 step; uint32 epoch; uint16 decayBps; uint8 strikesMax; uint128 capacityUsed; }',
  'struct Seat { bool active; bool suspended; uint128 W; uint128 S; uint128 used; uint64 epochStart; uint128 credited; uint32 qualityAcc; uint16 qualityN; uint8 strikes; uint64 lastBlock; uint128 maxW; uint32 fills; uint32 agentFaults; uint32 marketFaults; uint128 minDev; }',
  'function mandateOf(uint256 id) view returns (Mandate)',
  'function seatOf(uint256 id, address account) view returns (Seat)',
  'function consent(uint256 id, address account) view returns (bool)',
  'function swapEscalated(uint256 id, bool zeroForOne, uint128 amountIn, uint128 minOut, uint64 deadline) returns (uint256)',
  'function swap(uint256 id, bool zeroForOne, uint128 amountIn, uint128 minOut, uint64 deadline) returns (bool, uint256)',
]);
export const erc20Abi = parseAbi(['function balanceOf(address) view returns (uint256)']);
export const hookAbi = parseAbi(['function twapTick(bytes32 id) view returns (int24 tick, bool ok)']);
export const stateViewAbi = parseAbi([
  'function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
  'function getLiquidity(bytes32 poolId) view returns (uint128 liquidity)',
]);
export const quoterAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }',
  'function quoteExactInputSingle(QuoteExactSingleParams params) returns (uint256 amountOut, uint256 gasEstimate)',
]);
export const routerHookAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'function congestion(PoolKey key) view returns (uint24 congestingFee, int24 deviation, uint32 blockTicksUsed, uint32 blockCapTicks)',
  'function baseFee() view returns (uint24)',
]);
