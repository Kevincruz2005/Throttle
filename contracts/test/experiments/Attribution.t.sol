// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";
import {GateBase} from "../unit/ThrottleGate.t.sol";
import {ThrottleGate, Seat, Reason, Fault} from "../../src/ThrottleGate.sol";

/// @dev Fault attribution accuracy: randomized episodes whose true cause is known by construction, labelled by the gate.
/// Truth classes: 0 agent oversize, 1 outside push beyond devBps, 2 normal swap. Extras: 3 oversize while the market is pushed,
/// 4 in-window swap whose own price impact breaches maxImpactBps (reported, not asserted).
contract AttributionTest is GateBase {
    uint256 constant M = 240;
    bytes32 seed = keccak256("throttle attribution");
    uint256 mid2;

    // label columns: 0 NONE(filled), 1 AGENT_FAULT, 2 MARKET_FAULT
    uint256[3][5] cm;
    uint256[9][5] reasons; // truth class x Reason

    function setUp() public {
        _setUpBase();
        gate.enroll(mid, agent);
        gate.enroll(mid, agent2);
        mid2 = gate.createMandate(_cfg(key, 10, 1e16));
        gate.enroll(mid2, agent);
    }

    function _r(uint256 mod) internal returns (uint256) {
        seed = keccak256(abi.encode(seed));
        return uint256(seed) % mod;
    }

    function _roomFor(uint256 id, address who) internal returns (uint256) {
        gate.poke(id, who);
        Seat memory s = gate.seatOf(id, who);
        if (s.suspended) {
            gate.reinstate(id, who);
            s = gate.seatOf(id, who);
        }
        return s.W > s.used ? s.W - s.used : 0;
    }

    /// @dev agent swap, returns (label, reason) from the gate's events
    function _go(uint256 id, address who, bool zfo, uint256 amt) internal returns (uint8 label, uint8 reason) {
        tUSD.mint(who, 1e16);
        tWETH.mint(who, 1e16);
        vm.recordLogs();
        vm.prank(who);
        gate.swap(id, zfo, uint128(amt), 0, uint64(block.timestamp + 1000));
        Vm.Log[] memory l = vm.getRecordedLogs();
        for (uint256 i; i < l.length; ++i) {
            if (l[i].emitter != address(gate)) continue;
            if (l[i].topics[0] == ThrottleGate.Refused.selector) {
                (uint8 r, uint8 f,) = abi.decode(l[i].data, (uint8, uint8, uint256));
                return (f, r);
            }
            if (l[i].topics[0] == ThrottleGate.Filled.selector) return (0, 0);
        }
        revert("no verdict event");
    }

    function _push(uint256 amt, bool zfo) internal returns (uint256 got) {
        uint256 b = (zfo ? tWETH : tUSD).balanceOf(address(this));
        _outside(zfo, -int256(amt));
        got = (zfo ? tWETH : tUSD).balanceOf(address(this)) - b;
    }

    function _unpush(uint256 got, bool zfo) internal {
        _outside(!zfo, -int256(got));
        for (uint256 i; i < 4; ++i) _warmTwap(); // flush the 8-slot ring
    }

    function test_attributionConfusionMatrix() public {
        _warmTwap();
        for (uint256 e; e < M + 60; ++e) {
            address who = _r(2) == 0 ? agent : agent2;
            uint256 cls = e < M ? e % 3 : (e < M + 30 ? 3 : 4); // first M cycle the 3 truth classes, then the extras
            uint8 label;
            uint8 reason;
            bool zfo = _r(2) == 0;
            if (cls == 0) {
                uint256 room = _roomFor(mid, who);
                (label, reason) = _go(mid, who, zfo, room * 11 / 10 + 1e12 + _r(3e15));
            } else if (cls == 1 || cls == 3) {
                uint256 room = _roomFor(mid, who);
                bool pz = _r(2) == 0;
                uint256 got = _push(2e16 + _r(4e16), pz);
                _next(100);
                uint256 amt = cls == 1 ? 1e12 + _r(room > 3e14 ? 3e14 : (room > 2e12 ? room - 1e12 : 1)) : room * 11 / 10 + 1e12 + _r(3e15);
                if (cls == 1 && room < 2e12) amt = 1e12; // seat out of room cannot be tested as market-only; room is >= floor in practice
                (label, reason) = _go(mid, who, zfo, amt);
                _outside(!pz, -int256(got)); // same-block restore; the pushed price is never observed
                for (uint256 i; i < 4; ++i) _warmTwap();
            } else if (cls == 2) {
                uint256 room = _roomFor(mid, who);
                uint256 cap = room * 9 / 10 > 3e14 ? 3e14 : room * 9 / 10;
                (label, reason) = _go(mid, who, zfo, 1e12 + _r(cap - 1e12));
            } else {
                _roomFor(mid2, agent);
                (label, reason) = _go(mid2, agent, true, 7e14 + _r(3e14 + 1));
                who = agent;
            }
            cm[cls][label]++;
            reasons[cls][reason]++;
            _next(100 + _r(600));
        }

        string[5] memory names = ["agent oversize", "outside push > devBps", "normal swap", "oversize during push", "in-window impact breach"];
        for (uint256 c; c < 5; ++c) {
            console2.log(names[c]);
            console2.log("  gate says  NONE/Filled | AGENT_FAULT | MARKET_FAULT:");
            console2.log(cm[c][0], cm[c][1], cm[c][2]);
            console2.log("  by Reason (NONE,OVER_WINDOW,POOL,DEADLINE,COOLDOWN,SUSPENDED,SPOT_DEV,IMPACT,MIN_OUT):");
            console2.log(reasons[c][0], reasons[c][1], reasons[c][2]);
            console2.log(reasons[c][3], reasons[c][4], reasons[c][5]);
            console2.log(reasons[c][6], reasons[c][7], reasons[c][8]);
        }
        assertEq(cm[0][1], M / 3, "agent oversize -> AGENT_FAULT only");
        assertEq(cm[1][2], M / 3, "outside push -> MARKET_FAULT only");
        assertEq(cm[2][0], M / 3, "normal -> no fault");
        assertEq(cm[3][1], 30, "oversize during push is the agent's");
    }
}
