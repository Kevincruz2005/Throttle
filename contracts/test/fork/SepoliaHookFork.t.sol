// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {HookMiner} from "@uniswap/v4-periphery/src/utils/HookMiner.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {ThrottleHook} from "../../src/ThrottleHook.sol";
import {ThrottleGate, Mandate, Seat} from "../../src/ThrottleGate.sol";
import {TestToken} from "../../src/test-tokens/TestToken.sol";

/// @notice Gate + hook against the real Sepolia PoolManager and the real v4 test routers. Local fork, read-only RPC.
contract SepoliaHookForkTest is Test {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    address constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    uint128 constant F = 1e15;

    IPoolManager pm;
    PoolSwapTest swapTest;
    PoolModifyLiquidityTest liqTest;
    TestToken tUSD;
    TestToken tWETH;
    ThrottleGate gate;
    ThrottleHook hook;
    PoolKey key;
    PoolId pid;
    uint256 mid;
    address agent = makeAddr("agent");
    bool forked;

    function setUp() public {
        string memory url = vm.envOr("SEPOLIA_RPC_URL", string(""));
        if (bytes(url).length == 0) return; // no RPC configured: every test skips
        vm.createSelectFork(url);
        forked = true;
        pm = IPoolManager(vm.parseAddress("0xE03A1074c86CFeDd5C142C4F04F1a1536e203543"));
        swapTest = PoolSwapTest(vm.parseAddress("0x9b6b46e2c869aa39918db7f52f5557fe577b6eee"));
        liqTest = PoolModifyLiquidityTest(vm.parseAddress("0x0c478023803a644c94c4ce1c1e7b9a087e411b0a"));
        assertGt(address(pm).code.length, 0, "PoolManager on fork");
        assertGt(CREATE2_DEPLOYER.code.length, 0, "CREATE2 deployer on fork");

        tWETH = new TestToken("Test WETH", "tWETH", 18, address(this));
        tUSD = new TestToken("Test USD", "tUSD", 6, address(this));
        while (address(tUSD) > address(tWETH)) tUSD = new TestToken("Test USD", "tUSD", 6, address(this));
        gate = new ThrottleGate(pm);

        // mine a flag-correct salt and deploy through the standard CREATE2 deployer, as the deploy script will
        uint160 flags = uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG);
        bytes memory args = abi.encode(pm, address(gate), address(this));
        (address want, bytes32 salt) = HookMiner.find(CREATE2_DEPLOYER, flags, type(ThrottleHook).creationCode, args);
        (bool ok,) = CREATE2_DEPLOYER.call(abi.encodePacked(salt, type(ThrottleHook).creationCode, args));
        assertTrue(ok);
        assertEq(uint160(want) & Hooks.ALL_HOOK_MASK, flags);
        assertGt(want.code.length, 0, "hook deployed at the mined address");
        hook = ThrottleHook(want);

        tUSD.mint(address(this), 1e21);
        tWETH.mint(address(this), 1e21);
        tUSD.approve(address(liqTest), type(uint256).max);
        tWETH.approve(address(liqTest), type(uint256).max);
        tUSD.approve(address(swapTest), type(uint256).max);
        tWETH.approve(address(swapTest), type(uint256).max);

        key = PoolKey(Currency.wrap(address(tUSD)), Currency.wrap(address(tWETH)), 0, 60, IHooks(want));
        pid = key.toId();
        pm.initialize(key, 79228162514264337593543950336);
        liqTest.modifyLiquidity(
            key, ModifyLiquidityParams(TickMath.minUsableTick(60), TickMath.maxUsableTick(60), 1e18, 0), ""
        );

        Mandate memory m;
        m.pool = key;
        m.targetBps0 = 8000;
        m.budget = 25e12; // K = 5e15 at 50 bps
        m.maxImpactBps = 50;
        m.devBps = 100;
        m.floor = F;
        m.ceiling = 8e15;
        m.step = 1e15;
        m.epoch = 600;
        m.decayBps = 500;
        m.strikesMax = 3;
        mid = gate.createMandate(m);
        vm.prank(agent);
        gate.setConsent(mid, true);
        gate.enroll(mid, agent);
        tUSD.mint(agent, 1e16);
        tWETH.mint(agent, 1e16);
        vm.startPrank(agent);
        tUSD.approve(address(gate), type(uint256).max);
        tWETH.approve(address(gate), type(uint256).max);
        vm.stopPrank();
    }

    modifier onlyFork() {
        if (!forked) {
            vm.skip(true);
        }
        _;
    }

    function _outside(bool zfo, int256 amt) internal {
        swapTest.swap(
            key,
            SwapParams(zfo, amt, zfo ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
    }

    function test_gateSwapFillsThroughRealPoolManager() public onlyFork {
        uint256 usd0 = tUSD.balanceOf(agent);
        uint256 weth0 = tWETH.balanceOf(agent);
        uint256 pmUsd0 = tUSD.balanceOf(address(pm));
        vm.prank(agent);
        (bool ok, uint256 out) = gate.swap(mid, true, 1e14, 1, uint64(block.timestamp + 100));
        assertTrue(ok);
        assertGt(out, 0);
        assertEq(usd0 - tUSD.balanceOf(agent), 1e14, "account paid");
        assertEq(tWETH.balanceOf(agent) - weth0, out, "account received");
        assertEq(tUSD.balanceOf(address(pm)) - pmUsd0, 1e14, "real PoolManager received the input");
        assertEq(tUSD.balanceOf(address(gate)), 0);
        assertEq(tWETH.balanceOf(address(gate)), 0);
        Seat memory s = gate.seatOf(mid, agent);
        assertEq(s.fills, 1);
        assertEq(s.used, 1e14);
        (, uint8 count,) = hook.meta(pid);
        assertEq(count, 1, "gate swaps feed the TWAP too");
    }

    function test_outsideSwapNotBlockedAndFeedsTwap() public onlyFork {
        (, uint8 c0,) = hook.meta(pid);
        _outside(true, -1e15); // real PoolSwapTest: sender is not the gate, so no checks
        (, uint8 c1, uint64 last) = hook.meta(pid);
        assertEq(c1, c0 + 1);
        assertEq(last, block.number);
        (, bool ok) = hook.twapTick(pid);
        assertFalse(ok, "one observation is not a TWAP yet");

        vm.roll(block.number + 1);
        vm.warp(block.timestamp + 120);
        _outside(false, -4e16); // a big push, still not blocked
        (, int24 spot,,) = pm.getSlot0(pid);
        vm.roll(block.number + 1);
        vm.warp(block.timestamp + 60);
        (int24 twap, bool live) = hook.twapTick(pid);
        assertTrue(live);
        (, uint8 c2,) = hook.meta(pid);
        assertEq(c2, c1 + 1);
        assertTrue(twap != 0, "TWAP moved with the outside swaps");
        assertTrue(spot > 100);

        // the gate sees the deviation the outside swap created and refuses as a market fault, refunding
        uint256 usd0 = tUSD.balanceOf(agent);
        vm.prank(agent);
        (bool filled,) = gate.swap(mid, true, 1e14, 0, uint64(block.timestamp + 100));
        assertFalse(filled);
        assertEq(tUSD.balanceOf(agent), usd0);
        assertEq(gate.seatOf(mid, agent).marketFaults, 1);
        assertEq(tUSD.balanceOf(address(gate)), 0);
    }
}
