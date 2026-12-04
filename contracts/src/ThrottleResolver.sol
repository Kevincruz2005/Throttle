// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {ThrottleGate, Mandate, Seat} from "./ThrottleGate.sol";

interface IETHRegistry {
    function findOwner(string calldata label) external view returns (address);
}

/// @notice ENSIP-10 resolver for the subnames under the parent name. Live keys are read from the gate on every call.
contract ThrottleResolver {
    using Strings for uint256;
    using Strings for address;

    error NotParentOwner();
    error ReservedKey(string key);
    error UnsupportedSelector(bytes4 selector);
    error UnknownMandate(uint256 mandateId);

    event BindingSet(string label, uint256 mandateId, address account, address agentWallet);
    event TextSet(string label, string key, string value);

    struct Binding {
        uint256 mandateId; // 0 = unbound
        address account; // 0 = a mandate name
        address agentWallet;
    }

    ThrottleGate public immutable gate;
    IETHRegistry public immutable ethRegistry;
    string public parentLabel;

    mapping(bytes32 => Binding) public bindings; // by labelhash of the subname label
    mapping(bytes32 => mapping(string => string)) internal _texts;

    constructor(address gate_, address ethRegistry_, string memory parentLabel_) {
        gate = ThrottleGate(gate_);
        ethRegistry = IETHRegistry(ethRegistry_);
        parentLabel = parentLabel_;
    }

    modifier onlyParentOwner() {
        if (ethRegistry.findOwner(parentLabel) != msg.sender) revert NotParentOwner();
        _;
    }

    function setBinding(string calldata label, uint256 mandateId, address account, address agentWallet)
        external
        onlyParentOwner
    {
        // a binding to a missing mandate would make every live read revert inside the gate
        if (mandateId != 0 && gate.mandateOf(mandateId).admin == address(0)) revert UnknownMandate(mandateId);
        bindings[keccak256(bytes(label))] = Binding(mandateId, account, agentWallet);
        emit BindingSet(label, mandateId, account, agentWallet);
    }

    function setText(string calldata label, string calldata key, string calldata value) external onlyParentOwner {
        if (_isReserved(key)) revert ReservedKey(key);
        _texts[keccak256(bytes(label))][key] = value;
        emit TextSet(label, key, value);
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == 0x9061b923 || id == 0x01ffc9a7;
    }

    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory) {
        uint256 len = name.length == 0 ? 0 : uint8(name[0]);
        bytes32 h = keccak256(name[1:1 + len]);
        Binding memory b = bindings[h];
        bytes4 sel = bytes4(data[:4]);
        if (sel == 0x59d1d43c) { // text(bytes32,string)
            (, string memory key) = abi.decode(data[4:], (bytes32, string));
            return abi.encode(_text(h, b, key));
        }
        if (sel == 0x3b3b57de) return abi.encode(b.agentWallet); // addr(bytes32)
        if (sel == 0xf1cb7e06) { // addr(bytes32,uint256)
            (, uint256 coinType) = abi.decode(data[4:], (bytes32, uint256));
            bytes memory a = coinType == 60 && b.agentWallet != address(0) ? abi.encodePacked(b.agentWallet) : bytes("");
            return abi.encode(a);
        }
        revert UnsupportedSelector(sel);
    }

    /// @notice Hash of the mandate config with capacityUsed zeroed (it changes as seats grow).
    function policyHash(uint256 mandateId) public view returns (bytes32) {
        Mandate memory m = gate.mandateOf(mandateId);
        m.capacityUsed = 0;
        return keccak256(abi.encode(m));
    }

    function _text(bytes32 h, Binding memory b, string memory key) internal view returns (string memory) {
        if (b.mandateId != 0) {
            if (_eq(key, "agent-context")) return _context(b);
            (bool ok, string memory v) = b.account == address(0) ? _mandateKey(b.mandateId, key) : _agentKey(b, key);
            if (ok) return v;
        }
        return _texts[h][key];
    }

    /// @dev Live agent values come from the stored seat: no epoch roll happens in a view.
    function _agentKey(Binding memory b, string memory key) internal view returns (bool, string memory) {
        Seat memory s = gate.seatOf(b.mandateId, b.account);
        if (_eq(key, "throttle.window")) return (true, uint256(s.W).toString());
        if (_eq(key, "throttle.ssthresh")) return (true, uint256(s.S).toString());
        if (_eq(key, "throttle.used")) return (true, uint256(s.used).toString());
        if (_eq(key, "throttle.fills")) return (true, uint256(s.fills).toString());
        if (_eq(key, "throttle.agentFaults")) return (true, uint256(s.agentFaults).toString());
        if (_eq(key, "throttle.marketFaults")) return (true, uint256(s.marketFaults).toString());
        if (_eq(key, "throttle.worstCaseLoss")) return (true, gate.worstCaseLoss(b.mandateId, b.account).toString());
        if (_eq(key, "throttle.status")) {
            if (!s.active) return (true, "unenrolled");
            return (true, s.suspended ? (s.W == 0 ? "paused" : "suspended") : "active");
        }
        return (false, "");
    }

    function _mandateKey(uint256 id, string memory key) internal view returns (bool, string memory) {
        Mandate memory m = gate.mandateOf(id);
        if (_eq(key, "throttle.budget")) return (true, uint256(m.budget).toString());
        if (_eq(key, "throttle.floor")) return (true, uint256(m.floor).toString());
        if (_eq(key, "throttle.ceiling")) return (true, uint256(m.ceiling).toString());
        if (_eq(key, "throttle.capacityUsed")) return (true, uint256(m.capacityUsed).toString());
        if (_eq(key, "throttle.capacity")) return (true, gate.capacity(id).toString());
        if (_eq(key, "throttle.maxImpactBps")) return (true, uint256(m.maxImpactBps).toString());
        return (false, "");
    }

    function _context(Binding memory b) internal view returns (string memory) {
        bool agent = b.account != address(0);
        return string.concat(
            '{"v":1,"kind":"',
            agent ? "throttle-agent" : "throttle-mandate",
            '","chainId":',
            block.chainid.toString(),
            ',"gate":"',
            address(gate).toHexString(),
            '","mandateId":',
            b.mandateId.toString(),
            agent ? string.concat(',"account":"', b.account.toHexString(), '"') : "",
            ',"policyHash":"',
            uint256(policyHash(b.mandateId)).toHexString(32),
            '","disclosures":["testnet","team-seeded pool","team-run agents"]}'
        );
    }

    function _isReserved(string memory key) internal pure returns (bool) {
        bytes32 k = keccak256(bytes(key));
        string[14] memory r = [
            "agent-context", "throttle.window", "throttle.ssthresh", "throttle.used", "throttle.fills",
            "throttle.agentFaults", "throttle.marketFaults", "throttle.worstCaseLoss", "throttle.status",
            "throttle.budget", "throttle.floor", "throttle.ceiling", "throttle.capacityUsed", "throttle.capacity"
        ];
        for (uint256 i; i < r.length; ++i) if (k == keccak256(bytes(r[i]))) return true;
        return k == keccak256("throttle.maxImpactBps");
    }

    function _eq(string memory a, string memory b) internal pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }
}
