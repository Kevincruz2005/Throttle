// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @notice Pure window/credit math for ThrottleGate (BUILD.md §2.1).
library WindowMath {
    uint128 internal constant NO_MIN = type(uint128).max;
    uint256 internal constant MAX_DECAY_EPOCHS = 64;

    /// Apply `epochs` idle epochs of decay toward F (cap 64). W==0 (paused) stays 0. W<=F stays W.
    function decay(uint128 W, uint128 F, uint16 decayBps, uint256 epochs) internal pure returns (uint128) {
        if (W == 0 || W <= F) return W;
        uint256 n = epochs > MAX_DECAY_EPOCHS ? MAX_DECAY_EPOCHS : epochs;
        uint256 w = W;
        for (uint256 i; i < n; ++i) {
            uint256 next = w - ((w - F) * decayBps) / 10_000;
            if (next == w) break; // fixed point (rounding), nothing more to decay
            w = next;
        }
        return uint128(w);
    }

    /// Agent-fault halving: newS = W/2; newW = W==0 ? 0 : max(F, W/2).
    function halve(uint128 W, uint128 F) internal pure returns (uint128 newW, uint128 newS) {
        newS = W / 2;
        newW = W == 0 ? 0 : (newS > F ? newS : F);
    }

    /// One growth round; never returns less than W.
    function grow(uint128 W, uint128 S, uint128 C, uint128 step, uint256 free, uint256 qBps)
        internal
        pure
        returns (uint128)
    {
        uint256 w = W;
        uint256 n;
        if (W < S) {
            n = 2 * w;
            if (S < n) n = S;
        } else {
            n = w + (uint256(step) * qBps) / 10_000;
        }
        if (C < n) n = C;
        if (w + free < n) n = w + free;
        return n < w ? W : uint128(n);
    }

    /// Quality in bps, [5_000, 10_000]; impact >= cap -> 5_000.
    function quality(uint256 impactBps, uint16 maxImpactBps) internal pure returns (uint256) {
        if (impactBps >= maxImpactBps) return 5_000;
        return 5_000 + (5_000 * (maxImpactBps - impactBps)) / maxImpactBps;
    }

    /// |b0 - targetBps0 * (b0 + value1) / 10_000| in numeraire units.
    function deviation(uint256 b0, uint256 value1, uint16 targetBps0) internal pure returns (uint256) {
        uint256 t = (uint256(targetBps0) * (b0 + value1)) / 10_000;
        return b0 > t ? b0 - t : t - b0;
    }

    /// Credit vs the epoch's best distance; minDev == NO_MIN starts at preDev.
    function credit(uint128 minDev, uint256 preDev, uint256 postDev, uint256 v)
        internal
        pure
        returns (uint256 c, uint128 newMinDev)
    {
        uint256 best = minDev == NO_MIN ? preDev : minDev;
        c = best > postDev ? best - postDev : 0;
        if (v < c) c = v;
        uint256 m = best < postDev ? best : postDev;
        newMinDev = m > type(uint128).max ? type(uint128).max : uint128(m);
    }
}
