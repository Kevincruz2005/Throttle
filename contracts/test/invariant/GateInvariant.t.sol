// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {ThrottleGate, Seat, Reason, Fault} from "../../src/ThrottleGate.sol";
import {TestToken} from "../../src/test-tokens/TestToken.sol";
import {GateBase} from "../unit/ThrottleGate.t.sol";

/// @dev Random agent swaps, outside price pushes, time travel and admin actions. Every call is checked against the
/// control-loop rules and any breach is recorded in `violations` (a revert in a handler would be swallowed).
contract GateHandler is Test {
    ThrottleGate public gate;
    TestToken public tUSD;
    TestToken public tWETH;
    PoolSwapTest public router;
    PoolKey public key;
    uint256 public mid;
    address public admin;
    uint128 public floorW;

    address[] public agents;
    mapping(address => bool) public enrolled;
    address[] public enrolledList;

    uint256 public violations;
    string public firstViolation;
    mapping(string => uint256) public count;

    uint128[] internal prevW;
    mapping(address => bool) internal allowedUp;

    constructor(
        ThrottleGate g,
        TestToken usd,
        TestToken weth,
        PoolSwapTest r,
        PoolKey memory k,
        uint256 id,
        address admin_,
        address[] memory agents_
    ) {
        gate = g;
        tUSD = usd;
        tWETH = weth;
        router = r;
        key = k;
        mid = id;
        admin = admin_;
        agents = agents_;
        floorW = g.mandateOf(id).floor;
    }

    function register(address who) external {
        enrolled[who] = true;
        enrolledList.push(who);
    }

    function _bad(string memory why) internal {
        if (violations++ == 0) firstViolation = why;
    }

    modifier track() {
        delete prevW;
        for (uint256 i; i < enrolledList.length; ++i) {
            prevW.push(gate.seatOf(mid, enrolledList[i]).W);
            allowedUp[enrolledList[i]] = false;
        }
        _;
        for (uint256 i; i < prevW.length; ++i) {
            if (gate.seatOf(mid, enrolledList[i]).W > prevW[i] && !allowedUp[enrolledList[i]]) {
                _bad("W increased without credited volume, enroll or reinstate");
            }
        }
    }

    // ------------------------------------------------------------- actions

    function enroll(uint256 a) external track {
        address who = agents[a % agents.length];
        if (enrolled[who] || !gate.consent(mid, who)) return;
        vm.prank(admin);
        try gate.enroll(mid, who) {
            enrolled[who] = true;
            enrolledList.push(who);
        } catch (bytes memory err) {
            if (bytes4(err) != ThrottleGate.FleetFull.selector) _bad("enroll reverted for a reason other than FleetFull");
            else count["enroll FleetFull"]++;
        }
    }

    function pause(uint256 a) external track {
        if (enrolledList.length == 0) return;
        address who = enrolledList[a % enrolledList.length];
        vm.prank(admin);
        gate.pause(mid, who);
        Seat memory s = gate.seatOf(mid, who);
        if (s.W != 0 || !s.suspended) _bad("pause did not zero W and suspend");
        count["pause"]++;
    }

    function reinstate(uint256 a) external track {
        if (enrolledList.length == 0) return;
        address who = enrolledList[a % enrolledList.length];
        if (!gate.seatOf(mid, who).suspended) return;
        vm.prank(admin);
        try gate.reinstate(mid, who) {
            allowedUp[who] = true;
            if (gate.seatOf(mid, who).W != floorW) _bad("reinstate did not restart at F");
            count["reinstate"]++;
        } catch (bytes memory err) {
            if (bytes4(err) != ThrottleGate.FleetFull.selector) _bad("reinstate reverted for a reason other than FleetFull");
        }
    }

    function warp(uint256 dt, uint256 blocks) external track {
        dt = bound(dt, 0, 5000);
        vm.warp(block.timestamp + dt);
        vm.roll(block.number + bound(blocks, 1, 3));
    }

    function push(bool zfo, uint256 size) external track {
        size = bound(size, 1e12, 3e16);
        try router.swap(
            key,
            SwapParams(zfo, -int256(size), zfo ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings(false, false),
            ""
        ) {
            count["push"]++;
        } catch {}
    }

    /// @dev the principal revokes or restores consent; while revoked, trading must revert and change nothing
    function toggleConsent(uint256 a, bool ok) external track {
        if (enrolledList.length == 0) return;
        address who = enrolledList[a % enrolledList.length];
        vm.prank(who);
        gate.setConsent(mid, ok);
        if (ok) return;
        Seat memory p = gate.seatOf(mid, who);
        uint256 u = tUSD.balanceOf(who);
        uint256 w = tWETH.balanceOf(who);
        vm.startPrank(who);
        try gate.swap(mid, true, 1e12, 0, uint64(block.timestamp + 10)) {
            _bad("swap without consent");
        } catch (bytes memory e) {
            if (bytes4(e) != ThrottleGate.NoConsent.selector) _bad("swap without consent: wrong revert");
        }
        try gate.swapEscalated(mid, true, 1e12, 0, uint64(block.timestamp + 10)) {
            _bad("escalation without consent");
        } catch {}
        vm.stopPrank();
        Seat memory n = gate.seatOf(mid, who);
        if (n.W != p.W || n.agentFaults != p.agentFaults || n.fills != p.fills || n.lastBlock != p.lastBlock) {
            _bad("no-consent call changed the seat");
        }
        if (tUSD.balanceOf(who) != u || tWETH.balanceOf(who) != w) _bad("no-consent call moved tokens");
        count["no consent"]++;
    }

    function setCeiling(uint256 c) external track {
        vm.prank(admin);
        gate.setCeiling(mid, uint128(bound(c, floorW, 8e15)));
    }

    /// @dev escalation may exceed the window but must leave W, S, used, credited and strikes alone and leave no dust in the gate
    function escalate(uint256 a, bool zfo, uint256 size) external track {
        if (enrolledList.length == 0) return;
        address who = enrolledList[a % enrolledList.length];
        vm.roll(block.number + 1);
        vm.warp(block.timestamp + 1);
        gate.poke(mid, who);
        Seat memory p = gate.seatOf(mid, who);
        if (!gate.consent(mid, who)) return;
        uint256 bal = zfo ? tUSD.balanceOf(who) : tWETH.balanceOf(who);
        uint256 amt = bound(size, 1, 12e14);
        if (amt > bal) return;
        vm.prank(who);
        try gate.swapEscalated(mid, zfo, uint128(amt), 0, uint64(block.timestamp + 1000)) {
            count["escalated"]++;
            Seat memory n = gate.seatOf(mid, who);
            if (n.W != p.W || n.S != p.S || n.used != p.used || n.credited != p.credited || n.strikes != p.strikes) {
                _bad("escalation changed the window state");
            }
            if (n.qualityAcc != p.qualityAcc || n.minDev != p.minDev || n.agentFaults != p.agentFaults) {
                _bad("escalation changed credit state");
            }
        } catch (bytes memory err) {
            // legitimate: suspended, over ceiling, or a hook/market revert; nothing may have moved
            if (tUSD.balanceOf(address(gate)) != 0 || tWETH.balanceOf(address(gate)) != 0) _bad("gate holds tokens");
            if (bytes4(err) == ThrottleGate.NotPoolManager.selector) _bad("unexpected revert");
        }
    }

    struct Pre {
        Seat s;
        uint256 aUsd;
        uint256 aWeth;
    }

    function swap(uint256 a, bool zfo, uint256 size, uint8 mode) external track {
        if (enrolledList.length == 0) return;
        address who = enrolledList[a % enrolledList.length];
        zfo = zfo && size % 3 == 0; // mostly toward the target (tWETH in), so windows actually grow
        mode = mode % 8; // 0-4 normal, 5 oversize, 6 past deadline, 7 same block
        if (mode != 7) {
            vm.roll(block.number + 1); // mode 7 stays in the block: cooldown if the agent already traded
            vm.warp(block.timestamp + 1);
        }
        if (!gate.consent(mid, who)) return;
        gate.poke(mid, who); // roll the epoch first so "before" already includes decay
        Pre memory p = Pre(gate.seatOf(mid, who), tUSD.balanceOf(who), tWETH.balanceOf(who));
        uint256 bal = zfo ? p.aUsd : p.aWeth;
        if (bal == 0) return;
        uint256 w = p.s.W == 0 ? floorW : p.s.W;
        uint256 amt = mode == 5 ? bound(size, 2 * w, 3 * w) : bound(size, 1, w);
        if (amt > bal) amt = bal;
        uint256 minOut = size % 9 == 0 ? amt * 2 : 0;
        uint64 deadline = uint64(mode == 6 ? block.timestamp - 1 : block.timestamp + 1000);

        vm.recordLogs();
        vm.prank(who);
        try gate.swap(mid, zfo, uint128(amt), uint128(minOut), deadline) returns (bool ok, uint256) {
            _checkSwap(who, p, ok, vm.getRecordedLogs());
        } catch {
            _bad("swap reverted");
        }
    }

    function _checkSwap(address who, Pre memory p, bool ok, Vm.Log[] memory logs) internal {
        Seat memory n = gate.seatOf(mid, who);
        Fault fault;
        Reason reason;
        uint256 credited;
        bool filled;
        uint256 refused;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(gate)) continue;
            if (logs[i].topics[0] == ThrottleGate.Refused.selector) {
                (reason, fault,) = abi.decode(logs[i].data, (Reason, Fault, uint256));
                ++refused;
            } else if (logs[i].topics[0] == ThrottleGate.Filled.selector) {
                (,,, credited) = abi.decode(logs[i].data, (uint256, uint256, uint16, uint256));
                filled = true;
            }
        }
        if (tUSD.balanceOf(address(gate)) != 0 || tWETH.balanceOf(address(gate)) != 0) _bad("gate holds tokens");
        if (ok != filled || (ok ? refused != 0 : refused != 1)) _bad("event/return mismatch");

        if (ok) {
            count["fill"]++;
            if (credited > 0) {
                count["fill credited"]++;
                allowedUp[who] = true;
            }
            if (n.W > p.s.W && credited == 0) _bad("W grew on a fill without credited volume");
            if (n.used < p.s.used || n.fills != p.s.fills + 1) _bad("fill accounting");
            if (n.W < floorW && n.W != 0) _bad("W below F");
        } else if (fault == Fault.AGENT_FAULT) {
            count["agent fault"]++;
            count[_name(reason)]++;
            if (tUSD.balanceOf(who) != p.aUsd || tWETH.balanceOf(who) != p.aWeth) _bad("agent fault moved tokens");
            uint128 cap = p.s.W / 2 > floorW ? p.s.W / 2 : floorW;
            if (p.s.suspended) {
                if (n.W != p.s.W || n.S != p.s.S || n.strikes != p.s.strikes) _bad("fault on a suspended seat changed W, S or strikes");
            } else if (n.W > cap) {
                _bad("agent fault left W above max(F, W/2)");
            }
            if (n.agentFaults != p.s.agentFaults + 1 || n.fills != p.s.fills) _bad("agent fault accounting");
        } else if (fault == Fault.MARKET_FAULT) {
            count["market fault"]++;
            count[_name(reason)]++;
            if (tUSD.balanceOf(who) != p.aUsd || tWETH.balanceOf(who) != p.aWeth) _bad("market fault did not refund");
            if (n.W != p.s.W || n.S != p.s.S || n.used != p.s.used || n.credited != p.s.credited) {
                _bad("market fault changed the window");
            }
            if (n.marketFaults != p.s.marketFaults + 1) _bad("market fault accounting");
        } else {
            _bad("unclassified outcome");
        }
    }

    function _name(Reason r) internal pure returns (string memory) {
        if (r == Reason.OVER_WINDOW) return "OVER_WINDOW";
        if (r == Reason.DEADLINE) return "DEADLINE";
        if (r == Reason.COOLDOWN) return "COOLDOWN";
        if (r == Reason.SUSPENDED) return "SUSPENDED";
        if (r == Reason.SPOT_DEVIATES) return "SPOT_DEVIATES";
        if (r == Reason.IMPACT_EXCEEDED) return "IMPACT_EXCEEDED";
        if (r == Reason.MIN_OUT) return "MIN_OUT";
        return "NONE";
    }
}

