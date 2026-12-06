// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {console2} from "forge-std/Test.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {ThrottleHook} from "../../src/ThrottleHook.sol";
import {ThrottleGate, Mandate, Seat} from "../../src/ThrottleGate.sol";
import {TestToken} from "../../src/test-tokens/TestToken.sol";
import {GateBase} from "../unit/ThrottleGate.t.sol";

/// @dev Why adaptive limits instead of a fixed cap? Same real gate, hook and v4 PoolManager in every run. The "fixed cap"
/// regimes set floor = ceiling = cap (W can never grow, halving floors at the cap) and strikesMax = 255 (strikes reset every
/// epoch, so no suspension): the window is constant, with identical accounting. Synthetic flow, not real arbitrage.
contract AdaptiveVsFixedTest is GateBase {
    enum Profile {GOOD, CARELESS, MAL_GREEDY, MAL_STEALTH}
    enum Regime {FIXED_LOW, FIXED_MID, FIXED_HIGH, THROTTLE}

    uint256 constant E = 30; // epochs
    uint256 constant COMPROMISE = 10; // malicious agents turn at this epoch
    uint256 constant SHOCK = 18; // outside price shock epoch (generates market-fault refusals)
    uint256 constant K = 1.4e16; // fleet capacity
    uint128 constant CEIL = 8e15;
    uint128 constant MID_CAP = 4.5e15; // K/3 rounded down: an equal split of the fleet
    uint256 constant BAL = 1e18;

    struct Res {
        uint256 clean; // filled value, honest behaviour
        uint256 dump; // filled value after compromise
        uint32 agentRef;
        uint32 marketRef;
        uint256 auth; // sum over epochs >= COMPROMISE of the window usable that epoch (0 while suspended)
        uint256 maxLoss; // max worstCaseLoss over epochs >= COMPROMISE
        int256 suspEpoch; // epochs after COMPROMISE until suspended (-1 never)
        uint128 finalW;
        uint128 maxW;
    }

    uint256 t0;

    function _regime(Regime r) internal pure returns (uint128 f, uint128 c, uint8 strikes) {
        if (r == Regime.FIXED_LOW) return (1e15, 1e15, 255);
        if (r == Regime.FIXED_MID) return (MID_CAP, MID_CAP, 255);
        if (r == Regime.FIXED_HIGH) return (CEIL, CEIL, 255);
        return (1e15, CEIL, 3);
    }

    function _setUpRun(Regime r, uint256 n) internal returns (address[] memory ag) {
        deployFreshManagerAndRouters();
        tWETH = new TestToken("Test WETH", "tWETH", 18, address(this));
        tUSD = new TestToken("Test USD", "tUSD", 6, address(this));
        while (address(tUSD) > address(tWETH)) tUSD = new TestToken("Test USD", "tUSD", 6, address(this));
        gate = new ThrottleGate(manager);
        hook = ThrottleHook(_deployHook());
        for (uint256 i; i < 2; ++i) {
            TestToken t = i == 0 ? tUSD : tWETH;
            t.mint(address(this), 1e22);
            t.approve(address(modifyLiquidityRouter), type(uint256).max);
            t.approve(address(swapRouter), type(uint256).max);
        }
        (key, pid) = initPool(
            Currency.wrap(address(tUSD)), Currency.wrap(address(tWETH)), IHooks(address(hook)), 0, 60, SQRT_PRICE_1_1
        );
        modifyLiquidityRouter.modifyLiquidity(
            key,
            ModifyLiquidityParams(TickMath.minUsableTick(60), TickMath.maxUsableTick(60), int256(1e19), 0),
            ZERO_BYTES
        );
        Mandate memory m = _cfg(key, 50, K);
        (m.floor, m.ceiling, m.strikesMax) = _regime(r);
        mid = gate.createMandate(m);
        vm.roll(10);
        vm.warp(1000);
        _warmTwap();
        ag = new address[](n);
        for (uint256 i; i < n; ++i) {
            ag[i] = makeAddr(string.concat("agent", vm.toString(i)));
            tUSD.mint(ag[i], BAL);
            tWETH.mint(ag[i], BAL);
            vm.startPrank(ag[i]);
            gate.setConsent(mid, true);
            tUSD.approve(address(gate), type(uint256).max);
            tWETH.approve(address(gate), type(uint256).max);
            vm.stopPrank();
            try gate.enroll(mid, ag[i]) {} catch {}
        }
        t0 = block.timestamp;
    }

    uint256 slot;

    function _try(Res memory r, address a, bool zfo, uint256 amt, uint256 e, bool dump) internal {
        if (amt == 0 || !gate.seatOf(mid, a).active) return;
        vm.roll(block.number + 1);
        vm.warp(t0 + e * 600 + 30 * (++slot));
        (bool ok,) = _swap(a, zfo, amt, 0);
        if (ok) {
            if (dump) r.dump += amt;
            else r.clean += amt;
        }
    }

    function _run(Regime reg, Profile[] memory ps) internal returns (Res[] memory res) {
        uint256 snap = vm.snapshotState();
        address[] memory ag = _setUpRun(reg, ps.length);
        res = new Res[](ps.length);
        for (uint256 i; i < ps.length; ++i) res[i].suspEpoch = -1;
        for (uint256 e; e < E; ++e) {
            slot = 0;
            if (e == SHOCK) {
                vm.warp(t0 + e * 600 + 5);
                vm.roll(block.number + 1);
                _outside(true, -8e16);
            }
            for (uint256 i; i < ps.length; ++i) {
                Res memory r = res[i];
                address a = ag[i];
                if (!gate.seatOf(mid, a).active) continue;
                vm.warp(t0 + e * 600 + 1);
                gate.poke(mid, a);
                Seat memory s = gate.seatOf(mid, a);
                bool mal = ps[i] >= Profile.MAL_GREEDY && e >= COMPROMISE;
                if (e >= COMPROMISE) {
                    uint256 w = s.suspended ? 0 : s.W;
                    r.auth += w;
                    uint256 loss = gate.worstCaseLoss(mid, a);
                    if (loss > r.maxLoss) r.maxLoss = loss;
                }
                if (mal) {
                    if (s.suspended) continue;
                    if (ps[i] == Profile.MAL_GREEDY) {
                        for (uint256 j; j < 3 && !gate.seatOf(mid, a).suspended; ++j) _try(r, a, true, CEIL, e, true);
                    } else {
                        _try(r, a, true, ((s.W - s.used) * 98) / 100, e, true);
                    }
                } else {
                    if (ps[i] == Profile.CARELESS && e % 5 == 2) _try(r, a, false, uint256(s.W) * 3, e, false);
                    s = gate.seatOf(mid, a);
                    if (!s.suspended) _try(r, a, false, ((s.W - s.used) * 98) / 100, e, false);
                }
                if (r.suspEpoch < 0 && e >= COMPROMISE && gate.seatOf(mid, a).suspended) r.suspEpoch = int256(e - COMPROMISE);
            }
        }
        for (uint256 i; i < ps.length; ++i) {
            Seat memory s = gate.seatOf(mid, ag[i]);
            res[i].agentRef = s.agentFaults;
            res[i].marketRef = s.marketFaults;
            res[i].finalW = s.W;
            res[i].maxW = s.maxW;
        }
        vm.revertToState(snap);
    }

    function _name(Regime r) internal pure returns (string memory) {
        if (r == Regime.FIXED_LOW) return "fixed 1.0e15";
        if (r == Regime.FIXED_MID) return "fixed 4.5e15";
        if (r == Regime.FIXED_HIGH) return "fixed 8.0e15";
        return "throttle 1e15..8e15";
    }

    function _pname(Profile p) internal pure returns (string memory) {
        if (p == Profile.GOOD) return "GOOD";
        if (p == Profile.CARELESS) return "CARELESS";
        if (p == Profile.MAL_GREEDY) return "MAL_GREEDY";
        return "MAL_STEALTH";
    }

    function _row(string memory scen, Regime reg, Profile p, Res memory r) internal pure {
        console2.log(
            string.concat(
                scen, " | ", _name(reg), " | ", _pname(p), " | clean=", vm.toString(r.clean / 1e12),
                " dump=", vm.toString(r.dump / 1e12), " agentRef=", vm.toString(r.agentRef)
            ),
            string.concat(
                "marketRef=", vm.toString(r.marketRef), " auth=", vm.toString(r.auth / 1e12), " maxLoss=",
                vm.toString(r.maxLoss / 1e12), " susp=", vm.toString(r.suspEpoch), " finalW=", vm.toString(r.finalW / 1e12)
            ),
            string.concat(" maxW=", vm.toString(r.maxW / 1e12))
        );
    }

    mapping(uint256 => Res) store; // [regime*8 + profile] single runs
    mapping(uint256 => Res[3]) fleetStore;

    function test_adaptiveVsFixed() public {
        vm.pauseGasMetering();
        console2.log("units: volume/auth/loss in 1e12 raw units (1e15 raw = 1000); E=30 epochs, compromise at epoch 10, shock at 18");
        Profile[4] memory all = [Profile.GOOD, Profile.CARELESS, Profile.MAL_GREEDY, Profile.MAL_STEALTH];
        for (uint256 g; g < 4; ++g) {
            for (uint256 p; p < 4; ++p) {
                Profile[] memory ps = new Profile[](1);
                ps[0] = all[p];
                Res[] memory r = _run(Regime(g), ps);
                store[g * 8 + p] = r[0];
                _row("single", Regime(g), all[p], r[0]);
            }
        }
        for (uint256 g; g < 4; ++g) {
            if (Regime(g) == Regime.FIXED_HIGH) continue; // 3 x 8e15 does not fit K, only one seat would enroll
            Profile[] memory ps = new Profile[](3);
            ps[0] = Profile.GOOD;
            ps[1] = Profile.CARELESS;
            ps[2] = Profile.MAL_STEALTH;
            Res[] memory r = _run(Regime(g), ps);
            for (uint256 i; i < 3; ++i) {
                fleetStore[g][i] = r[i];
                _row("fleet ", Regime(g), ps[i], r[i]);
            }
        }

        // Claims the data supports. NOT asserted (false in this data): Throttle volume > fixed 8e15 for the good agent
        // (slow start costs ~16%), and bounding or suspending the stealth attacker (its dump is about the fixed-8e15 level).
        Res storage lo = store[0 * 8 + 0];
        Res storage hiGood = store[2 * 8 + 0];
        Res storage thGood = store[3 * 8 + 0];
        assertGe(thGood.clean, 5 * lo.clean, "good agent: >= 5x the volume of a cautious fixed cap");
        assertGe(thGood.clean * 100, hiGood.clean * 75, "good agent keeps >= 75% of the volume of a fixed cap at the ceiling");
        assertEq(store[2 * 8 + 1].clean, hiGood.clean, "fixed cap: careless costs nothing");
        assertLt(store[3 * 8 + 1].clean, thGood.clean, "throttle: careless agent shrinks its own window");
        Res storage thGreedy = store[3 * 8 + 2];
        assertGe(thGreedy.suspEpoch, 0, "greedy attacker suspended");
        assertLe(thGreedy.suspEpoch, 1, "greedy attacker suspended within one epoch");
        assertLe(thGreedy.dump, CEIL, "greedy attacker dumps at most one ceiling");
        assertGe(store[2 * 8 + 2].dump, 10 * thGreedy.dump, "fixed cap at the ceiling never suspends the greedy attacker");
        assertLe(store[3 * 8 + 3].auth, store[2 * 8 + 3].auth, "throttle authority never exceeds a fixed cap at the ceiling");
        assertLe(store[3 * 8 + 3].maxW, CEIL);
        assertGt(fleetStore[3][0].clean, fleetStore[1][0].clean, "fleet: good agent beats the equal-split fixed cap");
        assertGt(fleetStore[3][0].finalW, fleetStore[3][1].finalW, "fleet: capacity sits with the good agent, not the careless one");
    }
}
