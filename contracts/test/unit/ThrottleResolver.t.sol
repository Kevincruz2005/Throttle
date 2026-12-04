// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {GateBase} from "./ThrottleGate.t.sol";
import {Mandate, Seat} from "../../src/ThrottleGate.sol";
import {ThrottleResolver} from "../../src/ThrottleResolver.sol";

contract MockETHRegistry {
    address public owner;

    constructor(address o) {
        owner = o;
    }

    function findOwner(string calldata) external view returns (address) {
        return owner;
    }
}

contract ThrottleResolverTest is GateBase {
    using Strings for uint256;

    ThrottleResolver r;
    address parentOwner = makeAddr("parentOwner");
    address wallet = makeAddr("wallet");

    function setUp() public {
        _setUpBase();
        gate.enroll(mid, agent);
        r = new ThrottleResolver(address(gate), address(new MockETHRegistry(parentOwner)), "throttle-kevin");
        vm.startPrank(parentOwner);
        r.setBinding("steady", mid, agent, wallet);
        r.setBinding("mandate-1", mid, address(0), address(0));
        vm.stopPrank();
    }

    function _dns(string memory label) internal pure returns (bytes memory) {
        return abi.encodePacked(uint8(bytes(label).length), label, uint8(11), "throttle-kevin", uint8(3), "eth", uint8(0));
    }

    function _text(string memory label, string memory key) internal view returns (string memory) {
        return abi.decode(r.resolve(_dns(label), abi.encodeWithSelector(0x59d1d43c, bytes32(0), key)), (string));
    }

    function _s(uint256 n) internal pure returns (string memory) {
        return n.toString();
    }

    function _assertAgentKeys() internal view {
        Seat memory s = gate.seatOf(mid, agent);
        assertEq(_text("steady", "throttle.window"), _s(s.W));
        assertEq(_text("steady", "throttle.ssthresh"), _s(s.S));
        assertEq(_text("steady", "throttle.used"), _s(s.used));
        assertEq(_text("steady", "throttle.fills"), _s(s.fills));
        assertEq(_text("steady", "throttle.agentFaults"), _s(s.agentFaults));
        assertEq(_text("steady", "throttle.marketFaults"), _s(s.marketFaults));
        assertEq(_text("steady", "throttle.worstCaseLoss"), _s(gate.worstCaseLoss(mid, agent)));
    }

    function test_liveKeysTrackGate() public {
        _assertAgentKeys();
        _swap(agent, false, AMT, 0);
        _assertAgentKeys();
        assertGt(gate.seatOf(mid, agent).fills, 0);
        assertEq(_text("steady", "throttle.fills"), "1");
        _next(601);
        _swap(agent, false, AMT, 0);
        _assertAgentKeys();
        // an agent fault changes agentFaults and halves W
        vm.prank(agent);
        gate.swap(mid, true, uint128(AMT), 0, uint64(block.timestamp - 1));
        _assertAgentKeys();
        assertEq(_text("steady", "throttle.agentFaults"), "1");
    }

    function test_statusStrings() public {
        assertEq(_text("steady", "throttle.status"), "active");
        for (uint256 i; i < 3; ++i) {
            _next(1);
            vm.prank(agent);
            gate.swap(mid, true, uint128(AMT), 0, uint64(block.timestamp - 1));
        }
        assertGt(gate.seatOf(mid, agent).W, 0);
        assertEq(_text("steady", "throttle.status"), "suspended");
        gate.reinstate(mid, agent);
        gate.pause(mid, agent);
        assertEq(_text("steady", "throttle.status"), "paused");
        vm.prank(parentOwner);
        r.setBinding("ghost", mid, agent2, address(0)); // agent2 is not enrolled
        assertEq(_text("ghost", "throttle.status"), "unenrolled");
    }

    function test_mandateKeys() public {
        Mandate memory m = gate.mandateOf(mid);
        assertEq(_text("mandate-1", "throttle.budget"), _s(m.budget));
        assertEq(_text("mandate-1", "throttle.floor"), _s(m.floor));
        assertEq(_text("mandate-1", "throttle.ceiling"), _s(m.ceiling));
        assertEq(_text("mandate-1", "throttle.capacityUsed"), _s(m.capacityUsed));
        assertEq(_text("mandate-1", "throttle.capacity"), _s(gate.capacity(mid)));
        assertEq(_text("mandate-1", "throttle.maxImpactBps"), _s(m.maxImpactBps));
        assertEq(_text("mandate-1", "throttle.window"), ""); // agent key on a mandate name: not live
        gate.enroll(mid, agent2);
        assertEq(_text("mandate-1", "throttle.capacityUsed"), _s(gate.mandateOf(mid).capacityUsed));
    }

    function test_agentContextExact() public view {
        string memory expect = string.concat(
            '{"v":1,"kind":"throttle-agent","chainId":',
            block.chainid.toString(),
            ',"gate":"',
            Strings.toHexString(address(gate)),
            '","mandateId":',
            _s(mid),
            ',"account":"',
            Strings.toHexString(agent),
            '","policyHash":"',
            Strings.toHexString(uint256(r.policyHash(mid)), 32),
            '","disclosures":["testnet","team-seeded pool","team-run agents"]}'
        );
        assertEq(_text("steady", "agent-context"), expect);
        string memory m = _text("mandate-1", "agent-context");
        assertEq(
            m,
            string.concat(
                '{"v":1,"kind":"throttle-mandate","chainId":',
                block.chainid.toString(),
                ',"gate":"',
                Strings.toHexString(address(gate)),
                '","mandateId":',
                _s(mid),
                ',"policyHash":"',
                Strings.toHexString(uint256(r.policyHash(mid)), 32),
                '","disclosures":["testnet","team-seeded pool","team-run agents"]}'
            )
        );
    }

    function test_policyHashIgnoresCapacityUsed() public {
        bytes32 h = r.policyHash(mid);
        gate.enroll(mid, agent2); // raises capacityUsed
        assertEq(r.policyHash(mid), h);
    }

    function test_dnsParsing() public {
        vm.startPrank(parentOwner);
        string memory l63 = "abcdefghijabcdefghijabcdefghijabcdefghijabcdefghijabcdefghijabc";
        assertEq(bytes(l63).length, 63);
        r.setBinding(l63, mid, agent, wallet);
        r.setText(l63, "agent-endpoint[web]", "w63");
        r.setText("a", "agent-endpoint[web]", "single");
        r.setBinding("a", mid, agent, wallet);
        vm.stopPrank();
        assertEq(_text(l63, "agent-endpoint[web]"), "w63");
        // single label, no parent
        bytes memory single = abi.encodePacked(uint8(1), "a", uint8(0));
        assertEq(abi.decode(r.resolve(single, abi.encodeWithSelector(0x59d1d43c, bytes32(0), "agent-endpoint[web]")), (string)), "single");
        // nested: only the first label counts
        bytes memory nested = abi.encodePacked(uint8(1), "a", uint8(5), "extra", uint8(11), "throttle-kevin", uint8(3), "eth", uint8(0));
        assertEq(abi.decode(r.resolve(nested, abi.encodeWithSelector(0x59d1d43c, bytes32(0), "agent-endpoint[web]")), (string)), "single");
    }

    function test_addrBothForms() public view {
        bytes32 n = bytes32(0);
        assertEq(abi.decode(r.resolve(_dns("steady"), abi.encodeWithSelector(0x3b3b57de, n)), (address)), wallet);
        assertEq(abi.decode(r.resolve(_dns("steady"), abi.encodeWithSelector(0xf1cb7e06, n, uint256(60))), (bytes)), abi.encodePacked(wallet));
        assertEq(abi.decode(r.resolve(_dns("steady"), abi.encodeWithSelector(0xf1cb7e06, n, uint256(0))), (bytes)), "");
        assertEq(abi.decode(r.resolve(_dns("mandate-1"), abi.encodeWithSelector(0x3b3b57de, n)), (address)), address(0));
        assertEq(abi.decode(r.resolve(_dns("mandate-1"), abi.encodeWithSelector(0xf1cb7e06, n, uint256(60))), (bytes)), "");
    }

    function test_unboundEmpty() public view {
        assertEq(_text("nobody", "throttle.window"), "");
        assertEq(_text("nobody", "agent-context"), "");
        assertEq(abi.decode(r.resolve(_dns("nobody"), abi.encodeWithSelector(0x3b3b57de, bytes32(0))), (address)), address(0));
    }

    function test_unsupportedSelectorReverts() public {
        vm.expectRevert(abi.encodeWithSelector(ThrottleResolver.UnsupportedSelector.selector, bytes4(0xdeadbeef)));
        r.resolve(_dns("steady"), abi.encodeWithSelector(0xdeadbeef, bytes32(0)));
    }

    function test_storedTextAndReserved() public {
        vm.startPrank(parentOwner);
        r.setText("steady", "agent-endpoint[mcp]", "https://mcp");
        string[15] memory keys = [
            "agent-context", "throttle.window", "throttle.ssthresh", "throttle.used", "throttle.fills",
            "throttle.agentFaults", "throttle.marketFaults", "throttle.worstCaseLoss", "throttle.status",
            "throttle.budget", "throttle.floor", "throttle.ceiling", "throttle.capacityUsed", "throttle.capacity",
            "throttle.maxImpactBps"
        ];
        for (uint256 i; i < keys.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(ThrottleResolver.ReservedKey.selector, keys[i]));
            r.setText("steady", keys[i], "x");
        }
        vm.stopPrank();
        assertEq(_text("steady", "agent-endpoint[mcp]"), "https://mcp");
    }

    function test_onlyParentOwnerWrites() public {
        vm.expectRevert(ThrottleResolver.NotParentOwner.selector);
        r.setBinding("x", 1, agent, wallet);
        vm.expectRevert(ThrottleResolver.NotParentOwner.selector);
        r.setText("x", "k", "v");
    }

    function test_bindingToUnknownMandateReverts() public {
        vm.prank(parentOwner);
        vm.expectRevert(abi.encodeWithSelector(ThrottleResolver.UnknownMandate.selector, 99));
        r.setBinding("ghost", 99, agent, wallet);
    }

    function test_supportsInterface() public view {
        assertTrue(r.supportsInterface(0x9061b923));
        assertTrue(r.supportsInterface(0x01ffc9a7));
        assertFalse(r.supportsInterface(0xffffffff));
    }

    function test_gasTextResolve() public {
        uint256 g = gasleft();
        _text("steady", "throttle.window");
        emit log_named_uint("resolve(text throttle.window) gas", g - gasleft());
    }
}
