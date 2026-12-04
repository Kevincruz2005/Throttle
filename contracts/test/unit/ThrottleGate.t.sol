// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {Deployers} from "@uniswap/v4-core/test/utils/Deployers.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {BeforeSwapDelta} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {ThrottleHook} from "../../src/ThrottleHook.sol";
import {ThrottleGate, Mandate, Seat, Reason, Fault} from "../../src/ThrottleGate.sol";
import {TestToken} from "../../src/test-tokens/TestToken.sol";
import {WindowMath} from "../../src/libraries/WindowMath.sol";
import {PriceMath} from "../../src/libraries/PriceMath.sol";

/// @dev A hook whose beforeSwap reverts with an error the gate does not know.
contract BoomHook {
    error Boom();

    address public gate;

    constructor(address g) {
        gate = g;
    }

    function twapTick(PoolId) external pure returns (int24, bool) {
        return (0, false);
    }

    function beforeSwap(address, PoolKey calldata, SwapParams calldata, bytes calldata)
        external
        pure
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        revert Boom();
    }
}

/// @dev Shared setup (also used by the invariant suite).
abstract contract GateBase is Test, Deployers {
    using StateLibrary for IPoolManager;

    uint256 internal constant AMT = 1e15;
    uint128 internal constant F = 1e15;
    uint256 internal constant L = 1e18;

    ThrottleGate gate;
    ThrottleHook hook;
    TestToken tUSD;
    TestToken tWETH;
    PoolId pid;
    uint256 mid;
    address agent = makeAddr("agent");
    address agent2 = makeAddr("agent2");
    PoolSwapTest.TestSettings settings = PoolSwapTest.TestSettings(false, false);

    function _setUpBase() internal {
        deployFreshManagerAndRouters();
        tWETH = new TestToken("Test WETH", "tWETH", 18, address(this));
        tUSD = new TestToken("Test USD", "tUSD", 6, address(this));
        while (address(tUSD) > address(tWETH)) tUSD = new TestToken("Test USD", "tUSD", 6, address(this)); // tUSD must be currency0
        gate = new ThrottleGate(manager);
        hook = ThrottleHook(_deployHook());
        for (uint256 i; i < 2; ++i) {
            TestToken t = i == 0 ? tUSD : tWETH;
            t.mint(address(this), 1e21);
            t.approve(address(modifyLiquidityRouter), type(uint256).max);
            t.approve(address(swapRouter), type(uint256).max);
        }
        (key, pid) = initPool(
            Currency.wrap(address(tUSD)), Currency.wrap(address(tWETH)), IHooks(address(hook)), 0, 60, SQRT_PRICE_1_1
        );
        _addLiquidity(key);
        mid = gate.createMandate(_cfg(key, 50, 1e16));
        _fund(agent);
        _fund(agent2);
        vm.roll(10);
        vm.warp(1000);
    }

    function _deployHook() internal returns (address a) {
        a = address(uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG) | (uint160(0x4444) << 144));
        deployCodeTo("ThrottleHook.sol:ThrottleHook", abi.encode(manager, address(gate), address(this)), a);
    }

    function _addLiquidity(PoolKey memory k) internal {
        modifyLiquidityRouter.modifyLiquidity(
            k, ModifyLiquidityParams(TickMath.minUsableTick(k.tickSpacing), TickMath.maxUsableTick(k.tickSpacing), int256(L), 0), ZERO_BYTES
        );
    }

    /// @dev K = B * 1e4 / maxImpact, so B = K * maxImpact / 1e4. Target 80% tUSD: the account starts underweight tUSD.
    function _cfg(PoolKey memory k, uint16 maxImpact, uint256 K) internal pure returns (Mandate memory m) {
        m.pool = k;
        m.targetBps0 = 8000;
        m.budget = uint128((K * maxImpact) / 10_000);
        m.maxImpactBps = maxImpact;
        m.devBps = 100;
        m.floor = F;
        m.ceiling = 8e15;
        m.step = 1e15;
        m.epoch = 600;
        m.decayBps = 500;
        m.strikesMax = 3;
    }

    /// @dev consent to the (predictable) test mandate ids 1..30
    function _consent(address who) internal {
        vm.startPrank(who);
        for (uint256 i = 1; i <= 30; ++i) gate.setConsent(i, true);
        vm.stopPrank();
    }

    function _fund(address who) internal {
        _consent(who);
        tUSD.mint(who, 1e16);
        tWETH.mint(who, 1e16);
        vm.startPrank(who);
        tUSD.approve(address(gate), type(uint256).max);
        tWETH.approve(address(gate), type(uint256).max);
        vm.stopPrank();
    }

    function _swap(address who, bool zfo, uint256 amt, uint256 minOut) internal returns (bool ok, uint256 out) {
        vm.prank(who);
        (ok, out) = gate.swap(mid, zfo, uint128(amt), uint128(minOut), uint64(block.timestamp + 1000));
    }

    function _next(uint256 dt) internal {
        vm.roll(block.number + 1);
        vm.warp(block.timestamp + dt);
    }

    function _outside(bool zfo, int256 amt) internal {
        swapRouter.swap(
            key,
            SwapParams(zfo, amt, zfo ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            settings,
            ZERO_BYTES
        );
    }

    /// @dev two quiet observations so the hook's TWAP is live
    function _warmTwap() internal {
        _outside(true, -1000);
        _next(100);
        _outside(false, -1000);
        _next(100);
    }
}

