// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {console2, Vm} from "forge-std/Test.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {ThrottleGate, Mandate, Reason, Fault} from "../../src/ThrottleGate.sol";
import {ThrottleRouterHook} from "../../src/ThrottleRouterHook.sol";
import {RouterBase} from "../unit/ThrottleRouterHook.t.sol";

/// @dev Static-fee ThrottleHook pool (0.3%) vs ThrottleRouterHook pool (dynamic congestion fee, deploy defaults), same
/// full-range liquidity (1e18), same real gate and v4 PoolManager, same scripted flow. Synthetic flow, no real
/// arbitrageurs: the price only moves back when the script moves it. Amounts are raw units at a ~1:1 raw price, so
/// tUSD and tWETH raw amounts are added directly.
contract CongestionFeeTest is RouterBase {
    using StateLibrary for IPoolManager;

    uint256 constant STEPS = 40;
    uint256 constant AGENT_AMT = 1e15; // ~20 ticks at this liquidity

    // ------------------------------------------------------------- (a) manipulator round trip

    enum Mode {SAME_BLOCK, CHUNKED_4, NEXT_BLOCK}

    /// @dev push price down with x tUSD, then sell back exactly the tWETH received; cost in bps of x
    function _roundTrip(bool router, uint256 x, Mode mode) internal returns (uint256 costBps) {
        uint256 snap = vm.snapshotState();
        _setUpPool(router, 3000, L);
        _warmTwap();
        _next(60);
        uint256 usd0 = tUSD.balanceOf(address(this));
        uint256 weth0 = tWETH.balanceOf(address(this));
        if (mode == Mode.CHUNKED_4) {
            for (uint256 i; i < 4; ++i) _outside(true, -int256(x / 4));
        } else {
            _outside(true, -int256(x));
        }
        if (mode == Mode.NEXT_BLOCK) _next(12);
        _outside(false, -int256(tWETH.balanceOf(address(this)) - weth0));
        costBps = (usd0 - tUSD.balanceOf(address(this))) * 10_000 / x;
        vm.revertToState(snap);
    }

    function test_manipulatorRoundTrip() public {
        uint256[3] memory sizes = [uint256(1e15), 4e15, 1.6e16];
        string[3] memory names = ["same block", "4 chunks, same block", "restore next block"];
        console2.log("(a) manipulator push-then-restore cost, bps of the push (push 1e15 ~20 ticks, 4e15 ~80, 1.6e16 ~320)");
        console2.log("    mode | push | static 0.3% | router hook");
        uint256[3][3] memory rs;
        for (uint256 m; m < 3; ++m) {
            for (uint256 i; i < 3; ++i) {
                uint256 st = _roundTrip(false, sizes[i], Mode(m));
                rs[m][i] = _roundTrip(true, sizes[i], Mode(m));
                console2.log(string.concat("    ", names[m], " | ", vm.toString(sizes[i]), " | ", vm.toString(st), " | ", vm.toString(rs[m][i])));
                assertApproxEqAbs(st, 60, 1, "static: two 0.3% fees, whatever the size");
                if (Mode(m) == Mode.NEXT_BLOCK) {
                    assertEq(rs[m][i], st, "restore in a fresh block: base fee both ways, the slow round trip is not taxed");
                } else {
                    assertGt(rs[m][i], st, "same-block round trip pays the use term on the restore");
                    if (i > 0) assertGt(rs[m][i], rs[m][i - 1], "and grows with the push");
                }
            }
            if (Mode(m) == Mode.CHUNKED_4) {
                for (uint256 i; i < 3; ++i) assertGt(rs[1][i], rs[0][i], "a chunked push pays the deviation term");
            }
        }
    }

    // ------------------------------------------------------------- (b) + (c) scripted flow

    struct Flow {
        uint256 lpFees; // LP fee revenue, both tokens, raw
        uint256 publicVol;
        uint256 politeVol;
        uint256 politeFees;
        uint256 naiveVol;
        uint256 naiveFees;
        uint256 politeRefused;
        uint256 naiveRefused;
        uint256 politeImpact; // refusals with Reason.IMPACT_EXCEEDED (on the router pool: the per-block cap)
        uint256 naiveImpact;
        uint256 restoringFills; // polite agent fills that the hook priced as restoring
    }

    function _deviation(bool router) internal view returns (int24 d) {
        if (router) {
            (, d,,) = rh.congestion(key);
        } else {
            (int24 t, bool ok) = hook.twapTick(pid);
            d = ok ? _tick() - t : int24(0);
        }
    }

    /// @dev one run of the script; agent = polite (trades toward the TWAP, reads the deviation), agent2 = naive
    /// (alternates). Each step is a new block 60 s later; two public shocks (steps 10, 25) and noise every step.
    function _flow(bool router) internal returns (Flow memory f) {
        uint256 snap = vm.snapshotState();
        _setUpPool(router, 3000, L);
        Mandate memory m = _cfg(key, 50, 1e17);
        (m.floor, m.ceiling) = (2e16, 2e16); // fixed window, 2x what an agent trades per 600 s epoch: never binds
        mid = gate.createMandate(m);
        gate.enroll(mid, agent);
        gate.enroll(mid, agent2);
        tUSD.mint(agent, 1e18);
        tWETH.mint(agent, 1e18);
        tUSD.mint(agent2, 1e18);
        tWETH.mint(agent2, 1e18);
        _warmTwap();
        vm.recordLogs();
        for (uint256 i; i < STEPS; ++i) {
            _next(60);
            uint256 r = uint256(keccak256(abi.encode(i)));
            uint256 noise = 2e14 + r % 6e14;
            _outside(r & (1 << 200) != 0, -int256(noise));
            f.publicVol += noise;
            if (i == 10 || i == 25) {
                _outside(i == 10, -4e15); // ~80-tick shock, down then up
                f.publicVol += 4e15;
            }
            int24 d = _deviation(router);
            _swap(agent, d > 0, AGENT_AMT, 0); // polite: toward the TWAP (up when d <= 0)
            _swap(agent2, i % 2 == 0, AGENT_AMT, 0);
        }
        _tally(f, vm.getRecordedLogs());
        (uint256 g0, uint256 g1) = manager.getFeeGrowthGlobals(pid);
        f.lpFees = ((g0 + g1) * L) >> 128;
        vm.revertToState(snap);
    }

    function _tally(Flow memory f, Vm.Log[] memory logs) internal view {
        address last; // account of the gate swap the next PoolManager Swap belongs to
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory l = logs[i];
            if (l.emitter == address(manager) && l.topics[0] == IPoolManager.Swap.selector) {
                if (l.topics[2] != bytes32(uint256(uint160(address(gate))))) continue;
                (int128 a0, int128 a1,,,, uint24 fee) = abi.decode(l.data, (int128, int128, uint160, uint128, int24, uint24));
                uint256 amtIn = uint256(uint128(a0 < 0 ? -a0 : -a1));
                last = address(0);
                // the gate's Filled event follows in the same call; attribute by scanning ahead
                for (uint256 j = i + 1; j < logs.length; ++j) {
                    if (logs[j].emitter == address(gate) && logs[j].topics[0] == ThrottleGate.Filled.selector) {
                        last = address(uint160(uint256(logs[j].topics[2])));
                        break;
                    }
                }
                if (last == agent) {
                    f.politeVol += amtIn;
                    f.politeFees += amtIn * fee / 1e6;
                } else if (last == agent2) {
                    f.naiveVol += amtIn;
                    f.naiveFees += amtIn * fee / 1e6;
                }
            }
            if (l.emitter == address(gate) && l.topics[0] == ThrottleGate.Refused.selector) {
                address a = address(uint160(uint256(l.topics[2])));
                (Reason why,,) = abi.decode(l.data, (Reason, Fault, uint256));
                bool impact = why == Reason.IMPACT_EXCEEDED;
                if (a == agent) (f.politeRefused, f.politeImpact) = (f.politeRefused + 1, f.politeImpact + (impact ? 1 : 0));
                else if (a == agent2) (f.naiveRefused, f.naiveImpact) = (f.naiveRefused + 1, f.naiveImpact + (impact ? 1 : 0));
            }
            if (l.emitter == address(rh) && l.topics[0] == ThrottleRouterHook.SwapPriced.selector) {
                ThrottleRouterHook.Priced memory p = abi.decode(l.data, (ThrottleRouterHook.Priced));
                if (p.account == agent && p.restoring) f.restoringFills++;
            }
        }
    }

    function test_scriptedFlow() public {
        Flow memory s = _flow(false);
        Flow memory r = _flow(true);
        console2.log("(b)/(c) scripted flow, 40 blocks: public noise + 2 shocks, polite agent (toward TWAP) + naive agent (alternating)");
        console2.log("    metric | static 0.3% | router hook");
        _row("LP fee revenue (raw)", s.lpFees, r.lpFees);
        _row("public volume", s.publicVol, r.publicVol);
        _row("polite agent volume", s.politeVol, r.politeVol);
        _row("polite agent fees", s.politeFees, r.politeFees);
        _row("polite agent fee, pips per unit volume", s.politeFees * 1e6 / s.politeVol, r.politeFees * 1e6 / r.politeVol);
        _row("polite fills priced restoring", s.restoringFills, r.restoringFills);
        _row("polite refusals", s.politeRefused, r.politeRefused);
        _row("  of which IMPACT_EXCEEDED", s.politeImpact, r.politeImpact);
        _row("naive agent volume", s.naiveVol, r.naiveVol);
        _row("naive agent fee, pips per unit volume", s.naiveFees * 1e6 / s.naiveVol, r.naiveFees * 1e6 / r.naiveVol);
        _row("naive refusals", s.naiveRefused, r.naiveRefused);
        _row("  of which IMPACT_EXCEEDED", s.naiveImpact, r.naiveImpact);
        uint256 sPub = s.lpFees - s.politeFees - s.naiveFees;
        uint256 rPub = r.lpFees - r.politeFees - r.naiveFees;
        _row("public flow fees (LP revenue - agent fees, ~)", sPub, rPub);
        _row("public flow fee, pips per unit volume (~)", sPub * 1e6 / s.publicVol, rPub * 1e6 / r.publicVol);

        assertApproxEqAbs(s.politeFees * 1e6 / s.politeVol, 3000, 2, "static: every swap pays 0.3%");
        assertLt(r.politeFees * 1e6 / r.politeVol, s.politeFees * 1e6 / s.politeVol, "polite clean agent pays less per unit");
        assertGt(r.naiveFees * 1e6 / r.naiveVol, r.politeFees * 1e6 / r.politeVol, "naive pays more than polite");
        assertGt(rPub, sPub, "public flow pays more under congestion pricing");
        assertEq(s.politeRefused + s.naiveRefused, 0, "static pool: nothing refused in this flow");
        assertGt(r.politeImpact, 0, "router pool: the block cap refuses agent swaps that share a block with a shock");
        assertEq(r.politeRefused, r.politeImpact);
        assertEq(r.naiveRefused, r.naiveImpact);
        // LP revenue: in THIS flow the agent discount outweighs the public congestion surcharge (not a general claim)
        assertLt(r.lpFees, s.lpFees);
    }

    function _row(string memory k, uint256 a, uint256 b) internal pure {
        console2.log(string.concat("    ", k, " | ", vm.toString(a), " | ", vm.toString(b)));
    }

    // ------------------------------------------------------------- gas

    function _gas(bool router) internal returns (uint256 pub, uint256 gated) {
        uint256 snap = vm.snapshotState();
        _setUpPool(router, 3000, L);
        gate.enroll(mid, agent);
        _warmTwap();
        _next(60);
        uint256 g = gasleft();
        _outside(true, -1e14);
        pub = g - gasleft();
        _next(60);
        g = gasleft();
        _swap(agent, false, AMT / 10, 0);
        gated = g - gasleft();
        vm.revertToState(snap);
    }

    function test_gas() public {
        (uint256 sp, uint256 sg) = _gas(false);
        (uint256 rp, uint256 rg) = _gas(true);
        console2.log("gas (one test tx, so storage is partly warm; compare the difference, not the absolute)");
        _row("public swap via PoolSwapTest", sp, rp);
        _row("gate.swap (filled)", sg, rg);
        assertGt(rp, sp);
    }
}
