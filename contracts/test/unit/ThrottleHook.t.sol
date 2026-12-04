// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {Deployers} from "@uniswap/v4-core/test/utils/Deployers.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {CustomRevert} from "@uniswap/v4-core/src/libraries/CustomRevert.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {ThrottleHook} from "../../src/ThrottleHook.sol";
import {PriceMath} from "../../src/libraries/PriceMath.sol";

contract ThrottleHookTest is Test, Deployers {
    using StateLibrary for IPoolManager;

    ThrottleHook hook;
    PoolSwapTest gateRouter; // the "gate" sender
    PoolId id;
    uint256 constant MIN = 60; // hook MIN_INTERVAL

    PoolSwapTest.TestSettings settings = PoolSwapTest.TestSettings(false, false);

    function setUp() public {
        deployFreshManagerAndRouters(); // swapRouter = outside sender
        gateRouter = new PoolSwapTest(manager);
        deployMintAndApprove2Currencies();
        MockERC20(Currency.unwrap(currency0)).approve(address(gateRouter), type(uint256).max);
        MockERC20(Currency.unwrap(currency1)).approve(address(gateRouter), type(uint256).max);

        address hookAddr =
            address(uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG) | (uint160(0x4444) << 144));
        deployCodeTo("ThrottleHook.sol:ThrottleHook", abi.encode(manager, address(gateRouter), address(this)), hookAddr);
        hook = ThrottleHook(hookAddr);

        (key, id) = initPool(currency0, currency1, IHooks(hookAddr), 3000, 60, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity(
            key,
            ModifyLiquidityParams(TickMath.minUsableTick(60), TickMath.maxUsableTick(60), 1e18, 0),
            ZERO_BYTES
        );
        vm.roll(10);
        vm.warp(1000);
    }

    function _outside(bool zfo, int256 amt) internal {
        swapRouter.swap(key, _p(zfo, amt), settings, ZERO_BYTES);
    }

    function _p(bool zfo, int256 amt) internal pure returns (SwapParams memory) {
        return SwapParams(zfo, amt, zfo ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1);
    }

    function _gate(bool zfo, int256 amt, uint16 maxImpact, uint16 dev) internal {
        gateRouter.swap(key, _p(zfo, amt), settings, abi.encode(uint256(7), address(0xA11CE), maxImpact, dev));
    }

    function _next(uint256 dt) internal {
        vm.roll(block.number + 1);
        vm.warp(block.timestamp + dt);
    }

    /// two quiet observations (tick 0) so the TWAP is live
    function _warmTwap() internal {
        _outside(true, -1000);
        _next(100);
        _outside(false, -1000);
        _next(100);
    }

    function innerSel(bytes calldata err) external pure returns (bytes4 target, bytes4 inner) {
        require(bytes4(err[:4]) == CustomRevert.WrappedError.selector, "not wrapped");
        (, bytes4 sel, bytes memory reason,) = abi.decode(err[4:], (address, bytes4, bytes, bytes));
        target = sel;
        inner = bytes4(reason);
    }

    function _expectWrapped(bytes4 hookFn, bytes4 innerErr, bool zfo, int256 amt, uint16 maxImpact, uint16 dev)
        internal
    {
        try gateRouter.swap(key, _p(zfo, amt), settings, abi.encode(uint256(7), address(0xA11CE), maxImpact, dev)) {
            revert("expected revert");
        } catch (bytes memory err) {
            (bytes4 t, bytes4 i) = this.innerSel(err);
            assertEq(t, hookFn);
            assertEq(i, innerErr);
        }
    }

    function test_getters() public view {
        assertEq(hook.gate(), address(gateRouter));
        assertEq(hook.initializer(), address(this));
    }

    function test_initializeByNonInitializerReverts() public {
        PoolKey memory k2 = PoolKey(currency0, currency1, 500, 10, IHooks(address(hook)));
        vm.prank(address(0xBAD));
        vm.expectRevert();
        manager.initialize(k2, SQRT_PRICE_1_1);
        // the wrapped reason is NotInitializer
        vm.prank(address(0xBAD));
        try manager.initialize(k2, SQRT_PRICE_1_1) {
            revert("expected revert");
        } catch (bytes memory err) {
            (bytes4 t, bytes4 i) = this.innerSel(err);
            assertEq(t, IHooks.beforeInitialize.selector);
            assertEq(i, ThrottleHook.NotInitializer.selector);
        }
    }

    function test_outsideSwapRecordsOncePerIntervalAndRingWraps() public {
        _outside(true, -1000);
        _outside(false, -1000); // same block: no second record
        _next(MIN - 1);
        _outside(true, -1000); // 59 s later: still rate-limited
        (, uint8 c0,) = hook.meta(id);
        assertEq(c0, 1);
        for (uint256 i; i < 9; ++i) {
            _next(MIN);
            _outside(i % 2 == 0, -1000);
        }
        (uint8 idx, uint8 c, uint64 last) = hook.meta(id);
        assertEq(c, 8);
        assertEq(idx, 2); // 10 records total => 10 % 8
        assertEq(last, block.number);
        (uint32 newest,) = hook.obs(id, 1); // record 10 overwrote slot 1
        (uint32 oldest,) = hook.obs(id, 2); // oldest survivor is record 3
        assertEq(newest, block.timestamp);
        assertEq(oldest, block.timestamp - 7 * MIN);
    }

    function test_twapStaleEmitsAndSwapProceeds() public {
        _outside(true, -1000); // 1 obs; the gate swap shares the block so records nothing new
        vm.recordLogs();
        _gate(true, -1000, 1000, 100);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool found;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(hook) && logs[i].topics[0] == ThrottleHook.TwapStale.selector) found = true;
        }
        assertTrue(found);
        (, bool ok) = hook.twapTick(id);
        assertFalse(ok);
    }

    function test_gateSwapRevertsWhenSpotDeviates() public {
        _warmTwap();
        _outside(true, -5e16); // big push, recorded tick is the pre-swap one
        _next(100);
        _expectWrapped(IHooks.beforeSwap.selector, ThrottleHook.SpotDeviatesFromTwap.selector, true, -1000, 1000, 100);
    }

    function test_gateSwapRevertsOnImpactExceeded() public {
        _warmTwap();
        _expectWrapped(IHooks.afterSwap.selector, ThrottleHook.ImpactExceeded.selector, true, -1e16, 50, 100);
    }

    function test_gateSwapEmitsSwapObserved() public {
        _warmTwap();
        (uint160 pre,,,) = manager.getSlot0(id);
        vm.recordLogs();
        _gate(true, -1e15, 1000, 100);
        (uint160 post,,,) = manager.getSlot0(id);
        uint256 expected = PriceMath.impactBps(pre, post);
        assertGt(expected, 0);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool found;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(hook) && logs[i].topics[0] == ThrottleHook.SwapObserved.selector) {
                (uint256 mid, address acct, uint256 bps) = abi.decode(logs[i].data, (uint256, address, uint256));
                assertEq(mid, 7);
                assertEq(acct, address(0xA11CE));
                assertEq(bps, expected);
                found = true;
            }
        }
        assertTrue(found);
    }

    function test_twapTickHandComputed() public {
        _outside(true, -5e16); // records tick 0 at t=1000
        (, int24 x1,,) = manager.getSlot0(id);
        assertLt(x1, -100);
        _next(60);
        _outside(false, -1000); // records x1 (pre-swap tick) at t=1030
        (, int24 spot,,) = manager.getSlot0(id);
        vm.warp(1070);
        (int24 twap, bool ok) = hook.twapTick(id);
        assertTrue(ok);
        // backward: x1 held 1000..1060, live spot held 1060..1070
        int256 sum = int256(x1) * 60 + int256(spot) * 10;
        int256 e = sum / 70;
        if (sum % 70 != 0 && sum < 0) --e;
        assertEq(twap, int24(e));
    }

    function test_gateUnblocksAfterLastingMove() public {
        _warmTwap();
        _outside(true, -5e16); // lasting push, no further outside swaps
        _next(100);
        _expectWrapped(IHooks.beforeSwap.selector, ThrottleHook.SpotDeviatesFromTwap.selector, true, -1000, 1000, 100);
        _next(100_000); // live-spot term dominates the window
        _gate(true, -1000, 1000, 100);
    }

    function test_twapCompressionByDustSwapsFails() public {
        for (uint256 i; i < 8; ++i) {
            _outside(i % 2 == 0, -1000);
            _next(3600);
        }
        _outside(true, -5e16); // big push
        for (uint256 i; i < 8; ++i) {
            _next(12); // eight more blocks of dust swaps, 96 s in total
            _outside(true, -1000);
        }
        _next(12);
        _expectWrapped(IHooks.beforeSwap.selector, ThrottleHook.SpotDeviatesFromTwap.selector, true, -1000, 1000, 100);
    }
}
