// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {GateBase} from "./ThrottleGate.t.sol";
import {MockETHRegistry} from "./ThrottleResolver.t.sol";
import {ThrottleResolver} from "../../src/ThrottleResolver.sol";
import {ThrottleAttestor} from "../../src/ThrottleAttestor.sol";

contract MockIdentity {
    mapping(uint256 => address) public getAgentWallet;
    mapping(uint256 => address) public ownerOf;

    function set(uint256 id, address owner, address wallet) external {
        (ownerOf[id], getAgentWallet[id]) = (owner, wallet);
    }
}

/// Mirrors the ERC-8004 ReputationRegistry rules that matter here: decimals <= 18, no feedback from the agent's owner.
contract MockReputation {
    struct Feedback {
        address client;
        int128 value;
        uint8 decimals;
        string tag1;
        string tag2;
        string endpoint;
    }

    MockIdentity immutable identity;
    mapping(uint256 => Feedback[]) public feedback;

    constructor(MockIdentity i) {
        identity = i;
    }

    function giveFeedback(uint256 agentId, int128 value, uint8 dec, string memory t1, string memory t2, string memory ep, string memory, bytes32)
        external
    {
        require(dec <= 18, "too many decimals");
        require(identity.ownerOf(agentId) != msg.sender, "Self-feedback not allowed");
        feedback[agentId].push(Feedback(msg.sender, value, dec, t1, t2, ep));
    }

    function count(uint256 agentId) external view returns (uint256) {
        return feedback[agentId].length;
    }

    function last(uint256 agentId) external view returns (Feedback memory) {
        return feedback[agentId][feedback[agentId].length - 1];
    }
}

contract ThrottleAttestorTest is GateBase {
    ThrottleResolver r;
    MockIdentity id;
    MockReputation rep;
    ThrottleAttestor att;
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
        vm.stopPrank();
        id = new MockIdentity();
        id.set(1, parentOwner, wallet1);
        id.set(2, parentOwner, wallet2);
        rep = new MockReputation(id);
        att = new ThrottleAttestor(address(r), address(id), address(rep));
    }

    function _last(uint256 agentId) internal view returns (MockReputation.Feedback memory) {
        return rep.last(agentId);
    }

    function test_postsTheWindowTheGateEnforces() public {
        att.attest("steady", 1);
        MockReputation.Feedback memory f = _last(1);
        assertEq(f.client, address(att));
        assertEq(f.value, int128(gate.seatOf(mid, agent).W));
        assertGt(f.value, 0);
        assertEq(f.decimals, 6);
        assertEq(f.tag1, "throttle.window");
        assertEq(f.tag2, "active");
        assertEq(f.endpoint, "steady.throttle-kevin.eth");
    }

    function test_identityWalletMustBeTheEnsBoundWallet() public {
        vm.expectRevert(ThrottleAttestor.WalletMismatch.selector);
        att.attest("steady", 2); // agent 2's wallet is slicer's
        id.set(3, address(this), address(0));
        vm.expectRevert(ThrottleAttestor.WalletMismatch.selector);
        att.attest("steady", 3);
    }

    function test_mandateOrUnboundNames_revert() public {
        vm.expectRevert(ThrottleAttestor.NotAnAgent.selector);
        att.attest("mandate-1", 1);
        vm.expectRevert(ThrottleAttestor.NotAnAgent.selector);
        att.attest("nobody", 1);
    }

    function test_oncePerEpoch_thenFollowsTheWindow() public {
        att.attest("steady", 1);
        int128 before = _last(1).value;
        vm.expectRevert(abi.encodeWithSelector(ThrottleAttestor.TooSoon.selector, uint64(block.timestamp + 600)));
        att.attest("steady", 1);
        for (uint256 i; i < 2; ++i) {
            _swap(agent, false, AMT, 0);
            _next(601);
        }
        att.attest("steady", 1);
        assertEq(rep.count(1), 2);
        assertEq(_last(1).value, int128(gate.seatOf(mid, agent).W));
        assertGt(_last(1).value, before);
    }

    function test_suspendedAgentReportsZero_thoughTheGateKeepsW() public {
        for (uint256 i; i < 3; ++i) {
            vm.prank(agent);
            gate.swap(mid, true, uint128(AMT), 0, uint64(block.timestamp - 1)); // agent fault: expired deadline
            _next(1);
        }
        assertTrue(gate.seatOf(mid, agent).suspended);
        assertGt(gate.seatOf(mid, agent).W, 0);
        att.attest("steady", 1);
        assertEq(_last(1).value, 0);
        assertEq(_last(1).tag2, "suspended");
    }

    function test_theRegistryRefusesTheOwner_notTheAttestor() public {
        vm.prank(parentOwner);
        vm.expectRevert(bytes("Self-feedback not allowed"));
        rep.giveFeedback(1, 1, 6, "throttle.window", "active", "", "", bytes32(0));
        att.attest("slicer", 2);
        assertEq(_last(2).client, address(att));
    }
}
