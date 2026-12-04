// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {CustomRevert} from "@uniswap/v4-core/src/libraries/CustomRevert.sol";
import {WindowMath} from "./libraries/WindowMath.sol";
import {PriceMath} from "./libraries/PriceMath.sol";

interface IThrottleHook {
    function twapTick(PoolId id) external view returns (int24 tick, bool ok);
    function gate() external view returns (address);
}

enum Fault {
    NONE,
    AGENT_FAULT,
    MARKET_FAULT
}

enum Reason {
    NONE,
    OVER_WINDOW,
    POOL_NOT_ALLOWED,
    DEADLINE,
    COOLDOWN,
    SUSPENDED,
    SPOT_DEVIATES,
    IMPACT_EXCEEDED,
    MIN_OUT
}

struct Mandate {
    address admin;
    PoolKey pool; // currency0 = the 6-dp numeraire (tUSD)
    uint16 targetBps0;
    uint128 budget; // B
    uint16 maxImpactBps;
    uint16 devBps;
    uint128 floor;
    uint128 ceiling;
    uint128 step;
    uint32 epoch;
    uint16 decayBps;
    uint8 strikesMax;
    uint128 capacityUsed; // sum of W
}

struct Seat {
    bool active;
    bool suspended;
    uint128 W;
    uint128 S;
    uint128 used;
    uint64 epochStart;
    uint128 credited;
    uint32 qualityAcc;
    uint16 qualityN;
    uint8 strikes;
    uint64 lastBlock;
    uint128 maxW;
    uint32 fills;
    uint32 agentFaults;
    uint32 marketFaults;
    uint128 minDev; // best (smallest) distance to target this epoch; NO_MIN = unset
}

