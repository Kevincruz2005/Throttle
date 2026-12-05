// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {GateBase} from "./ThrottleGate.t.sol";
import {MockETHRegistry} from "./ThrottleResolver.t.sol";
import {ThrottleResolver} from "../../src/ThrottleResolver.sol";
import {ThrottleTopResolver} from "../../src/ThrottleTopResolver.sol";

contract ThrottleTopResolverTest is GateBase {
    ThrottleResolver r;
    ThrottleTopResolver top;
    address parentOwner = makeAddr("parentOwner");
    address wallet1 = makeAddr("wallet1");
    address wallet2 = makeAddr("wallet2");

    function setUp() public {
        _setUpBase();
        gate.enroll(mid, agent);
        gate.enroll(mid, agent2);
        r = new ThrottleResolver(address(gate), address(new MockETHRegistry(parentOwner)), "throttle-kevin");
        vm.startPrank(parentOwner);
        r.setBinding("steady", mid, agent, wallet1);
        r.setBinding("slicer", mid, agent2, wallet2);
        r.setBinding("mandate-1", mid, address(0), address(0));
        r.setText("mandate-1", "throttle.fleet", "steady,slicer");
        vm.stopPrank();
        top = new ThrottleTopResolver(address(r), _dns("mandate-1"));
    }

    function _dns(string memory label) internal pure returns (bytes memory) {
        return abi.encodePacked(uint8(bytes(label).length), label, uint8(11), "throttle-kevin", uint8(3), "eth", uint8(0));
    }

    function _addr() internal view returns (address) {
        return abi.decode(top.resolve(_dns("top"), abi.encodeWithSelector(0x3b3b57de, bytes32(0))), (address));
    }

    function _text(string memory key) internal view returns (string memory) {
        return abi.decode(top.resolve(_dns("top"), abi.encodeWithSelector(0x59d1d43c, bytes32(0), key)), (string));
    }

    function _grow(address who) internal {
        for (uint256 i; i < 2; ++i) {
            _swap(who, false, AMT, 0);
            _next(601);
        }
    }

    function test_tieGoesToTheFirstLabel() public view {
        assertEq(top.top(), "steady");
        assertEq(_addr(), wallet1);
    }

    function test_largestLiveWindowWins_andAnswersAsThatAgent() public {
        _grow(agent2);
        assertGt(gate.seatOf(mid, agent2).W, gate.seatOf(mid, agent).W);
        assertEq(_text("throttle.top"), "slicer");
        assertEq(_addr(), wallet2);
        assertEq(_text("throttle.window"), Strings.toString(gate.seatOf(mid, agent2).W));
    }

    function test_suspendedAgentIsSkipped() public {
        _grow(agent);
        assertEq(top.top(), "steady");
        for (uint256 i; i < 3; ++i) {
            vm.prank(agent);
            gate.swap(mid, true, uint128(AMT), 0, uint64(block.timestamp - 1)); // agent fault: expired deadline
            _next(1);
        }
        assertTrue(gate.seatOf(mid, agent).suspended);
        assertEq(top.top(), "slicer");
        assertEq(_addr(), wallet2);
    }

    function test_onlyLabelsInTheFleetPolicyCount() public {
        _grow(agent);
        vm.prank(parentOwner);
        r.setText("mandate-1", "throttle.fleet", "slicer");
        assertEq(top.top(), "slicer");
    }

    function test_nobodyEligible_resolvesToNothing() public {
        vm.prank(parentOwner);
        r.setText("mandate-1", "throttle.fleet", "nobody,mandate-1,");
        assertEq(top.top(), "");
        assertEq(_addr(), address(0));
        assertEq(_text("throttle.top"), "");
        assertEq(_text("throttle.window"), "");
    }
}
