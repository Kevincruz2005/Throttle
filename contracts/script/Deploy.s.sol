// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {HookMiner} from "@uniswap/v4-periphery/src/utils/HookMiner.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {ThrottleHook} from "../src/ThrottleHook.sol";
import {ThrottleGate} from "../src/ThrottleGate.sol";
import {TestToken} from "../src/test-tokens/TestToken.sol";

/// @notice M3 deploy (Sepolia). TEST TOKENS, TEAM-SEEDED POOL. Broadcast as Principal:
///   forge script script/Deploy.s.sol --rpc-url $RPC --broadcast   (PRINCIPAL_PK read from env, never passed on the command line)
/// Env: STEADY_ACCOUNT (AGENT_STEADY's BasicAccount), ATTACKER_ADDR. Addresses are read from the broadcast file by scripts/setup-mandate.js.
contract Deploy is Script {
    using PoolIdLibrary for PoolKey;

    address constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    IPoolManager constant PM = IPoolManager(0xE03A1074c86CFeDd5C142C4F04F1a1536e203543);
    PoolModifyLiquidityTest constant LIQ = PoolModifyLiquidityTest(0x0C478023803a644c94c4CE1C1e7b9A087e411B0A);
    string constant TUSD_NAME = "Throttle Test USD (TEST TOKEN - NO VALUE)";
    string constant TWETH_NAME = "Throttle Test WETH (TEST TOKEN - NO VALUE)";

    // storage, not locals: keeps `run` under the stack limit
    TestToken tUSD;
    TestToken tWETH;
    ThrottleGate gate;
    ThrottleHook hook;
    PoolKey key;
    bytes32 salt;
    uint160 sqrtP;
    uint128 liq;

    function run() external {
        vm.startBroadcast(vm.envUint("PRINCIPAL_PK")); // key from env: a --private-key flag would show in `ps`
        (, address me,) = vm.readCallers();

        // tUSD must have the LOWER address (currency0 = numeraire): give it the lower of the two predicted CREATE addresses
        uint64 n = vm.getNonce(me);
        bool usdFirst = vm.computeCreateAddress(me, n) < vm.computeCreateAddress(me, n + 1);
        if (usdFirst) {
            tUSD = new TestToken(TUSD_NAME, "tUSD", 6, me);
            tWETH = new TestToken(TWETH_NAME, "tWETH", 18, me);
        } else {
            tWETH = new TestToken(TWETH_NAME, "tWETH", 18, me);
            tUSD = new TestToken(TUSD_NAME, "tUSD", 6, me);
        }
        require(address(tUSD) < address(tWETH), "token order");

        gate = new ThrottleGate(PM);
        uint160 flags = uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG);
        bytes memory args = abi.encode(PM, address(gate), me);
        address want;
        (want, salt) = HookMiner.find(CREATE2_DEPLOYER, flags, type(ThrottleHook).creationCode, args);
        hook = new ThrottleHook{salt: salt}(PM, address(gate), me);
        require(address(hook) == want, "hook address");

        // 1 tWETH = 3000 tUSD: raw price token1/token0 = 1e18 / 3000e6
        sqrtP = uint160(Math.sqrt((1e18 * (uint256(1) << 192)) / 3000e6));
        key = PoolKey(Currency.wrap(address(tUSD)), Currency.wrap(address(tWETH)), 3000, 60, IHooks(want));
        PM.initialize(key, sqrtP);

        // team-seeded full-range liquidity: ~2,000,000 tUSD + ~667 tWETH
        liq = uint128(FullMath.mulDiv(2_000_000e6, sqrtP, uint256(1) << 96));
        tUSD.mint(me, 2_100_000e6);
        tWETH.mint(me, 700e18);
        tUSD.approve(address(LIQ), type(uint256).max);
        tWETH.approve(address(LIQ), type(uint256).max);
        LIQ.modifyLiquidity(
            key, ModifyLiquidityParams(TickMath.minUsableTick(60), TickMath.maxUsableTick(60), int256(uint256(liq)), 0), ""
        );

        _fund(vm.envAddress("STEADY_ACCOUNT"), vm.envAddress("ATTACKER_ADDR"));
        vm.stopBroadcast();
        _write();
    }

    function _fund(address steady, address attacker) internal {
        tUSD.mint(steady, 600e6); // AGENT_STEADY: 600 tUSD + 0.1333 tWETH (~400 tUSD) so the 60/40 target is meaningful
        tWETH.mint(steady, 133_333_333_333_333_333);
        tUSD.mint(attacker, 100_000e6); // ATTACKER (team wallet, disclosed): enough for a >1% price push
        tWETH.mint(attacker, 50e18);
    }

    function _write() internal view {
        console2.log("tUSD", address(tUSD));
        console2.log("tWETH", address(tWETH));
        console2.log("gate", address(gate));
        console2.log("hook", address(hook));
        console2.logBytes32(PoolId.unwrap(key.toId()));
    }
}