/// forge-config: default.invariant.runs = 64
/// forge-config: default.invariant.depth = 50
contract GateInvariantTest is StdInvariant, GateBase {
    GateHandler handler;
    address[] pool;

    function setUp() public {
        _setUpBase();
        // K = 4.5 floors: three agents fit, growth competes for the rest
        mid = gate.createMandate(_cfg(key, 25, 45e14));
        for (uint256 i; i < 5; ++i) {
            address a = makeAddr(string.concat("inv-agent-", vm.toString(i)));
            _fund(a);
            tUSD.mint(a, 5e16);
            tWETH.mint(a, 5e16);
            pool.push(a);
        }
        handler = new GateHandler(gate, tUSD, tWETH, swapRouter, key, mid, address(this), pool);
        for (uint256 i; i < 3; ++i) {
            gate.enroll(mid, pool[i]);
            handler.register(pool[i]);
        }
        tUSD.mint(address(handler), 1e21);
        tWETH.mint(address(handler), 1e21);
        vm.startPrank(address(handler));
        tUSD.approve(address(swapRouter), type(uint256).max);
        tWETH.approve(address(swapRouter), type(uint256).max);
        vm.stopPrank();
        targetContract(address(handler));
        // swaps and time dominate; admin actions are rarer so seats are not always suspended
        bytes4[] memory sels = new bytes4[](17);
        sels[16] = GateHandler.toggleConsent.selector;
        sels[14] = GateHandler.escalate.selector;
        sels[15] = GateHandler.setCeiling.selector;
        for (uint256 i; i < 7; ++i) sels[i] = GateHandler.swap.selector;
        sels[7] = GateHandler.warp.selector;
        sels[8] = GateHandler.warp.selector;
        sels[9] = GateHandler.push.selector;
        sels[10] = GateHandler.enroll.selector;
        sels[11] = GateHandler.pause.selector;
        sels[12] = GateHandler.reinstate.selector;
        sels[13] = GateHandler.reinstate.selector;
        targetSelector(FuzzSelector(address(handler), sels)); // not `register`, which only seeds setUp
    }

    function invariant_fleetBudget() public view {
        uint256 sum;
        uint256 n = pool.length;
        for (uint256 i; i < n; ++i) {
            sum += gate.seatOf(mid, pool[i]).W;
        }
        assertEq(sum, gate.mandateOf(mid).capacityUsed, "sum W == capacityUsed");
        assertLe(sum, gate.capacity(mid), "sum W <= K");
    }

    function invariant_gateHoldsNoTokens() public view {
        assertEq(tUSD.balanceOf(address(gate)), 0);
        assertEq(tWETH.balanceOf(address(gate)), 0);
    }

    function invariant_windowAtLeastFloorUnlessPaused() public view {
        for (uint256 i; i < pool.length; ++i) {
            Seat memory s = gate.seatOf(mid, pool[i]);
            if (!s.active) continue;
            if (s.W == 0) assertTrue(s.suspended, "W == 0 only when paused");
            else assertGe(s.W, handler.floorW(), "W >= F");
            assertGe(s.maxW, s.W);
        }
    }

    function invariant_ghostRulesHold() public view {
        assertEq(handler.violations(), 0, handler.firstViolation());
    }

    function afterInvariant() public {
        emit log_named_uint("fills", handler.count("fill"));
        emit log_named_uint("fills with credit", handler.count("fill credited"));
        emit log_named_uint("agent faults", handler.count("agent fault"));
        emit log_named_uint("market faults", handler.count("market fault"));
        emit log_named_uint("OVER_WINDOW", handler.count("OVER_WINDOW"));
        emit log_named_uint("DEADLINE", handler.count("DEADLINE"));
        emit log_named_uint("COOLDOWN", handler.count("COOLDOWN"));
        emit log_named_uint("SUSPENDED", handler.count("SUSPENDED"));
        emit log_named_uint("SPOT_DEVIATES", handler.count("SPOT_DEVIATES"));
        emit log_named_uint("IMPACT_EXCEEDED", handler.count("IMPACT_EXCEEDED"));
        emit log_named_uint("MIN_OUT", handler.count("MIN_OUT"));
        emit log_named_uint("escalated", handler.count("escalated"));
        emit log_named_uint("no consent", handler.count("no consent"));
        emit log_named_uint("pause", handler.count("pause"));
        emit log_named_uint("reinstate", handler.count("reinstate"));
        emit log_named_uint("enroll FleetFull", handler.count("enroll FleetFull"));
    }
}
