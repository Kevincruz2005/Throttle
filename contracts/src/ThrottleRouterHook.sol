// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {ThrottleHook} from "./ThrottleHook.sol";
import {ThrottleGate, Seat} from "./ThrottleGate.sol";

/// @notice ThrottleHook on a dynamic-fee pool that gives congestion feedback through price, like a TCP router: every
/// swap pays more the further it pushes spot from the TWAP and the more the price already moved this block, and gate
/// flow is hard-capped per block. TWAP ring, deviation and impact checks are the parent's, unchanged.
///
/// Fee, in pips (1e6 = 100%), all integer, computed before the swap from the pre-swap state:
///   d = spot - twap in ticks (0 when the TWAP is not live); u = ticks the price moved earlier this block (all swaps).
///   congesting = moves spot further from the TWAP, or d == 0 (zeroForOne lowers the tick: zeroForOne && d <= 0,
///   !zeroForOne && d >= 0); otherwise restoring.
///   congesting:            fee = min(maxFee, baseFee + devSlope * |d| + useSlope * u)
///   restoring, public:     fee = min(maxFee, baseFee + useSlope * u)
///   restoring, gate seat with strikes == 0 and not suspended: fee = baseFee * discountBps / 10_000
/// |d| <= 2 * 887272 and u <= 2^32 - 1 with uint24 slopes, so the uint256 sums cannot overflow.
/// Gate flow is refused when this block's ticks moved (including this swap) exceed blockCapTicks; public flow is
/// never refused by the cap, only priced.
contract ThrottleRouterHook is ThrottleHook {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    // keccak256("throttle.routerhook.swap"): pre-swap tick, twap, fee and direction class, packed for afterSwap
    bytes32 internal constant SWAP_SLOT = 0x54c6f241b43edfc25b70915fabf495a95b03de06c403b4c5e95906418688a46b;

    struct Usage {
        uint64 blockNumber;
        uint32 ticksUsed;
    }

    uint24 public immutable baseFee;
    uint24 public immutable devSlope; // pips per tick of |spot - twap|
    uint24 public immutable useSlope; // pips per tick already moved this block
    uint24 public immutable maxFee;
    uint16 public immutable discountBps; // share of baseFee a clean gate seat pays when restoring
    uint32 public immutable blockCapTicks;

    mapping(PoolId => Usage) public usage;

    struct Priced { // SwapPriced fields, in memory to stay under the legacy codegen stack limit
        uint256 mandateId;
        address account;
        bool zeroForOne;
        int24 preTick;
        int24 postTick;
        int24 twapTick;
        uint24 feePips;
        uint32 blockTicksUsed;
        bool restoring;
    }

    error NotDynamicFee();
    error BadFeeConfig();

    event SwapPriced(
        PoolId indexed poolId,
        address indexed sender,
        uint256 mandateId,
        address account,
        bool zeroForOne,
        int24 preTick,
        int24 postTick,
        int24 twapTick,
        uint24 feePips,
        uint32 blockTicksUsed,
        bool restoring
    );

    constructor(
        IPoolManager pm,
        address gate_,
        address initializer_,
        uint24 baseFee_,
        uint24 devSlope_,
        uint24 useSlope_,
        uint24 maxFee_,
        uint16 discountBps_,
        uint32 blockCapTicks_
    ) ThrottleHook(pm, gate_, initializer_) {
        if (maxFee_ > LPFeeLibrary.MAX_LP_FEE || baseFee_ > maxFee_ || discountBps_ > 10_000) revert BadFeeConfig();
        baseFee = baseFee_;
        devSlope = devSlope_;
        useSlope = useSlope_;
        maxFee = maxFee_;
        discountBps = discountBps_;
        blockCapTicks = blockCapTicks_;
    }

    /// @notice What a congesting public swap would pay now, plus the inputs agents need to back off. Matches the fee of
    /// the next swap except when that swap's ring write changes the TWAP window (ring full or still warming up).
    function congestion(PoolKey calldata key) external view returns (uint24, int24, uint32, uint32) {
        PoolId id = key.toId();
        (, int24 spot,,) = poolManager.getSlot0(id);
        (, int24 d) = _deviation(id, spot);
        uint32 u = _used(id);
        return (_fee(d, u), d, u, blockCapTicks);
    }

    function _beforeInitialize(address sender, PoolKey calldata key, uint160 sqrtP)
        internal
        view
        override
        returns (bytes4 sel)
    {
        sel = super._beforeInitialize(sender, key, sqrtP);
        if (key.fee != LPFeeLibrary.DYNAMIC_FEE_FLAG) revert NotDynamicFee();
    }

    function _beforeSwap(address sender, PoolKey calldata key, SwapParams calldata params, bytes calldata hookData)
        internal
        override
        returns (bytes4 sel, BeforeSwapDelta delta, uint24)
    {
        (sel, delta,) = super._beforeSwap(sender, key, params, hookData); // ring write, gate deviation check
        PoolId id = key.toId();
        (, int24 pre,,) = poolManager.getSlot0(id);
        (int24 twap, int24 d) = _deviation(id, pre);
        bool restoring = params.zeroForOne ? d > 0 : d < 0;
        uint24 fee;
        if (restoring && sender == gate && _clean(hookData)) fee = uint24(uint256(baseFee) * discountBps / 10_000);
        else fee = _fee(restoring ? int24(0) : d, _used(id));

        uint256 packed = uint256(uint24(pre)) | (uint256(uint24(twap)) << 24) | (uint256(fee) << 48)
            | (restoring ? uint256(1) << 72 : 0);
        bytes32 slot = SWAP_SLOT;
        assembly ("memory-safe") {
            tstore(slot, packed)
        }
        return (sel, delta, fee | LPFeeLibrary.OVERRIDE_FEE_FLAG);
    }

    function _afterSwap(
        address sender,
        PoolKey calldata key,
        SwapParams calldata params,
        BalanceDelta balanceDelta,
        bytes calldata hookData
    ) internal override returns (bytes4 sel, int128 r) {
        (sel, r) = super._afterSwap(sender, key, params, balanceDelta, hookData); // gate impact check, SwapObserved
        _record(key.toId(), sender, params.zeroForOne, hookData);
    }

    /// @dev Adds this swap's tick movement to the block counter, enforces the gate cap, emits SwapPriced.
    function _record(PoolId id, address sender, bool zeroForOne, bytes calldata hookData) internal {
        Priced memory p;
        p.zeroForOne = zeroForOne;
        bytes32 slot = SWAP_SLOT;
        uint256 packed;
        assembly ("memory-safe") {
            packed := tload(slot)
        }
        (p.preTick, p.twapTick, p.feePips, p.restoring) =
            (int24(uint24(packed)), int24(uint24(packed >> 24)), uint24(packed >> 48), packed >> 72 != 0);
        (, p.postTick,,) = poolManager.getSlot0(id);
        uint256 used = uint256(_used(id))
            + uint256(int256(p.postTick > p.preTick ? p.postTick - p.preTick : p.preTick - p.postTick));
        if (used > type(uint32).max) used = type(uint32).max;
        p.blockTicksUsed = uint32(used);
        usage[id] = Usage(uint64(block.number), p.blockTicksUsed);

        if (sender == gate) {
            // reuses the parent's error so the deployed gate classifies it as IMPACT_EXCEEDED (args: ticks, cap)
            if (used > blockCapTicks) revert ImpactExceeded(used, blockCapTicks);
            (p.mandateId, p.account,,) = abi.decode(hookData, (uint256, address, uint16, uint16));
        }
        emit SwapPriced(
            id,
            sender,
            p.mandateId,
            p.account,
            p.zeroForOne,
            p.preTick,
            p.postTick,
            p.twapTick,
            p.feePips,
            p.blockTicksUsed,
            p.restoring
        );
    }

    /// @dev Congesting fee for deviation d after u ticks this block; a restoring public swap passes d = 0.
    function _fee(int24 d, uint32 u) internal view returns (uint24) {
        uint256 ad = d < 0 ? uint256(-int256(d)) : uint256(int256(d));
        uint256 f = uint256(baseFee) + uint256(devSlope) * ad + uint256(useSlope) * u;
        return f > maxFee ? maxFee : uint24(f);
    }

    /// @dev (twap, spot - twap); a TWAP that is not live reads as spot, so d = 0.
    function _deviation(PoolId id, int24 spot) internal view returns (int24 twap, int24 d) {
        (int24 t, bool ok) = twapTick(id);
        twap = ok ? t : spot;
        d = spot - twap;
    }

    function _used(PoolId id) internal view returns (uint32) {
        Usage memory u = usage[id];
        return u.blockNumber == block.number ? u.ticksUsed : 0;
    }

    function _clean(bytes calldata hookData) internal view returns (bool) {
        (uint256 mandateId, address account,,) = abi.decode(hookData, (uint256, address, uint16, uint16));
        Seat memory s = ThrottleGate(gate).seatOf(mandateId, account);
        return s.strikes == 0 && !s.suspended;
    }
}
