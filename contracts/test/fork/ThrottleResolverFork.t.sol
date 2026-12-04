// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {ThrottleGate, Seat} from "../../src/ThrottleGate.sol";
import {ThrottleResolver, IETHRegistry} from "../../src/ThrottleResolver.sol";

interface IRegistryState {
    struct State {
        uint8 status;
        uint64 expiry;
        address latestOwner;
        uint256 tokenId;
        uint256 resource;
    }

    function findTokenId(string calldata label) external view returns (uint256);
    function getState(uint256 anyId) external view returns (State memory);
    function setSubregistry(uint256 tokenId, address registry) external;
}

struct RoleGrant {
    address account;
    uint256 roles;
}

interface IVerifiableFactory {
    function deployProxy(address impl, uint256 salt, bytes calldata data) external returns (address);
}

interface IUserRegistry {
    function register(string calldata label, address owner, address registry, address resolver, uint256 roles, uint64 expiry)
        external
        returns (uint256);
}

/// @notice The ThrottleResolver behind real ENSv2 Sepolia (Universal Resolver). Local fork, no transactions sent.
contract ThrottleResolverForkTest is Test {
    address constant REGISTRY = 0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4;
    address constant FACTORY = 0xDa70306C98E97eCe36F997a21368e53298572991;
    address constant USER_REGISTRY_IMPL = 0x9BD8a88719068D09ecee662f36C0E3856708366a;
    address constant UR = 0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe;
    address constant AGENT_STEADY = 0x172F24C1bD597e7292e3B7e7C9708d10ffA3f40D;
    uint256 constant ROLE_REGISTRAR = 1 << 0;
    uint256 constant ROLE_REGISTRAR_ADMIN = ROLE_REGISTRAR << 128;
    uint256 constant ROLE_SET_RESOLVER = 1 << 24;
    uint256 constant ROLE_SET_RESOLVER_ADMIN = ROLE_SET_RESOLVER << 128;

    address constant GATE = 0x5c12F0A0eff4De6F3598810943900a1232842572; // deployments/sepolia.json core.deploy.gate
    address constant ACCOUNT = 0xbE4Ca2CFB1006c291FE21eF3c9B44852E6E425F5; // spike.account = AGENT_STEADY account

    ThrottleGate gate;
    ThrottleResolver resolver;
    address principal;
    address account;
    bool forked;

    function setUp() public {
        string memory url = vm.envOr("SEPOLIA_RPC_URL", string(""));
        if (bytes(url).length == 0) return; // no RPC configured: the test skips
        vm.createSelectFork(url);
        forked = true;
        gate = ThrottleGate(GATE);
        account = ACCOUNT;
        principal = IETHRegistry(REGISTRY).findOwner("throttle-kevin");
        resolver = new ThrottleResolver(address(gate), REGISTRY, "throttle-kevin");

        IRegistryState reg = IRegistryState(REGISTRY);
        uint256 tokenId = reg.findTokenId("throttle-kevin");
        uint64 expiry = reg.getState(tokenId).expiry;
        RoleGrant[] memory grants = new RoleGrant[](1);
        grants[0] = RoleGrant(principal, ROLE_REGISTRAR | ROLE_REGISTRAR_ADMIN);
        bytes memory init = abi.encodeWithSignature("initialize((address,uint256)[])", grants);
        vm.startPrank(principal);
        address proxy = IVerifiableFactory(FACTORY).deployProxy(USER_REGISTRY_IMPL, uint256(keccak256("throttle-test")), init);
        reg.setSubregistry(tokenId, proxy);
        uint256 roles = ROLE_SET_RESOLVER | ROLE_SET_RESOLVER_ADMIN;
        IUserRegistry(proxy).register("steady", principal, address(0), address(resolver), roles, expiry);
        IUserRegistry(proxy).register("mandate-1", principal, address(0), address(resolver), roles, expiry);
        resolver.setBinding("steady", 1, account, AGENT_STEADY);
        resolver.setBinding("mandate-1", 1, address(0), address(0));
        vm.stopPrank();
    }

    function _dns(string memory label) internal pure returns (bytes memory) {
        return abi.encodePacked(uint8(bytes(label).length), label, uint8(14), "throttle-kevin", uint8(3), "eth", uint8(0));
    }

    function _ur(string memory label, bytes memory call_) internal view returns (bytes memory result) {
        (bool ok, bytes memory ret) = UR.staticcall(abi.encodeWithSignature("resolve(bytes,bytes)", _dns(label), call_));
        assertTrue(ok, "UR resolve");
        address used;
        (result, used) = abi.decode(ret, (bytes, address)); // UR returns (bytes result, address resolver)
        assertEq(used, address(resolver));
    }

    function _text(string memory label, string memory key) internal view returns (string memory) {
        return abi.decode(_ur(label, abi.encodeWithSelector(0x59d1d43c, bytes32(0), key)), (string));
    }

    function test_resolvesThroughUniversalResolver() public {
        if (!forked) vm.skip(true);
        Seat memory s = gate.seatOf(1, account);
        assertEq(_text("steady", "throttle.window"), vm.toString(uint256(s.W)));
        assertEq(_text("steady", "throttle.status"), "active");
        assertEq(abi.decode(_ur("steady", abi.encodeWithSelector(0x3b3b57de, bytes32(0))), (address)), AGENT_STEADY);
        string memory ctx = _text("steady", "agent-context");
        assertTrue(vm.contains(ctx, vm.toLowercase(vm.toString(address(gate)))), "context has gate");
        assertEq(_text("mandate-1", "throttle.budget"), vm.toString(uint256(gate.mandateOf(1).budget)));
        assertTrue(vm.contains(_text("mandate-1", "agent-context"), "throttle-mandate"));
    }
}
