// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// M1 spike target: `ping` is registered on the Bloxchain account, `pong` deliberately is not.
contract Ping {
    uint256 public count;

    event Pinged(address caller, uint256 count);

    function ping() external {
        emit Pinged(msg.sender, ++count);
    }

    function pong() external {
        emit Pinged(msg.sender, ++count);
    }
}
