// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Test.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {CustomRevert} from "@uniswap/v4-core/src/libraries/CustomRevert.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {ThrottleHook} from "../../src/ThrottleHook.sol";
import {ThrottleRouterHook} from "../../src/ThrottleRouterHook.sol";
import {ThrottleGate, Seat, Reason, Fault} from "../../src/ThrottleGate.sol";
import {TestToken} from "../../src/test-tokens/TestToken.sol";
import {GateBase} from "./ThrottleGate.t.sol";

/// @dev GateBase with the pool on ThrottleRouterHook (dynamic fee) or, for comparisons, the static-fee ThrottleHook.
abstract contract RouterBase is GateBase {
    using StateLibrary for IPoolManager;

    uint24 constant BASE = 3000;
    uint24 constant DEV_SLOPE = 70; // congesting at |d| = 100 ticks: 3000 + 7000 = 10000 pips = 1%
    uint24 constant USE_SLOPE = 30; // a block at the 100-tick cap adds 0.3%
    uint24 constant MAX_FEE = 50_000;
    uint16 constant DISCOUNT = 5000;
    uint32 constant CAP = 100;
    uint160 constant FLAGS = uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG);

    ThrottleRouterHook rh;

    function _routerArgs() internal view returns (bytes memory) {
        return abi.encode(manager, address(gate), address(this), BASE, DEV_SLOPE, USE_SLOPE, MAX_FEE, DISCOUNT, CAP);
    }

    /// @dev fresh manager, tokens, gate and one pool: router hook + DYNAMIC_FEE_FLAG, or ThrottleHook + staticFee
    function _setUpPool(bool router, uint24 staticFee, uint256 liq) internal {
        deployFreshManagerAndRouters();
        tWETH = new TestToken("Test WETH", "tWETH", 18, address(this));
        tUSD = new TestToken("Test USD", "tUSD", 6, address(this));
        while (address(tUSD) > address(tWETH)) tUSD = new TestToken("Test USD", "tUSD", 6, address(this));
        gate = new ThrottleGate(manager);
        if (router) {
            address a = address(FLAGS | (uint160(0x6666) << 144));
            deployCodeTo("ThrottleRouterHook.sol:ThrottleRouterHook", _routerArgs(), a);
            rh = ThrottleRouterHook(a);
            hook = ThrottleHook(a);
        } else {
            hook = ThrottleHook(_deployHook());
        }
        for (uint256 i; i < 2; ++i) {
            TestToken t = i == 0 ? tUSD : tWETH;
            t.mint(address(this), 1e22);
            t.approve(address(modifyLiquidityRouter), type(uint256).max);
            t.approve(address(swapRouter), type(uint256).max);
        }
        (key, pid) = initPool(
            Currency.wrap(address(tUSD)),
            Currency.wrap(address(tWETH)),
            IHooks(address(hook)),
            router ? LPFeeLibrary.DYNAMIC_FEE_FLAG : staticFee,
            60,
            SQRT_PRICE_1_1
        );
        modifyLiquidityRouter.modifyLiquidity(
            key, ModifyLiquidityParams(TickMath.minUsableTick(60), TickMath.maxUsableTick(60), int256(liq), 0), ZERO_BYTES
        );
        mid = gate.createMandate(_cfg(key, 50, 1e16));
        _fund(agent);
        _fund(agent2);
        vm.roll(10);
        vm.warp(1000);
    }

    function _tick() internal view returns (int24 t) {
        (, t,,) = manager.getSlot0(pid);
    }

    /// @dev last SwapPriced and the fee the PoolManager actually charged on the last swap (0 if none was logged)
    function _last(Vm.Log[] memory logs) internal view returns (ThrottleRouterHook.Priced memory p, uint24 pmFee, bool seen) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(rh) && logs[i].topics[0] == ThrottleRouterHook.SwapPriced.selector) {
                p = abi.decode(logs[i].data, (ThrottleRouterHook.Priced));
                seen = true;
            }
            if (logs[i].emitter == address(manager) && logs[i].topics[0] == IPoolManager.Swap.selector) {
                (,,,,, pmFee) = abi.decode(logs[i].data, (int128, int128, uint160, uint128, int24, uint24));
            }
        }
    }

    function _pub(bool zfo, int256 amt) internal returns (ThrottleRouterHook.Priced memory p, uint24 pmFee) {
        vm.recordLogs();
        _outside(zfo, amt);
        bool seen;
        (p, pmFee, seen) = _last(vm.getRecordedLogs());
        assertTrue(seen, "SwapPriced");
        assertEq(p.feePips, pmFee, "event fee == charged fee");
    }

    function _agentSwap(address who, bool zfo, uint256 amt)
        internal
        returns (bool ok, ThrottleRouterHook.Priced memory p, uint24 pmFee)
    {
        vm.recordLogs();
        (ok,) = _swap(who, zfo, amt, 0);
        (p, pmFee,) = _last(vm.getRecordedLogs());
        if (ok) assertEq(p.feePips, pmFee, "event fee == charged fee");
    }

    function _congestingFee(int24 d, uint32 u) internal pure returns (uint24) {
        uint256 ad = d < 0 ? uint256(-int256(d)) : uint256(int256(d));
        uint256 f = BASE + DEV_SLOPE * ad + USE_SLOPE * uint256(u);
        return f > MAX_FEE ? MAX_FEE : uint24(f);
    }

    function _used() internal view returns (uint32 u) {
        (,, u,) = rh.congestion(key);
    }
}