contract ThrottleGate is IUnlockCallback {
    using SafeERC20 for IERC20;
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    uint8 internal constant MAX_ROUNDS = 8;

    IPoolManager public immutable poolManager;
    uint256 public mandateCount;
    mapping(uint256 => Mandate) internal _mandates;
    mapping(uint256 => mapping(address => Seat)) internal _seats;
    /// @notice The account (its Owner role on Bloxchain, never the agent key) must consent to a mandate before it can be
    /// enrolled in it or trade under it; anyone can create a mandate, so without this a rogue one could be aimed at a victim.
    mapping(uint256 => mapping(address => bool)) public consent;
    mapping(uint256 => mapping(uint256 => bool)) public acceptFrom;
    mapping(uint256 => uint256[]) internal _issuers; // bounded; removal clears the flag, the id stays listed
    uint256 internal constant MAX_ISSUERS = 8;

    error NotAdmin();
    error NotEnrolled();
    error NotPoolManager();
    error MinOutNotMet(uint256 out, uint256 minOut);
    error BadConfig();
    error FleetFull();
    error AlreadyEnrolled();
    error NotSuspended();
    error ZeroAmount();
    error NoConsent();
    error SuspendedSeat();
    error Expired();
    error OverCeiling();
    error TooManyIssuers();

    event MandateCreated(uint256 indexed mandateId, address indexed admin);
    event Filled(
        uint256 indexed mandateId,
        address indexed account,
        uint256 amountIn,
        uint256 amountOut,
        uint16 impactBps,
        uint256 credited
    );
    event Refused(
        uint256 indexed mandateId, address indexed account, Reason reason, Fault fault, uint256 amountIn
    );
    event WindowChanged(
        uint256 indexed mandateId, address indexed account, uint128 oldW, uint128 newW, uint128 S, string why
    );
    event Suspended(uint256 indexed mandateId, address indexed account);
    event ConsentSet(uint256 indexed mandateId, address indexed account, bool ok);
    event CeilingSet(uint256 indexed mandateId, uint128 oldCeiling, uint128 newCeiling);
    event AcceptFromSet(uint256 indexed mandateId, uint256 indexed issuer, bool ok);
    event Escalated(uint256 indexed mandateId, address indexed account, uint256 amountIn, uint256 amountOut);
    event UnknownRevert(uint256 indexed mandateId, address indexed account, bytes4 selector);

    struct Ctx {
        uint256 id;
        address account;
        bool zeroForOne;
        uint128 amountIn;
        uint160 sqrtP; // valuation price (TWAP, else spot), fixed for the whole call
        uint256 preDev;
    }

    constructor(IPoolManager pm) {
        poolManager = pm;
    }

    modifier onlyAdmin(uint256 id) {
        if (msg.sender != _mandates[id].admin) revert NotAdmin();
        _;
    }

    // ---------------------------------------------------------------- views

    function mandateOf(uint256 id) external view returns (Mandate memory) {
        return _mandates[id];
    }

    function seatOf(uint256 id, address account) external view returns (Seat memory) {
        return _seats[id][account];
    }

    /// @notice K, the fleet capacity.
    function capacity(uint256 id) public view returns (uint256) {
        Mandate storage m = _mandates[id];
        return (uint256(m.budget) * 10_000) / m.maxImpactBps;
    }

    function worstCaseLoss(uint256 id, address account) external view returns (uint256) {
        return (uint256(_seats[id][account].W) * _mandates[id].maxImpactBps) / 10_000;
    }

    // ---------------------------------------------------------------- admin

    function createMandate(Mandate calldata m) external returns (uint256 id) {
        if (
            m.maxImpactBps == 0 || m.maxImpactBps > 10_000 || m.budget == 0 || m.floor == 0 || m.floor > m.ceiling
                || m.epoch == 0 || m.strikesMax == 0 || m.targetBps0 > 10_000 || m.decayBps > 10_000
                || address(m.pool.hooks) == address(0)
        ) revert BadConfig();
        if ((uint256(m.budget) * 10_000) / m.maxImpactBps < m.floor) revert BadConfig();
        if (IERC20Metadata(Currency.unwrap(m.pool.currency0)).decimals() != 6) revert BadConfig();
        if (IThrottleHook(address(m.pool.hooks)).gate() != address(this)) revert BadConfig();
        id = ++mandateCount;
        _mandates[id] = m;
        _mandates[id].admin = msg.sender;
        _mandates[id].capacityUsed = 0;
        emit MandateCreated(id, msg.sender);
    }

    function setConsent(uint256 id, bool ok) external {
        consent[id][msg.sender] = ok;
        emit ConsentSet(id, msg.sender, ok);
    }

    function enroll(uint256 id, address account) external onlyAdmin(id) {
        if (!consent[id][account]) revert NoConsent();
        Mandate storage m = _mandates[id];
        Seat storage s = _seats[id][account];
        if (s.active) revert AlreadyEnrolled();
        uint128 F = m.floor;
        if (uint256(m.capacityUsed) + F > capacity(id)) revert FleetFull();
        m.capacityUsed += F;
        _seats[id][account] = Seat({
            active: true,
            suspended: false,
            W: F,
            S: _earnedS(id, m, account),
            used: 0,
            epochStart: uint64(block.timestamp),
            credited: 0,
            qualityAcc: 0,
            qualityN: 0,
            strikes: 0,
            lastBlock: 0,
            maxW: F,
            fills: 0,
            agentFaults: 0,
            marketFaults: 0,
            minDev: WindowMath.NO_MIN
        });
        emit WindowChanged(id, account, 0, F, _seats[id][account].S, "enroll");
    }

    /// @dev The 24 h delay is enforced by the admin's Bloxchain time-lock path, not here.
    function setCeiling(uint256 id, uint128 c) external onlyAdmin(id) {
        Mandate storage m = _mandates[id];
        if (c < m.floor) revert BadConfig();
        emit CeilingSet(id, m.ceiling, c);
        m.ceiling = c; // a W above a lowered ceiling stays; growth just stops
    }

    function setAcceptFrom(uint256 id, uint256 issuer, bool ok) external onlyAdmin(id) {
        if (ok && !acceptFrom[id][issuer]) {
            uint256[] storage l = _issuers[id];
            bool listed;
            for (uint256 i; i < l.length; ++i) {
                if (l[i] == issuer) listed = true;
            }
            if (!listed) {
                if (l.length >= MAX_ISSUERS) revert TooManyIssuers();
                l.push(issuer);
            }
        }
        acceptFrom[id][issuer] = ok;
        emit AcceptFromSet(id, issuer, ok);
    }

    /// @dev Portability: S = max(F, min(C, half the best maxW the account earned on an accepted mandate)).
    function _earnedS(uint256 id, Mandate storage m, address account) internal view returns (uint128) {
        uint256[] storage l = _issuers[id];
        uint256 best;
        for (uint256 i; i < l.length; ++i) {
            uint256 is_ = l[i];
            if (!acceptFrom[id][is_] || is_ == id || is_ > mandateCount) continue;
            uint256 w = _seats[is_][account].maxW;
            if (w > best) best = w;
        }
        uint256 h = best / 2;
        if (h > m.ceiling) h = m.ceiling;
        return h > m.floor ? uint128(h) : m.floor;
    }

    function pause(uint256 id, address account) external onlyAdmin(id) {
        Mandate storage m = _mandates[id];
        Seat storage s = _seats[id][account];
        if (!s.active) revert NotEnrolled();
        _roll(id, m, s, account);
        uint128 W = s.W;
        if (W > 0) {
            s.S = W;
            m.capacityUsed -= W;
            s.W = 0;
        }
        s.suspended = true;
        emit WindowChanged(id, account, W, 0, s.S, "pause");
    }

    function reinstate(uint256 id, address account) external onlyAdmin(id) {
        Mandate storage m = _mandates[id];
        Seat storage s = _seats[id][account];
        if (!s.active) revert NotEnrolled();
        if (!s.suspended) revert NotSuspended();
        uint128 W = s.W;
        uint128 F = m.floor;
        if (uint256(m.capacityUsed) - W + F > capacity(id)) revert FleetFull();
        if (W > 0) s.S = W; // a paused seat keeps the S saved at pause
        m.capacityUsed = m.capacityUsed - W + F;
        s.W = F;
        s.suspended = false;
        s.strikes = 0;
        if (F > s.maxW) s.maxW = F;
        emit WindowChanged(id, account, W, F, s.S, "reinstate");
    }

    /// @notice Roll the epoch for a seat without trading (decay shows up in views and the resolver).
    function poke(uint256 id, address account) external {
        Seat storage s = _seats[id][account];
        if (!s.active) revert NotEnrolled();
        _roll(id, _mandates[id], s, account);
    }

    // ---------------------------------------------------------------- swap

    function swap(uint256 id, bool zeroForOne, uint128 amountIn, uint128 minOut, uint64 deadline)
        external
        returns (bool executed, uint256 amountOut)
    {
        Mandate storage m = _mandates[id];
        Seat storage s = _seats[id][msg.sender];
        if (!s.active) revert NotEnrolled();
        if (!consent[id][msg.sender]) revert NoConsent();
        if (amountIn == 0) revert ZeroAmount();
        _roll(id, m, s, msg.sender);

        Ctx memory c = Ctx(id, msg.sender, zeroForOne, amountIn, _valuationPrice(m.pool), 0);
        Reason r = _agentCheck(s, _value(c, amountIn), deadline);
        if (r != Reason.NONE) {
            _agentFault(c, m, s, r);
            return (false, 0);
        }

        c.preDev = _dev(m, msg.sender, c.sqrtP);
        IERC20(_token(m, zeroForOne)).safeTransferFrom(msg.sender, address(this), amountIn);
        s.lastBlock = uint64(block.number);

        try poolManager.unlock(abi.encode(id, msg.sender, zeroForOne, amountIn, minOut)) returns (bytes memory res) {
            (uint256 used, uint256 out, uint256 impact) = abi.decode(res, (uint256, uint256, uint256));
            _fill(c, m, s, used, out, impact);
            return (true, out);
        } catch (bytes memory err) {
            _marketFault(c, m, s, err);
            return (false, 0);
        }
    }

    /// @notice Escalated swap: no window, cooldown, credit or penalty; bounded by the ceiling. Only reachable through the
    /// owner-approved path because the account's Bloxchain permissions gate this selector, not the gate.
    function swapEscalated(uint256 id, bool zeroForOne, uint128 amountIn, uint128 minOut, uint64 deadline)
        external
        returns (uint256 amountOut)
    {
        Mandate storage m = _mandates[id];
        Seat storage s = _seats[id][msg.sender];
        if (!s.active) revert NotEnrolled();
        if (!consent[id][msg.sender]) revert NoConsent();
        if (s.suspended) revert SuspendedSeat();
        if (amountIn == 0) revert ZeroAmount();
        if (block.timestamp > deadline) revert Expired();
        Ctx memory c = Ctx(id, msg.sender, zeroForOne, amountIn, _valuationPrice(m.pool), 0);
        if (_value(c, amountIn) > m.ceiling) revert OverCeiling();

        IERC20(_token(m, zeroForOne)).safeTransferFrom(msg.sender, address(this), amountIn);
        s.lastBlock = uint64(block.number);
        // no try: a hook or market revert reverts everything, including the transfer
        bytes memory res = poolManager.unlock(abi.encode(id, msg.sender, zeroForOne, amountIn, minOut));
        uint256 used;
        uint256 impact;
        (used, amountOut, impact) = abi.decode(res, (uint256, uint256, uint256));
        if (used < amountIn) IERC20(_token(m, zeroForOne)).safeTransfer(msg.sender, amountIn - used);
        s.fills++;
        emit Filled(id, msg.sender, used, amountOut, uint16(impact > m.maxImpactBps ? m.maxImpactBps : impact), 0);
        emit Escalated(id, msg.sender, used, amountOut);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        (uint256 id, address account, bool zeroForOne, uint128 amountIn, uint128 minOut) =
            abi.decode(data, (uint256, address, bool, uint128, uint128));
        Mandate storage m = _mandates[id];
        PoolKey memory key = m.pool;

        (uint160 pre,,,) = poolManager.getSlot0(key.toId());
        BalanceDelta d = poolManager.swap(
            key,
            SwapParams(zeroForOne, -int256(uint256(amountIn)), zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            abi.encode(id, account, m.maxImpactBps, m.devBps)
        );
        (uint160 post,,,) = poolManager.getSlot0(key.toId());

        uint256 used = uint256(uint128(-(zeroForOne ? d.amount0() : d.amount1())));
        uint256 out = uint256(uint128(zeroForOne ? d.amount1() : d.amount0()));
        if (out < minOut) revert MinOutNotMet(out, minOut);

        (Currency cIn, Currency cOut) = zeroForOne ? (key.currency0, key.currency1) : (key.currency1, key.currency0);
        poolManager.sync(cIn);
        IERC20(Currency.unwrap(cIn)).safeTransfer(address(poolManager), used);
        poolManager.settle();
        poolManager.take(cOut, account, out); // output goes to the account only
        return abi.encode(used, out, PriceMath.impactBps(pre, post));
    }

    // ---------------------------------------------------------------- internals

    function _agentCheck(Seat storage s, uint256 v, uint64 deadline) internal view returns (Reason) {
        if (s.suspended) return Reason.SUSPENDED;
        if (s.lastBlock == block.number) return Reason.COOLDOWN;
        if (block.timestamp > deadline) return Reason.DEADLINE;
        if (uint256(s.used) + v > s.W) return Reason.OVER_WINDOW;
        return Reason.NONE;
    }

    function _agentFault(Ctx memory c, Mandate storage m, Seat storage s, Reason r) internal {
        s.agentFaults++;
        emit Refused(c.id, c.account, r, Fault.AGENT_FAULT, c.amountIn);
        // an already suspended seat keeps its W, S and strikes: spamming must not erase the recovery memory
        if (s.suspended) return;
        uint128 W = s.W;
        (uint128 newW, uint128 newS) = WindowMath.halve(W, m.floor);
        if (W > 0) s.S = newS;
        if (newW < W) {
            m.capacityUsed -= W - newW;
            s.W = newW;
        }
        if (s.strikes < type(uint8).max) s.strikes++;
        emit WindowChanged(c.id, c.account, W, s.W, s.S, "halve");
        if (s.strikes >= m.strikesMax) {
            s.suspended = true;
            emit Suspended(c.id, c.account);
        }
    }

    function _marketFault(Ctx memory c, Mandate storage m, Seat storage s, bytes memory err) internal {
        IERC20(_token(m, c.zeroForOne)).safeTransfer(c.account, c.amountIn);
        (Reason r, bytes4 sel) = _classify(err);
        s.marketFaults++;
        if (r == Reason.NONE) emit UnknownRevert(c.id, c.account, sel);
        emit Refused(c.id, c.account, r, Fault.MARKET_FAULT, c.amountIn);
    }

    /// v4 wraps hook reverts as WrappedError(hook, hookSelector, reason, details); a revert from our own callback bubbles raw.
    function _classify(bytes memory err) internal pure returns (Reason, bytes4 sel) {
        if (err.length < 4) return (Reason.NONE, bytes4(0));
        sel = bytes4(err);
        if (sel == CustomRevert.WrappedError.selector) {
            bytes memory body;
            assembly ("memory-safe") {
                body := add(err, 4) // reuse err's memory as the ABI body; err is not read again
                mstore(body, sub(mload(err), 4))
            }
            (,, bytes memory reason,) = abi.decode(body, (address, bytes4, bytes, bytes));
            sel = bytes4(reason);
        }
        if (sel == IThrottleHookErrors.SpotDeviatesFromTwap.selector) return (Reason.SPOT_DEVIATES, sel);
        if (sel == IThrottleHookErrors.ImpactExceeded.selector) return (Reason.IMPACT_EXCEEDED, sel);
        if (sel == MinOutNotMet.selector) return (Reason.MIN_OUT, sel);
        return (Reason.NONE, sel);
    }

    function _fill(Ctx memory c, Mandate storage m, Seat storage s, uint256 used, uint256 out, uint256 impact) internal {
        if (used < c.amountIn) IERC20(_token(m, c.zeroForOne)).safeTransfer(c.account, c.amountIn - used);
        uint256 v = _value(c, used);
        s.used += uint128(v); // v <= the value checked against W
        s.fills++;

        (uint256 cr, uint128 minDev) =
            WindowMath.credit(s.minDev, c.preDev, _dev(m, c.account, c.sqrtP), v);
        s.minDev = minDev;
        if (cr > 0) {
            s.credited += uint128(cr);
            if (s.qualityN < type(uint16).max) {
                s.qualityAcc += uint32(WindowMath.quality(impact, m.maxImpactBps));
                s.qualityN++;
            }
            _grow(c, m, s);
        }
        emit Filled(c.id, c.account, used, out, uint16(impact > m.maxImpactBps ? m.maxImpactBps : impact), cr);
    }

    function _grow(Ctx memory c, Mandate storage m, Seat storage s) internal {
        uint256 K = capacity(c.id);
        for (uint256 i; i < MAX_ROUNDS && s.W > 0 && s.credited >= s.W; ++i) {
            uint128 W = s.W;
            s.credited -= W;
            uint256 qAvg = s.qualityN == 0 ? 10_000 : s.qualityAcc / s.qualityN;
            uint128 nw = WindowMath.grow(W, s.S, m.ceiling, m.step, K - m.capacityUsed, qAvg);
            s.qualityAcc = 0;
            s.qualityN = 0;
            if (nw == W) continue;
            m.capacityUsed += nw - W;
            s.W = nw;
            if (nw > s.maxW) s.maxW = nw;
            emit WindowChanged(c.id, c.account, W, nw, s.S, "grow");
        }
    }

    function _roll(uint256 id, Mandate storage m, Seat storage s, address account) internal {
        uint256 n = (block.timestamp - s.epochStart) / m.epoch;
        if (n == 0) return;
        uint128 W = s.W;
        uint128 nw = WindowMath.decay(W, m.floor, m.decayBps, s.used == 0 ? n : n - 1);
        if (nw != W) {
            m.capacityUsed -= W - nw;
            s.W = nw;
            emit WindowChanged(id, account, W, nw, s.S, "decay");
        }
        s.used = 0;
        s.strikes = 0;
        s.minDev = WindowMath.NO_MIN;
        s.epochStart += uint64(n * m.epoch);
    }

    function _valuationPrice(PoolKey storage key) internal view returns (uint160 sqrtP) {
        PoolId pid = key.toId();
        (int24 tick, bool ok) = IThrottleHook(address(key.hooks)).twapTick(pid);
        if (ok) return TickMath.getSqrtPriceAtTick(tick);
        (sqrtP,,,) = poolManager.getSlot0(pid);
    }

    function _value(Ctx memory c, uint256 amountIn) internal pure returns (uint256) {
        return c.zeroForOne ? amountIn : PriceMath.toNumeraire(amountIn, c.sqrtP);
    }

    function _dev(Mandate storage m, address account, uint160 sqrtP) internal view returns (uint256) {
        uint256 b0 = IERC20(Currency.unwrap(m.pool.currency0)).balanceOf(account);
        uint256 b1 = IERC20(Currency.unwrap(m.pool.currency1)).balanceOf(account);
        return WindowMath.deviation(b0, PriceMath.toNumeraire(b1, sqrtP), m.targetBps0);
    }

    function _token(Mandate storage m, bool zeroForOne) internal view returns (address) {
        return Currency.unwrap(zeroForOne ? m.pool.currency0 : m.pool.currency1);
    }
}

/// @dev Selectors of the hook's custom errors, kept here so the gate does not import the hook.
interface IThrottleHookErrors {
    error SpotDeviatesFromTwap(int24 spot, int24 twap);
    error ImpactExceeded(uint256 bps, uint256 cap);
}
