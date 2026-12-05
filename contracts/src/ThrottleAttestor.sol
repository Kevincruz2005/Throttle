// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ThrottleGate, Seat} from "./ThrottleGate.sol";
import {ThrottleResolver} from "./ThrottleResolver.sol";

interface IAgentIdentity {
    function getAgentWallet(uint256 agentId) external view returns (address);
}

interface IAgentReputation {
    function giveFeedback(
        uint256 agentId,
        int128 value,
        uint8 valueDecimals,
        string calldata tag1,
        string calldata tag2,
        string calldata endpoint,
        string calldata feedbackURI,
        bytes32 feedbackHash
    ) external;
}

/// @notice ERC-8004 feedback that cannot be faked. Anyone may call attest(label, agentId); this contract, which has no owner and
/// no settings, posts to the ERC-8004 Reputation Registry the window the gate lets the agent use right now (tUSD, 6 decimals; 0
/// while suspended or not enrolled), tagged "throttle.window" and the seat's status. The number comes only from the fills and
/// faults the gate recorded, so a reader that filters getSummary by this address (as ERC-8004 requires, against Sybil feedback)
/// gets earned authority, not opinions. It is the stored window, the same number ENS shows as throttle.window.
/// Binding: the ERC-8004 agent's agentWallet must be the wallet the ENS name is bound to; setting an agentWallet needs that
/// wallet's signature, so only the key that trades as the agent can link an identity to its window.
/// At most one feedback per agent per mandate epoch: the series follows the window, and no caller can flood the average.
contract ThrottleAttestor {
    string constant TAG = "throttle.window";
    uint8 constant DECIMALS = 6; // the mandate numeraire (tUSD)

    ThrottleResolver public immutable base;
    ThrottleGate public immutable gate;
    IAgentIdentity public immutable identity;
    IAgentReputation public immutable reputation;
    mapping(uint256 agentId => uint64) public lastAttested;

    error NotAnAgent();
    error WalletMismatch();
    error TooSoon(uint64 next);

    constructor(address base_, address identity_, address reputation_) {
        base = ThrottleResolver(base_);
        gate = base.gate();
        identity = IAgentIdentity(identity_);
        reputation = IAgentReputation(reputation_);
    }

    function attest(string calldata label, uint256 agentId) external returns (uint128 window, string memory status) {
        (uint256 mandateId, address account, address wallet) = base.bindings(keccak256(bytes(label)));
        if (account == address(0) || wallet == address(0)) revert NotAnAgent(); // unbound, or a mandate name
        if (identity.getAgentWallet(agentId) != wallet) revert WalletMismatch();
        uint64 last = lastAttested[agentId];
        uint64 next = last + gate.mandateOf(mandateId).epoch;
        if (last != 0 && block.timestamp < next) revert TooSoon(next);
        lastAttested[agentId] = uint64(block.timestamp);

        Seat memory s = gate.seatOf(mandateId, account);
        // a suspended seat keeps W as recovery memory, but cannot use it: report what the agent may spend now
        if (!s.active) status = "inactive";
        else if (s.suspended) status = "suspended";
        else (window, status) = (s.W, "active");
        string memory name = string.concat(label, ".", base.parentLabel(), ".eth");
        reputation.giveFeedback(agentId, int128(window), DECIMALS, TAG, status, name, "", bytes32(0));
    }
}
