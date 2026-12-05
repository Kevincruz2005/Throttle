// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ThrottleGate, Seat} from "./ThrottleGate.sol";
import {ThrottleResolver} from "./ThrottleResolver.sol";

/// @notice ENSIP-10 resolver for one name (e.g. top.throttle-kevin.eth) that always answers as the fleet's best agent right now:
/// the active, unsuspended agent with the largest live window among the labels in the fleet policy record (`throttle.fleet` on the
/// mandate name, written by the principal and pruned by the steward). Every query is answered by ThrottleResolver as that agent, so
/// addr is its wallet and the live throttle.* records are its own; `throttle.top` names it. Holds no state and has no owner.
contract ThrottleTopResolver {
    bytes4 constant TEXT = 0x59d1d43c; // text(bytes32,string)

    ThrottleResolver public immutable base;
    ThrottleGate public immutable gate;
    bytes public fleetName; // DNS-encoded name whose `throttle.fleet` record lists the candidates, comma-separated

    constructor(address base_, bytes memory fleetName_) {
        base = ThrottleResolver(base_);
        gate = base.gate();
        fleetName = fleetName_;
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == 0x9061b923 || id == 0x01ffc9a7;
    }

    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory) {
        string memory label = top();
        if (bytes4(data[:4]) == TEXT) {
            (, string memory key) = abi.decode(data[4:], (bytes32, string));
            if (keccak256(bytes(key)) == keccak256("throttle.top")) return abi.encode(label);
        }
        // nobody eligible: an empty first label, which ThrottleResolver answers as an unbound name (zero address, empty text)
        bytes memory rest = name[1 + uint8(name[0]):];
        return base.resolve(abi.encodePacked(uint8(bytes(label).length), label, rest), data);
    }

    /// @notice The fleet label with the largest live window; ties go to the earlier label. Empty if none is eligible.
    function top() public view returns (string memory best) {
        bytes memory fleet = bytes(abi.decode(base.resolve(fleetName, abi.encodeWithSelector(TEXT, bytes32(0), "throttle.fleet")), (string)));
        uint256 bestW;
        uint256 start;
        for (uint256 i; i <= fleet.length; ++i) {
            if (i < fleet.length && fleet[i] != ",") continue;
            string memory label = string(_slice(fleet, start, i));
            start = i + 1;
            (uint256 mandateId, address account,) = base.bindings(keccak256(bytes(label)));
            if (account == address(0)) continue; // unbound, or a mandate name
            Seat memory s = gate.seatOf(mandateId, account);
            if (!s.active || s.suspended || s.W <= bestW) continue;
            (best, bestW) = (label, s.W);
        }
    }

    function _slice(bytes memory b, uint256 from, uint256 to) private pure returns (bytes memory out) {
        out = new bytes(to - from);
        for (uint256 i; i < out.length; ++i) out[i] = b[from + i];
    }
}
