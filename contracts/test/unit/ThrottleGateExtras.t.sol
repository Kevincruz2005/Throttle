// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ThrottleGate, Mandate, Seat} from "../../src/ThrottleGate.sol";
import {GateBase} from "./ThrottleGate.t.sol";

/// @dev setCeiling, swapEscalated and portability (setAcceptFrom).
contract ThrottleGateExtrasTest is GateBase {
    uint256 midA;

    function setUp() public {
        _setUpBase();
        midA = mid;
        gate.enroll(mid, agent);
    }

    function _seat(uint256 id) internal view returns (Seat memory) {
        return gate.seatOf(id, agent);
    }

    function _earn() internal {
        _swap(agent, false, AMT, 0);
        _next(601);
        _swap(agent, false, AMT, 0);
    }

    function _esc(uint256 amt, uint64 deadline) internal returns (uint256) {
        vm.prank(agent);
        return gate.swapEscalated(mid, true, uint128(amt), 0, deadline);
    }

    // ------------------------------------------------------------- setCeiling

    function test_setCeilingAdminOnlyAndFloorChecked() public {
        vm.prank(agent);
        vm.expectRevert(ThrottleGate.NotAdmin.selector);
        gate.setCeiling(mid, 2e15);
        vm.expectRevert(ThrottleGate.BadConfig.selector);
        gate.setCeiling(mid, F - 1);
        vm.expectEmit(true, false, false, true, address(gate));
        emit ThrottleGate.CeilingSet(mid, 8e15, 2e15);
        gate.setCeiling(mid, 2e15);
        assertEq(gate.mandateOf(mid).ceiling, 2e15);
    }

    function test_growthCappedByNewCeiling() public {
        gate.setCeiling(mid, F + 3e14);
        _earn();
        assertEq(_seat(mid).W, F + 3e14);
    }

    function test_loweredCeilingKeepsExistingW() public {
        _earn();
        uint128 w = _seat(mid).W;
        gate.setCeiling(mid, F);
        assertEq(_seat(mid).W, w);
        _next(601);
        _swap(agent, false, AMT, 0);
        assertEq(_seat(mid).W, w, "growth stops, W does not shrink");
    }

    // ------------------------------------------------------------- swapEscalated

    function _escMandate() internal {
        mid = gate.createMandate(_cfg(key, 100, 1e16)); // 3e15 costs ~60 bps
        gate.enroll(mid, agent);
    }

    function test_escalatedFillsAboveWindowWithoutTouchingIt() public {
        _escMandate();
        _swap(agent, true, AMT / 2, 0); // some state: used > 0
        _next(1);
        Seat memory a = _seat(mid);
        uint256 usd = tUSD.balanceOf(agent);
        uint256 weth = tWETH.balanceOf(agent);
        vm.expectEmit(true, true, false, false, address(gate));
        emit ThrottleGate.Escalated(mid, agent, 3e15, 0);
        uint256 out = _esc(3e15, uint64(block.timestamp + 10)); // 3 x W
        assertGt(out, 0);
        Seat memory b = _seat(mid);
        assertEq(usd - tUSD.balanceOf(agent), 3e15);
        assertEq(tWETH.balanceOf(agent) - weth, out);
        assertEq(tUSD.balanceOf(address(gate)), 0);
        assertEq(tWETH.balanceOf(address(gate)), 0);
        assertEq(b.W, a.W);
        assertEq(b.S, a.S);
        assertEq(b.used, a.used);
        assertEq(b.credited, a.credited);
        assertEq(b.qualityAcc, a.qualityAcc);
        assertEq(b.qualityN, a.qualityN);
        assertEq(b.strikes, a.strikes);
        assertEq(b.agentFaults, a.agentFaults);
        assertEq(b.minDev, a.minDev);
        assertEq(b.fills, a.fills + 1);
        assertEq(b.lastBlock, block.number);
        assertEq(gate.mandateOf(mid).capacityUsed, a.W);
    }

    function test_escalatedRevertsOverCeilingExpiredSuspendedNotEnrolled() public {
        _escMandate();
        vm.expectRevert(ThrottleGate.OverCeiling.selector);
        _esc(9e15, uint64(block.timestamp + 10));
        vm.expectRevert(ThrottleGate.Expired.selector);
        _esc(1e14, uint64(block.timestamp - 1));
        vm.prank(agent2);
        vm.expectRevert(ThrottleGate.NotEnrolled.selector);
        gate.swapEscalated(mid, true, 1e14, 0, uint64(block.timestamp + 10));
        vm.prank(agent);
        vm.expectRevert(ThrottleGate.ZeroAmount.selector);
        gate.swapEscalated(mid, true, 0, 0, uint64(block.timestamp + 10));
        gate.pause(mid, agent);
        vm.expectRevert(ThrottleGate.SuspendedSeat.selector);
        _esc(1e14, uint64(block.timestamp + 10));
    }

    function test_escalatedMarketFaultRevertsAndMovesNothing() public {
        // default mandate: 50 bps cap, a 3e15 swap costs ~60
        uint256 usd = tUSD.balanceOf(agent);
        vm.expectRevert(); // wrapped ImpactExceeded
        _esc(3e15, uint64(block.timestamp + 10));
        vm.expectRevert(); // MinOutNotMet
        vm.prank(agent);
        gate.swapEscalated(mid, true, 1e14, type(uint128).max, uint64(block.timestamp + 10));
        assertEq(tUSD.balanceOf(agent), usd);
        assertEq(tUSD.balanceOf(address(gate)), 0);
        assertEq(tWETH.balanceOf(address(gate)), 0);
        assertEq(_seat(mid).fills, 0);
    }

    // ------------------------------------------------------------- portability

    function test_setAcceptFromAdminOnlyAndBounded() public {
        vm.prank(agent);
        vm.expectRevert(ThrottleGate.NotAdmin.selector);
        gate.setAcceptFrom(mid, 1, true);
        for (uint256 i = 1; i <= 8; ++i) gate.setAcceptFrom(mid, i + 100, true);
        vm.expectRevert(ThrottleGate.TooManyIssuers.selector);
        gate.setAcceptFrom(mid, 999, true);
        gate.setAcceptFrom(mid, 101, false); // removing keeps the slot listed...
        assertFalse(gate.acceptFrom(mid, 101));
        gate.setAcceptFrom(mid, 101, true); // ...so re-adding does not need a new one
        assertTrue(gate.acceptFrom(mid, 101));
    }

    function _issuerWithEarnedW() internal returns (uint128 maxW) {
        Mandate memory c = _cfg(key, 50, 1e16);
        c.step = 4e15;
        mid = gate.createMandate(c);
        midA = mid;
        gate.enroll(mid, agent);
        _earn();
        maxW = _seat(mid).maxW;
        assertGt(maxW, 4e15);
    }

    function test_portabilityOnlyWhenAccepted() public {
        uint128 maxW = _issuerWithEarnedW();
        Mandate memory c = _cfg(key, 50, 1e16);
        uint256 b = gate.createMandate(c);
        gate.enroll(b, agent);
        assertEq(gate.seatOf(b, agent).S, F, "not accepted: default S = F");

        uint256 b2 = gate.createMandate(c);
        gate.setAcceptFrom(b2, midA, true);
        gate.setAcceptFrom(b2, b2, true); // self and nonexistent issuers are ignored
        gate.setAcceptFrom(b2, 777, true);
        gate.enroll(b2, agent);
        assertEq(gate.seatOf(b2, agent).S, maxW / 2);
        assertEq(gate.seatOf(b2, agent).W, F);

        c.ceiling = 2e15; // S is capped by this mandate's ceiling
        uint256 b3 = gate.createMandate(c);
        gate.setAcceptFrom(b3, midA, true);
        gate.enroll(b3, agent);
        assertEq(gate.seatOf(b3, agent).S, 2e15);

        uint256 b4 = gate.createMandate(c);
        gate.setAcceptFrom(b4, midA, true);
        gate.setAcceptFrom(b4, midA, false);
        gate.enroll(b4, agent);
        assertEq(gate.seatOf(b4, agent).S, F, "revoked");
    }

    function test_slowStartClimbsToEarnedS() public {
        _issuerWithEarnedW();
        Mandate memory c = _cfg(key, 50, 1e16);
        c.ceiling = 2e15 + 5e14;
        mid = gate.createMandate(c);
        gate.setAcceptFrom(mid, midA, true);
        gate.enroll(mid, agent);
        uint128 s0 = _seat(mid).S;
        assertGt(s0, 2 * F);
        _next(601);
        _earn();
        assertEq(_seat(mid).W, 2 * F, "doubles while W < S");
    }
}
