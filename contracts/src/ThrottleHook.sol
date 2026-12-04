// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {BaseHook} from "@uniswap/v4-periphery/src/utils/BaseHook.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {PriceMath} from "./libraries/PriceMath.sol";

contract ThrottleHook is BaseHook {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    uint8 internal constant N = 8;
    uint32 public constant MIN_INTERVAL = 60;
    // keccak256("throttle.hook.prePrice")
    bytes32 internal constant PRE_PRICE_SLOT = 0x24ec56c40ca0d0b62e1d3512004df71f28b4afe7e2dd41e49190caf4cb223768;

    struct Obs {
        uint32 timestamp;
        int24 tick;
    }

    struct Meta {
        uint8 idx; // next write position
        uint8 count;
        uint64 lastBlock;
    }

    address public immutable gate;
    address public immutable initializer;

    mapping(PoolId => Obs[N]) public obs;
    mapping(PoolId => Meta) public meta;

    error NotInitializer();
    error SpotDeviatesFromTwap(int24 spot, int24 twap);
    error ImpactExceeded(uint256 bps, uint256 cap);

    event TwapStale(PoolId indexed poolId);
    event SwapObserved(uint256 mandateId, address account, uint256 impactBps);

    constructor(IPoolManager pm, address gate_, address initializer_) BaseHook(pm) {
        gate = gate_;
        initializer = initializer_;
    }

    function getHookPermissions() public pure override returns (Hooks.Permissions memory p) {
        p.beforeInitialize = true;
        p.beforeSwap = true;
        p.afterSwap = true;
    }

    function _beforeInitialize(address sender, PoolKey calldata, uint160) internal view virtual override returns (bytes4) {
        if (sender != initializer) revert NotInitializer();
        return this.beforeInitialize.selector;
    }

    function _beforeSwap(address sender, PoolKey calldata key, SwapParams calldata, bytes calldata hookData)
        internal
        virtual
        override
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        PoolId id = key.toId();
        (uint160 sqrtP, int24 spot,,) = poolManager.getSlot0(id);

        Meta memory m = meta[id];
        // rate-limited writes: dust swaps in consecutive blocks cannot rewrite the ring
        if (m.count == 0 || block.timestamp >= obs[id][(m.idx + N - 1) % N].timestamp + MIN_INTERVAL) {
            obs[id][m.idx] = Obs(uint32(block.timestamp), spot);
            meta[id] = Meta((m.idx + 1) % N, m.count < N ? m.count + 1 : N, uint64(block.number));
        }

        if (sender == gate) {
            (,, , uint16 devBps) = abi.decode(hookData, (uint256, address, uint16, uint16));
            (int24 twap, bool ok) = twapTick(id);
            if (!ok) {
                emit TwapStale(id);
            } else {
                int256 d = int256(spot) - int256(twap);
                if ((d < 0 ? -d : d) > int256(uint256(devBps))) revert SpotDeviatesFromTwap(spot, twap);
            }
            bytes32 slot = PRE_PRICE_SLOT;
            assembly ("memory-safe") {
                tstore(slot, sqrtP)
            }
        }
        return (this.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
    }

    function _afterSwap(address sender, PoolKey calldata key, SwapParams calldata, BalanceDelta, bytes calldata hookData)
        internal
        virtual
        override
        returns (bytes4, int128)
    {
        if (sender == gate) {
            (uint256 mandateId, address account, uint16 maxImpactBps,) =
                abi.decode(hookData, (uint256, address, uint16, uint16));
            bytes32 slot = PRE_PRICE_SLOT;
            uint160 pre;
            assembly ("memory-safe") {
                pre := tload(slot)
            }
            (uint160 post,,,) = poolManager.getSlot0(key.toId());
            uint256 bps = PriceMath.impactBps(pre, post);
            if (bps > maxImpactBps) revert ImpactExceeded(bps, maxImpactBps);
            emit SwapObserved(mandateId, account, bps);
        }
        return (this.afterSwap.selector, 0);
    }

    /// @notice Duration-weighted mean tick, attributed backward like Uniswap v3: an observation's tick is the
    /// pre-swap price, i.e. the price that held since the previous observation. The live spot covers the time
    /// since the newest write, so a lasting move is absorbed even if every gate swap reverts.
    function twapTick(PoolId id) public view returns (int24 tick, bool ok) {
        Meta memory m = meta[id];
        if (m.count < 2) return (0, false);
        uint256 first = (m.idx + N - m.count) % N;
        uint256 prevTs = obs[id][first].timestamp;
        uint256 total = block.timestamp - prevTs;
        if (total == 0) return (0, false);
        int256 sum;
        for (uint256 i = 1; i < m.count; ++i) {
            Obs memory o = obs[id][(first + i) % N];
            sum += int256(o.tick) * int256(uint256(o.timestamp) - prevTs);
            prevTs = o.timestamp;
        }
        (, int24 spot,,) = poolManager.getSlot0(id);
        sum += int256(spot) * int256(block.timestamp - prevTs);
        int256 t = sum / int256(total);
        if (sum < 0 && sum % int256(total) != 0) --t; // floor, as v3 consumers do
        return (int24(t), true);
    }
}