contract ThrottleGateTest is GateBase {
    using StateLibrary for IPoolManager;

    function setUp() public {
        _setUpBase();
        gate.enroll(mid, agent);
    }

    struct Snap {
        uint256 aUsd;
        uint256 aWeth;
        uint256 gUsd;
        uint256 gWeth;
    }

    function _snap(address who) internal view returns (Snap memory s) {
        s = Snap(tUSD.balanceOf(who), tWETH.balanceOf(who), tUSD.balanceOf(address(gate)), tWETH.balanceOf(address(gate)));
    }

    function _assertSame(Snap memory a, Snap memory b) internal pure {
        assertEq(a.aUsd, b.aUsd);
        assertEq(a.aWeth, b.aWeth);
        assertEq(a.gUsd, b.gUsd);
        assertEq(a.gWeth, b.gWeth);
    }

    function _seat(address who) internal view returns (Seat memory) {
        return gate.seatOf(mid, who);
    }

    function _expectRefused(Reason r, Fault f, uint256 amt) internal {
        vm.expectEmit(true, true, false, true, address(gate));
        emit ThrottleGate.Refused(mid, agent, r, f, amt);
    }

    /// @dev swap toward the target in two epochs: enough credited volume for one growth step
    function _earn() internal {
        _swap(agent, false, AMT, 0);
        _next(601);
        _swap(agent, false, AMT, 0);
    }

    function _filled(Vm.Log[] memory logs) internal view returns (uint256 amountIn, uint256 out, uint16 impact, uint256 credited) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(gate) && logs[i].topics[0] == ThrottleGate.Filled.selector) {
                (amountIn, out, impact, credited) = abi.decode(logs[i].data, (uint256, uint256, uint16, uint256));
            }
        }
    }

    // ------------------------------------------------------------- config / access

    function test_createMandateSetsAdminAndIgnoresInput() public {
        Mandate memory c = _cfg(key, 50, 1e16);
        c.admin = address(0xdead);
        c.capacityUsed = 123;
        vm.prank(address(0xbeef));
        uint256 id2 = gate.createMandate(c);
        Mandate memory m = gate.mandateOf(id2);
        assertEq(m.admin, address(0xbeef));
        assertEq(m.capacityUsed, 0);
        assertEq(gate.capacity(id2), 1e16);
        assertEq(gate.capacity(mid), 1e16);
    }

    function test_createMandateRejectsBadConfig() public {
        Mandate memory c;
        c = _cfg(key, 0, 1e16);
        vm.expectRevert(ThrottleGate.BadConfig.selector);
        gate.createMandate(c);
        c = _cfg(key, 50, 1e16);
        c.maxImpactBps = 10_001;
        vm.expectRevert(ThrottleGate.BadConfig.selector);
        gate.createMandate(c);
        c = _cfg(key, 50, 1e16);
        c.decayBps = 10_001;
        vm.expectRevert(ThrottleGate.BadConfig.selector);
        gate.createMandate(c);
        c = _cfg(key, 50, 1e16);
        c.floor = c.ceiling + 1;
        vm.expectRevert(ThrottleGate.BadConfig.selector);
        gate.createMandate(c);
        c = _cfg(key, 50, F - 1); // floor > K
        vm.expectRevert(ThrottleGate.BadConfig.selector);
        gate.createMandate(c);
        c = _cfg(key, 50, 1e16);
        c.epoch = 0;
        vm.expectRevert(ThrottleGate.BadConfig.selector);
        gate.createMandate(c);
        c = _cfg(key, 50, 1e16);
        c.strikesMax = 0;
        vm.expectRevert(ThrottleGate.BadConfig.selector);
        gate.createMandate(c);
        c = _cfg(key, 50, 1e16);
        c.targetBps0 = 10_001;
        vm.expectRevert(ThrottleGate.BadConfig.selector);
        gate.createMandate(c);
        c = _cfg(key, 50, 1e16);
        c.pool.hooks = IHooks(address(0));
        vm.expectRevert(ThrottleGate.BadConfig.selector);
        gate.createMandate(c);
        // currency0 must be the 6-dp numeraire
        c = _cfg(key, 50, 1e16);
        c.pool.currency0 = Currency.wrap(address(tWETH));
        vm.expectRevert(ThrottleGate.BadConfig.selector);
        gate.createMandate(c);
        // the hook must trust this gate
        ThrottleGate other = new ThrottleGate(manager);
        vm.expectRevert(ThrottleGate.BadConfig.selector);
        other.createMandate(_cfg(key, 50, 1e16));
    }

    function test_onlyAdminConfigures() public {
        vm.startPrank(address(0xbad));
        vm.expectRevert(ThrottleGate.NotAdmin.selector);
        gate.enroll(mid, agent2);
        vm.expectRevert(ThrottleGate.NotAdmin.selector);
        gate.pause(mid, agent);
        vm.expectRevert(ThrottleGate.NotAdmin.selector);
        gate.reinstate(mid, agent);
        vm.stopPrank();
        vm.prank(agent); // the agent cannot reconfigure itself either
        vm.expectRevert(ThrottleGate.NotAdmin.selector);
        gate.pause(mid, agent);
    }

    function test_onlyPoolManagerCallsUnlockCallback() public {
        vm.expectRevert(ThrottleGate.NotPoolManager.selector);
        gate.unlockCallback(abi.encode(mid, agent, true, uint128(1), uint128(0)));
    }

    function test_swapRequiresSeatAndAmount() public {
        vm.prank(agent2);
        vm.expectRevert(ThrottleGate.NotEnrolled.selector);
        gate.swap(mid, true, 1, 0, uint64(block.timestamp + 1));
        vm.prank(agent);
        vm.expectRevert(ThrottleGate.ZeroAmount.selector);
        gate.swap(mid, true, 0, 0, uint64(block.timestamp + 1));
        vm.expectRevert(ThrottleGate.AlreadyEnrolled.selector);
        gate.enroll(mid, agent);
    }

    // ------------------------------------------------------------- fill

    function test_fill() public {
        Snap memory a = _snap(agent);
        uint256 pmUsd = tUSD.balanceOf(address(manager));
        vm.recordLogs();
        (bool ok, uint256 out) = _swap(agent, true, AMT, 1);
        (uint256 inAmt, uint256 outEv, uint16 impact, uint256 credited) = _filled(vm.getRecordedLogs());
        assertTrue(ok);
        assertGt(out, 0);
        Snap memory b = _snap(agent);
        assertEq(a.aUsd - b.aUsd, AMT, "input moved from account");
        assertEq(b.aWeth - a.aWeth, out, "output to account");
        assertEq(b.gUsd, 0);
        assertEq(b.gWeth, 0);
        assertEq(tUSD.balanceOf(address(manager)) - pmUsd, AMT, "pool received input");
        assertEq(inAmt, AMT);
        assertEq(outEv, out);
        assertEq(impact, 19); // 1e15 into 1e18 of liquidity moves price ~0.2%
        assertEq(credited, 0, "tUSD -> tWETH moves away from the 80% tUSD target");
        Seat memory s = _seat(agent);
        assertEq(s.W, F);
        assertEq(s.S, F);
        assertEq(s.used, AMT);
        assertEq(s.fills, 1);
        assertEq(s.agentFaults, 0);
        assertEq(s.marketFaults, 0);
        assertEq(s.strikes, 0);
        assertEq(s.lastBlock, block.number);
    }

    function test_fillValuesWethInputAtSpot() public {
        Snap memory a = _snap(agent);
        (uint160 sqrtP,,,) = manager.getSlot0(pid);
        (bool ok, uint256 out) = _swap(agent, false, AMT, 0);
        assertTrue(ok);
        assertEq(_seat(agent).used, PriceMath.toNumeraire(AMT, sqrtP));
        assertEq(tWETH.balanceOf(agent), a.aWeth - AMT);
        assertEq(tUSD.balanceOf(agent), a.aUsd + out);
    }

    function test_valuationAtNon1to1Price() public {
        PoolKey memory k2 = PoolKey(key.currency0, key.currency1, 0, 10, key.hooks);
        manager.initialize(k2, TickMath.getSqrtPriceAtTick(6931)); // 1 tUSD ~ 2 tWETH
        _addLiquidity(k2);
        mid = gate.createMandate(_cfg(k2, 50, 1e16));
        gate.enroll(mid, agent);
        (uint160 sqrtP,,,) = manager.getSlot0(k2.toId());
        (bool ok,) = _swap(agent, false, AMT, 0);
        assertTrue(ok);
        assertEq(_seat(agent).used, PriceMath.toNumeraire(AMT, sqrtP));
        assertApproxEqRel(_seat(agent).used, AMT / 2, 1e15);
    }

    // ------------------------------------------------------------- agent faults

    function _agentFaultCase(Reason r, bool zfo, uint256 amt, uint64 deadline) internal {
        Snap memory a = _snap(agent);
        _expectRefused(r, Fault.AGENT_FAULT, amt);
        vm.prank(agent);
        (bool ok, uint256 out) = gate.swap(mid, zfo, uint128(amt), 0, deadline);
        assertFalse(ok);
        assertEq(out, 0);
        _assertSame(a, _snap(agent));
    }

    function test_overWindow() public {
        _agentFaultCase(Reason.OVER_WINDOW, true, F + 1, uint64(block.timestamp + 1));
        Seat memory s = _seat(agent);
        assertEq(s.W, F, "floored");
        assertEq(s.S, F / 2);
        assertEq(s.strikes, 1);
        assertEq(s.agentFaults, 1);
        assertEq(s.marketFaults, 0);
        assertEq(s.used, 0);
        assertEq(gate.mandateOf(mid).capacityUsed, F);
    }

    function test_overWindowCountsAlreadyUsed() public {
        _swap(agent, true, AMT, 0);
        _next(1);
        _agentFaultCase(Reason.OVER_WINDOW, true, 1, uint64(block.timestamp + 1));
    }

    function test_overWindowForWethUsesNumeraireValue() public {
        _swap(agent, true, AMT, 0); // used = F; any more tUSD value is over
        _next(1);
        _agentFaultCase(Reason.OVER_WINDOW, false, 1e12, uint64(block.timestamp + 1));
    }

    function test_deadline() public {
        _agentFaultCase(Reason.DEADLINE, true, AMT, uint64(block.timestamp - 1));
        Seat memory s = _seat(agent);
        assertEq(s.agentFaults, 1);
        assertEq(s.strikes, 1);
    }

    function test_cooldown() public {
        _swap(agent, true, AMT / 4, 0);
        _agentFaultCase(Reason.COOLDOWN, true, AMT / 4, uint64(block.timestamp + 1));
        _next(1);
        (bool ok,) = _swap(agent, true, AMT / 4, 0);
        assertTrue(ok);
    }

    function test_suspendedAfterStrikesMax() public {
        for (uint256 i; i < 2; ++i) {
            _agentFaultCase(Reason.DEADLINE, true, AMT, uint64(block.timestamp - 1));
        }
        assertFalse(_seat(agent).suspended);
        _expectRefused(Reason.DEADLINE, Fault.AGENT_FAULT, AMT);
        vm.expectEmit(true, true, false, false, address(gate));
        emit ThrottleGate.Suspended(mid, agent);
        vm.prank(agent);
        gate.swap(mid, true, uint128(AMT), 0, uint64(block.timestamp - 1));
        Seat memory s = _seat(agent);
        assertTrue(s.suspended);
        assertEq(s.strikes, 3);
        _next(1);
        _agentFaultCase(Reason.SUSPENDED, true, AMT, uint64(block.timestamp + 1));
        assertEq(_seat(agent).agentFaults, 4);
        // a suspended seat cannot trade at all, even a valid swap
        (bool ok,) = _swap(agent, true, AMT / 10, 0);
        assertFalse(ok);
    }

    function test_suspendedSeatSpamDoesNotEraseRecoveryMemory() public {
        _earn();
        _next(1);
        for (uint256 i; i < 3; ++i) {
            _agentFaultCase(Reason.DEADLINE, true, AMT, uint64(block.timestamp - 1));
        }
        Seat memory a = _seat(agent);
        assertTrue(a.suspended);
        for (uint256 i; i < 5; ++i) {
            _next(1);
            _agentFaultCase(Reason.SUSPENDED, true, AMT, uint64(block.timestamp + 1));
        }
        Seat memory b = _seat(agent);
        assertEq(b.W, a.W);
        assertEq(b.S, a.S);
        assertEq(b.strikes, a.strikes);
        assertEq(b.agentFaults, a.agentFaults + 5);
    }

    // ------------------------------------------------------------- consent

    function test_enrollNeedsConsentAndSwapNeedsItAtCallTime() public {
        address v = makeAddr("victim");
        vm.expectRevert(ThrottleGate.NoConsent.selector);
        gate.enroll(mid, v);
        vm.prank(v);
        gate.setConsent(mid, true);
        gate.enroll(mid, v);
        vm.prank(agent);
        gate.setConsent(mid, false); // the principal exits
        Snap memory a = _snap(agent);
        vm.prank(agent);
        vm.expectRevert(ThrottleGate.NoConsent.selector);
        gate.swap(mid, true, 1e14, 0, uint64(block.timestamp + 10));
        vm.prank(agent);
        vm.expectRevert(ThrottleGate.NoConsent.selector);
        gate.swapEscalated(mid, true, 1e14, 0, uint64(block.timestamp + 10));
        _assertSame(a, _snap(agent));
        assertEq(_seat(agent).agentFaults, 0);
        // not enrolled is checked first
        vm.prank(makeAddr("nobody"));
        vm.expectRevert(ThrottleGate.NotEnrolled.selector);
        gate.swap(mid, true, 1e14, 0, uint64(block.timestamp + 10));
    }

    /// @dev regression: a rogue mandate (permissive params) must not be aimable at an account that never consented to it
    function test_rogueMandateCannotBeAimedAtVictim() public {
        address attacker = makeAddr("attacker");
        Mandate memory m = _cfg(key, 50, 1e16);
        m.maxImpactBps = 10_000;
        m.devBps = type(uint16).max;
        m.budget = 1e30;
        m.floor = 1e20;
        m.ceiling = 1e20;
        vm.prank(attacker);
        uint256 rogue = gate.createMandate(m);
        // the helper consents to every test id in bulk; revoke the rogue id to model an account that consented to the real mandate only
        vm.prank(agent);
        gate.setConsent(rogue, false);
        vm.prank(attacker);
        vm.expectRevert(ThrottleGate.NoConsent.selector);
        gate.enroll(rogue, agent);
        vm.prank(agent);
        vm.expectRevert(ThrottleGate.NotEnrolled.selector);
        gate.swap(rogue, true, 5e17, 0, uint64(block.timestamp + 100));
    }

    // ------------------------------------------------------------- market faults

    function _marketFaultCase(Reason r, bool zfo, uint256 amt, uint256 minOut) internal {
        Snap memory a = _snap(agent);
        Seat memory s0 = _seat(agent);
        _expectRefused(r, Fault.MARKET_FAULT, amt);
        (bool ok, uint256 out) = _swap(agent, zfo, amt, minOut);
        assertFalse(ok);
        assertEq(out, 0);
        _assertSame(a, _snap(agent));
        Seat memory s1 = _seat(agent);
        assertEq(s1.W, s0.W);
        assertEq(s1.S, s0.S);
        assertEq(s1.used, s0.used);
        assertEq(s1.credited, s0.credited);
        assertEq(s1.strikes, s0.strikes);
        assertEq(s1.agentFaults, s0.agentFaults);
        assertEq(s1.marketFaults, s0.marketFaults + 1);
        assertEq(s1.fills, s0.fills);
        assertEq(gate.mandateOf(mid).capacityUsed, F);
    }

    function test_spotDeviates() public {
        _warmTwap();
        _outside(true, -3e16); // 6% push in the prior block
        _next(100);
        _marketFaultCase(Reason.SPOT_DEVIATES, true, AMT / 10, 0);
    }

    function test_impactExceeded() public {
        PoolKey memory k = key;
        mid = gate.createMandate(_cfg(k, 10, 1e16)); // cap 10 bps, a 1e15 swap costs ~20
        gate.enroll(mid, agent);
        _marketFaultCase(Reason.IMPACT_EXCEEDED, true, AMT, 0);
    }

    function test_minOut() public {
        _marketFaultCase(Reason.MIN_OUT, true, AMT, AMT);
    }

    function test_unknownRevertIsClassifiedNoneAndLogged() public {
        address boom = address(uint160(Hooks.BEFORE_SWAP_FLAG) | (uint160(0x5555) << 144));
        deployCodeTo("ThrottleGate.t.sol:BoomHook", abi.encode(address(gate)), boom);
        PoolKey memory k = PoolKey(key.currency0, key.currency1, 0, 60, IHooks(boom));
        manager.initialize(k, SQRT_PRICE_1_1);
        _addLiquidity(k);
        mid = gate.createMandate(_cfg(k, 50, 1e16));
        gate.enroll(mid, agent);
        Snap memory a = _snap(agent);
        vm.expectEmit(true, true, false, true, address(gate));
        emit ThrottleGate.UnknownRevert(mid, agent, BoomHook.Boom.selector);
        _expectRefused(Reason.NONE, Fault.MARKET_FAULT, AMT);
        (bool ok,) = _swap(agent, true, AMT, 0);
        assertFalse(ok);
        _assertSame(a, _snap(agent));
        assertEq(_seat(agent).marketFaults, 1);
    }

    function test_marketFaultStillSetsCooldown() public {
        _marketFaultCase(Reason.MIN_OUT, true, AMT / 2, AMT);
        _agentFaultCase(Reason.COOLDOWN, true, AMT / 2, uint64(block.timestamp + 1));
    }

    // ------------------------------------------------------------- epoch

    function test_epochRollResetsUsedAndStrikes() public {
        _swap(agent, true, AMT / 2, 0);
        _next(1);
        _agentFaultCase(Reason.DEADLINE, true, AMT / 4, uint64(block.timestamp - 1));
        Seat memory s = _seat(agent);
        assertEq(s.used, AMT / 2);
        assertEq(s.strikes, 1);
        assertTrue(s.minDev != WindowMath.NO_MIN);
        _next(600);
        gate.poke(mid, agent);
        s = _seat(agent);
        assertEq(s.used, 0);
        assertEq(s.strikes, 0);
        assertEq(s.minDev, WindowMath.NO_MIN);
        assertEq(s.epochStart, 1600);
        assertEq(s.W, F);
    }

    function test_epochRollDecaysIdleW() public {
        _earn();
        uint128 w0 = _seat(agent).W;
        assertGt(w0, F);
        _next(5 * 600); // epoch with a fill is not idle: 4 idle epochs
        gate.poke(mid, agent);
        uint128 expected = WindowMath.decay(w0, F, 500, 4);
        assertLt(expected, w0);
        assertEq(_seat(agent).W, expected);
        assertEq(gate.mandateOf(mid).capacityUsed, expected, "capacity released");
        _next(10 * 600); // fully idle epochs now: 10 of them
        gate.poke(mid, agent);
        assertEq(_seat(agent).W, WindowMath.decay(expected, F, 500, 10));
        assertGe(_seat(agent).W, F);
    }

    // ------------------------------------------------------------- growth

    function test_growthAdditiveWithQuality() public {
        vm.recordLogs();
        (bool ok,) = _swap(agent, false, AMT, 0);
        assertTrue(ok);
        (,, uint16 impact1,) = _filled(vm.getRecordedLogs());
        Seat memory s = _seat(agent);
        assertEq(s.W, F, "less than a window credited so far");
        assertGt(s.credited, 0);
        assertLt(s.credited, F);
        assertEq(s.qualityN, 1);
        uint256 q1 = s.qualityAcc;
        assertEq(q1, WindowMath.quality(impact1, 50));
        _next(601);
        vm.recordLogs();
        (ok,) = _swap(agent, false, AMT, 0);
        assertTrue(ok);
        (,, uint16 impact2,) = _filled(vm.getRecordedLogs());
        uint256 qAvg = (q1 + WindowMath.quality(impact2, 50)) / 2;
        assertLt(qAvg, 10_000, "impact costs quality");
        s = _seat(agent);
        assertEq(s.W, F + (1e15 * qAvg) / 10_000, "W += step * average quality");
        assertLt(s.W, F + 1e15);
        assertEq(s.qualityN, 0);
        assertEq(s.maxW, s.W);
        assertEq(gate.mandateOf(mid).capacityUsed, s.W);
        assertLt(s.credited, s.W);
    }

    function test_growthNeedsCreditedVolume() public {
        // moving away from the target every epoch never grows W
        for (uint256 i; i < 4; ++i) {
            _swap(agent, true, AMT, 0);
            _next(601);
        }
        Seat memory s = _seat(agent);
        assertEq(s.fills, 4);
        assertEq(s.credited, 0);
        assertEq(s.W, F);
    }

    function test_roundTripEarnsNoCredit() public {
        _warmTwap();
        (bool ok, uint256 out) = _swap(agent, true, AMT / 4, 0); // away from target
        assertTrue(ok);
        _next(1);
        (ok,) = _swap(agent, false, out, 0); // and straight back
        assertTrue(ok);
        Seat memory s = _seat(agent);
        // valuation drifts with the price between the two calls (holdings x price move), a fraction of a percent of the swap
        assertLt(s.credited, AMT / 4 / 50);
        assertEq(s.W, F);
    }

    function test_slowStartAfterReinstate() public {
        Mandate memory c = _cfg(key, 50, 1e16);
        c.step = 15e14; // additive growth would give ~F + 1.2e15, slow start gives min(2F, S)
        mid = gate.createMandate(c);
        gate.enroll(mid, agent);
        _earn();
        uint128 w0 = _seat(agent).W;
        assertGt(w0, 2 * F);
        gate.pause(mid, agent);
        Seat memory s = _seat(agent);
        assertEq(s.W, 0);
        assertEq(s.S, w0);
        assertTrue(s.suspended);
        assertEq(gate.mandateOf(mid).capacityUsed, 0);
        gate.reinstate(mid, agent);
        s = _seat(agent);
        assertEq(s.W, F);
        assertEq(s.S, w0, "slow start back to the old level");
        assertFalse(s.suspended);
        assertEq(s.strikes, 0);
        assertEq(gate.mandateOf(mid).capacityUsed, F);
        _next(601);
        _swap(agent, false, AMT, 0); // carried credit + this swap fill one window
        assertEq(_seat(agent).W, 2 * F, "doubled, not additive");
    }

    // ------------------------------------------------------------- pause

    function test_pauseZeroesWAndFaultDoesNotLiftIt() public {
        gate.pause(mid, agent);
        Seat memory s = _seat(agent);
        assertEq(s.W, 0);
        assertEq(s.S, F);
        assertEq(gate.worstCaseLoss(mid, agent), 0);
        assertEq(gate.mandateOf(mid).capacityUsed, 0);
        Snap memory a = _snap(agent);
        _agentFaultCase(Reason.SUSPENDED, true, AMT, uint64(block.timestamp + 1));
        s = _seat(agent);
        assertEq(s.W, 0, "not lifted to F");
        assertEq(s.S, F, "S saved at pause survives faults");
        assertEq(gate.mandateOf(mid).capacityUsed, 0);
        _assertSame(a, _snap(agent));
        _next(100 * 600);
        gate.poke(mid, agent);
        assertEq(_seat(agent).W, 0, "paused seats do not decay up either");
    }

    function test_reinstateRequiresSuspended() public {
        vm.expectRevert(ThrottleGate.NotSuspended.selector);
        gate.reinstate(mid, agent);
    }

    // ------------------------------------------------------------- fleet

    function test_fleetFullAndGrowthStopsAtFreeCapacity() public {
        mid = gate.createMandate(_cfg(key, 50, 25e14)); // K = 2.5 floors
        gate.enroll(mid, agent);
        gate.enroll(mid, agent2);
        _consent(makeAddr("agent3"));
        vm.expectRevert(ThrottleGate.FleetFull.selector);
        gate.enroll(mid, makeAddr("agent3"));
        assertEq(gate.mandateOf(mid).capacityUsed, 2 * F);
        for (uint256 i; i < 3; ++i) {
            _swap(agent, false, AMT, 0);
            _next(601);
        }
        uint128 w = _seat(agent).W;
        assertEq(w, F + 5e14, "grew by the free 0.5 floor only");
        assertEq(gate.mandateOf(mid).capacityUsed, gate.capacity(mid));
        assertEq(_seat(agent2).W, F);
        // pausing frees capacity for the next enrolment
        gate.pause(mid, agent);
        _consent(makeAddr("agent3"));
        gate.enroll(mid, makeAddr("agent3"));
        assertLe(gate.mandateOf(mid).capacityUsed, gate.capacity(mid));
    }

    function test_reinstateRespectsFleet() public {
        mid = gate.createMandate(_cfg(key, 50, 2 * F));
        gate.enroll(mid, agent);
        gate.pause(mid, agent);
        gate.enroll(mid, agent2);
        _consent(makeAddr("agent3"));
        gate.enroll(mid, makeAddr("agent3"));
        vm.expectRevert(ThrottleGate.FleetFull.selector);
        gate.reinstate(mid, agent);
    }

    function test_worstCaseLoss() public {
        assertEq(gate.worstCaseLoss(mid, agent), (uint256(F) * 50) / 10_000);
        _earn();
        assertEq(gate.worstCaseLoss(mid, agent), (uint256(_seat(agent).W) * 50) / 10_000);
    }

    // ------------------------------------------------------------- gas

    function test_gasFilledSwap() public {
        uint256 g = gasleft();
        _swap(agent, true, AMT, 0);
        emit log_named_uint("gas filled swap", g - gasleft());
    }

    function test_gasAgentFaultRefusal() public {
        vm.prank(agent);
        uint256 g = gasleft();
        gate.swap(mid, true, uint128(AMT), 0, uint64(block.timestamp - 1));
        emit log_named_uint("gas agent-fault refusal", g - gasleft());
    }
}