contract ThrottleRouterHookTest is RouterBase {
    using StateLibrary for IPoolManager;

    function setUp() public {
        _setUpPool(true, 0, L);
        gate.enroll(mid, agent);
    }

    function innerSel(bytes calldata err) external pure returns (bytes4 inner) {
        require(bytes4(err[:4]) == CustomRevert.WrappedError.selector, "not wrapped");
        (,, bytes memory reason,) = abi.decode(err[4:], (address, bytes4, bytes, bytes));
        inner = bytes4(reason);
    }

    // ------------------------------------------------------------- config

    function test_permissionsFlagsAndConfig() public view {
        Hooks.Permissions memory p = rh.getHookPermissions();
        assertTrue(p.beforeInitialize && p.beforeSwap && p.afterSwap);
        assertFalse(
            p.afterInitialize || p.beforeAddLiquidity || p.afterAddLiquidity || p.beforeRemoveLiquidity
                || p.afterRemoveLiquidity || p.beforeDonate || p.afterDonate || p.beforeSwapReturnDelta
                || p.afterSwapReturnDelta || p.afterAddLiquidityReturnDelta || p.afterRemoveLiquidityReturnDelta
        );
        assertEq(uint160(address(rh)) & Hooks.ALL_HOOK_MASK, FLAGS);
        assertEq(rh.gate(), address(gate));
        assertEq(rh.initializer(), address(this));
        assertEq(rh.baseFee(), BASE);
        assertEq(rh.devSlope(), DEV_SLOPE);
        assertEq(rh.useSlope(), USE_SLOPE);
        assertEq(rh.maxFee(), MAX_FEE);
        assertEq(rh.discountBps(), DISCOUNT);
        assertEq(rh.blockCapTicks(), CAP);
        assertEq(gate.mandateOf(mid).pool.fee, LPFeeLibrary.DYNAMIC_FEE_FLAG); // the gate accepted the pool
    }

    function test_constructorRejectsBadFeeConfig() public {
        address a = address(FLAGS | (uint160(0x7777) << 144));
        bytes memory args =
            abi.encode(manager, address(gate), address(this), BASE, DEV_SLOPE, USE_SLOPE, uint24(1_000_001), DISCOUNT, CAP);
        vm.etch(a, abi.encodePacked(type(ThrottleRouterHook).creationCode, args));
        (bool ok, bytes memory ret) = a.call("");
        assertFalse(ok);
        assertEq(bytes4(ret), ThrottleRouterHook.BadFeeConfig.selector);
    }

    function test_initRefusesStaticFeePool() public {
        PoolKey memory k = PoolKey(key.currency0, key.currency1, 3000, 60, IHooks(address(rh)));
        try manager.initialize(k, SQRT_PRICE_1_1) {
            revert("expected revert");
        } catch (bytes memory err) {
            assertEq(this.innerSel(err), ThrottleRouterHook.NotDynamicFee.selector);
        }
    }

    function test_initRefusesNonInitializer() public {
        PoolKey memory k = PoolKey(key.currency0, key.currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, 10, IHooks(address(rh)));
        vm.prank(address(0xBAD));
        try manager.initialize(k, SQRT_PRICE_1_1) {
            revert("expected revert");
        } catch (bytes memory err) {
            assertEq(this.innerSel(err), ThrottleHook.NotInitializer.selector);
        }
    }

    // ------------------------------------------------------------- pricing

    function test_publicFeeAtRestIsBase() public {
        // no live TWAP (d = 0) and an empty block: both directions pay exactly the base fee
        (ThrottleRouterHook.Priced memory p, uint24 fee) = _pub(true, -1e12);
        assertEq(fee, BASE);
        assertEq(p.twapTick, p.preTick);
        assertFalse(p.restoring); // d = 0 counts as congesting, with a zero deviation term
        _next(12); // under MIN_INTERVAL: no second observation, the TWAP stays off
        (p, fee) = _pub(false, -1e12);
        assertEq(fee, BASE);
        assertFalse(p.restoring);
    }

    function test_congestingFeeGrowsWithDeviation() public {
        _warmTwap();
        _outside(true, -2e15); // ~40 ticks down
        _next(12);
        (uint24 cf1, int24 d1,,) = rh.congestion(key);
        assertLt(d1, -5);
        (, uint24 fee1) = _pub(true, -1e12); // congesting: further down
        assertEq(fee1, cf1);
        assertEq(fee1, _congestingFee(d1, 0));

        _outside(true, -2e15); // deeper
        _next(12);
        (, int24 d2,,) = rh.congestion(key);
        assertLt(d2, d1);
        (, uint24 fee2) = _pub(true, -1e12);
        assertEq(fee2, _congestingFee(d2, 0));
        assertGt(fee2, fee1);
    }

    function test_congestingFeeGrowsWithBlockUsage() public {
        _warmTwap();
        _outside(true, -5e14); // spot now below the lagging TWAP, so "down" is congesting
        uint24 prev;
        for (uint256 i; i < 4; ++i) {
            (uint24 cf, int24 d, uint32 u,) = rh.congestion(key);
            (ThrottleRouterHook.Priced memory p, uint24 fee) = _pub(true, -5e14); // same block, ~10 ticks each
            assertEq(fee, cf);
            assertEq(fee, _congestingFee(d, u));
            assertGt(fee, prev);
            assertEq(p.blockTicksUsed, u + uint32(uint24(p.preTick - p.postTick)));
            prev = fee;
        }
    }

    function test_feeCappedAtMax() public {
        _warmTwap();
        _outside(true, -5e16); // ~1000 ticks
        (, uint24 fee) = _pub(true, -1e12);
        assertEq(fee, MAX_FEE);
        _next(12);
        (, fee) = _pub(true, -1e12); // next block: deviation alone is past the cap
        assertEq(fee, MAX_FEE);
    }

    function test_restoringPublicPaysBasePlusUse() public {
        _warmTwap();
        _outside(true, -2e15);
        uint32 u = _used();
        assertGt(u, 30);
        (ThrottleRouterHook.Priced memory p, uint24 fee) = _pub(false, -1e12); // back up toward the TWAP
        assertTrue(p.restoring);
        assertEq(fee, BASE + USE_SLOPE * u);
        _next(12);
        (p, fee) = _pub(false, -1e12); // fresh block: no use term, deviation never charged to a restoring swap
        assertTrue(p.restoring);
        assertEq(fee, BASE);
    }

    function test_restoringCleanAgentGetsDiscount() public {
        _warmTwap();
        _outside(true, -2e15); // spot below the TWAP
        (bool ok, ThrottleRouterHook.Priced memory p, uint24 fee) = _agentSwap(agent, false, AMT / 2); // tWETH in: up
        assertTrue(ok);
        assertTrue(p.restoring);
        assertEq(fee, BASE * DISCOUNT / 10_000);
        assertEq(p.mandateId, mid);
        assertEq(p.account, agent);
    }

    function test_congestingCleanAgentPaysFullFee() public {
        _warmTwap();
        _outside(true, -2e15);
        (uint24 cf,,,) = rh.congestion(key);
        (bool ok, ThrottleRouterHook.Priced memory p, uint24 fee) = _agentSwap(agent, true, AMT / 10); // further down
        assertTrue(ok);
        assertFalse(p.restoring);
        assertEq(fee, cf);
        assertGt(fee, BASE);
    }

    function test_restoringDirtySeatGetsNoDiscount() public {
        _warmTwap();
        _swap(agent, false, AMT / 10, 0);
        _swap(agent, false, AMT / 10, 0); // same block: COOLDOWN agent fault, one strike
        assertEq(gate.seatOf(mid, agent).strikes, 1);
        _next(12);
        _outside(true, -2e15);
        uint32 u = _used();
        (bool ok, ThrottleRouterHook.Priced memory p, uint24 fee) = _agentSwap(agent, false, AMT / 10);
        assertTrue(ok);
        assertTrue(p.restoring);
        assertEq(fee, BASE + USE_SLOPE * u);
    }

    // ------------------------------------------------------------- per-block cap

    function test_gateSwapOverBlockCapRefusedAsImpactExceeded() public {
        _warmTwap();
        _outside(true, -4.3e15); // public flow is priced, never capped
        uint32 u = _used();
        assertGt(u, 80);
        assertLe(u, CAP); // the agent's own ~20-tick swap is what crosses the cap
        uint256 usd = tUSD.balanceOf(agent);
        uint256 weth = tWETH.balanceOf(agent);
        Seat memory s0 = gate.seatOf(mid, agent);

        vm.expectEmit(true, true, false, true, address(gate));
        emit ThrottleGate.Refused(mid, agent, Reason.IMPACT_EXCEEDED, Fault.MARKET_FAULT, AMT);
        (bool ok,) = _swap(agent, true, AMT, 0);
        assertFalse(ok);

        Seat memory s1 = gate.seatOf(mid, agent);
        assertEq(tUSD.balanceOf(agent), usd); // input refunded
        assertEq(tWETH.balanceOf(agent), weth);
        assertEq(s1.strikes, 0);
        assertEq(s1.W, s0.W);
        assertEq(s1.agentFaults, 0);
        assertEq(s1.marketFaults, s0.marketFaults + 1);
        assertEq(_used(), u); // the refused swap's ticks were rolled back
    }

    function test_publicSwapNeverRevertedByCap() public {
        _warmTwap();
        _outside(true, -5e16);
        assertGt(_used(), 5 * CAP);
        _outside(false, -5e16); // still fine, still the same block
        _outside(true, -1e12);
        assertGt(_used(), 15 * CAP);
    }

    function test_counterResetsNextBlock() public {
        _warmTwap();
        _outside(true, -4.3e15);
        assertGt(_used(), 80);
        _next(12);
        assertEq(_used(), 0);
        (bool ok,,) = _agentSwap(agent, true, AMT); // the same swap the cap refused one block earlier
        assertTrue(ok);
        (uint64 bn, uint32 t) = rh.usage(pid);
        assertEq(bn, block.number);
        assertGt(t, 10);
    }

    /// @dev the congesting direction for the current deviation (zeroForOne lowers the tick)
    function _congestingZfo() internal view returns (bool) {
        (, int24 d,,) = rh.congestion(key);
        return d <= 0;
    }

    function test_congestionMatchesChargedFee() public {
        _warmTwap();
        for (uint256 i; i < 3; ++i) {
            (uint24 cf,,,) = rh.congestion(key);
            (ThrottleRouterHook.Priced memory p, uint24 fee) = _pub(_congestingZfo(), -1e15);
            assertFalse(p.restoring);
            assertEq(fee, cf); // at rest, then with deviation and block use
        }
        _next(30);
        (uint24 c,,,) = rh.congestion(key);
        (bool ok,, uint24 agentFee) = _agentSwap(agent, _congestingZfo(), AMT / 10);
        assertTrue(ok);
        assertEq(agentFee, c); // clean agent, congesting: the advertised fee
    }

    function test_swapPricedFields() public {
        _warmTwap();
        _outside(true, -2e15);
        int24 pre = _tick();
        (, int24 d, uint32 u,) = rh.congestion(key);
        (bool ok, ThrottleRouterHook.Priced memory p,) = _agentSwap(agent, false, AMT / 2);
        assertTrue(ok);
        assertEq(p.mandateId, mid);
        assertEq(p.account, agent);
        assertFalse(p.zeroForOne);
        assertEq(p.preTick, pre);
        assertEq(p.postTick, _tick());
        assertEq(p.twapTick, pre - d);
        assertEq(p.feePips, BASE * DISCOUNT / 10_000);
        assertEq(p.blockTicksUsed, u + uint32(uint24(p.postTick - p.preTick)));
        assertTrue(p.restoring);

        // topics and the parent's SwapObserved
        _next(12);
        vm.recordLogs();
        _swap(agent, false, AMT / 10, 0);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool priced;
        bool observed;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(rh)) continue;
            if (logs[i].topics[0] == ThrottleRouterHook.SwapPriced.selector) {
                assertEq(logs[i].topics[1], PoolId.unwrap(pid));
                assertEq(logs[i].topics[2], bytes32(uint256(uint160(address(gate)))));
                priced = true;
            }
            if (logs[i].topics[0] == ThrottleHook.SwapObserved.selector) observed = true;
        }
        assertTrue(priced && observed);

        // public flow: no mandate, no account, sender is the router
        vm.recordLogs();
        _outside(true, -1e12);
        logs = vm.getRecordedLogs();
        (p,,) = _last(logs);
        assertEq(p.mandateId, 0);
        assertEq(p.account, address(0));
        assertTrue(p.zeroForOne);
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(rh)) {
                assertEq(logs[i].topics[2], bytes32(uint256(uint160(address(swapRouter)))));
                assertTrue(logs[i].topics[0] != ThrottleHook.SwapObserved.selector);
            }
        }
    }

    function test_gateSpotDeviatesStillWorks() public {
        _warmTwap();
        _outside(true, -3e16); // 6% push in the prior block
        _next(100);
        vm.expectEmit(true, true, false, true, address(gate));
        emit ThrottleGate.Refused(mid, agent, Reason.SPOT_DEVIATES, Fault.MARKET_FAULT, AMT / 10);
        (bool ok,) = _swap(agent, true, AMT / 10, 0);
        assertFalse(ok);
        assertEq(gate.seatOf(mid, agent).strikes, 0);
    }

    // ------------------------------------------------------------- fuzz

    function testFuzz_feeInRangeAndPublicNeverReverts(
        uint256 a1,
        uint256 a2,
        uint256 a3,
        bool z1,
        bool z2,
        bool z3,
        uint8 dt
    ) public {
        _warmTwap();
        uint256 lo = BASE * DISCOUNT / 10_000;
        (, uint24 f) = _pub(z1, -int256(bound(a1, 1, 1e18)));
        assertGe(f, BASE);
        assertLe(f, MAX_FEE);
        if (dt % 2 == 0) _next(dt);
        (, f) = _pub(z2, -int256(bound(a2, 1, 1e18)));
        assertGe(f, BASE);
        assertLe(f, MAX_FEE);
        (uint24 cf,,,) = rh.congestion(key);
        assertGe(cf, BASE);
        assertLe(cf, MAX_FEE);
        if (dt % 3 == 0) _next(uint256(dt) * 7);
        (bool ok,, uint24 g) = _agentSwap(agent, z3, bound(a3, 1, AMT));
        if (ok) {
            assertGe(g, lo);
            assertLe(g, MAX_FEE);
        }
    }
}
