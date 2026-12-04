// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {FixedPoint96} from "@uniswap/v4-core/src/libraries/FixedPoint96.sol";

library PriceMath {
    /// @notice |post^2/pre^2 - 1| in bps. Two Q96 steps keep every product inside 256 bits.
    function impactBps(uint160 preSqrtP, uint160 postSqrtP) internal pure returns (uint256) {
        uint256 r = FullMath.mulDiv(postSqrtP, FixedPoint96.Q96, preSqrtP);
        uint256 p = FullMath.mulDiv(r, r, FixedPoint96.Q96);
        uint256 q = FixedPoint96.Q96;
        uint256 diff = p > q ? p - q : q - p;
        return FullMath.mulDiv(diff, 10_000, q);
    }

    /// @notice currency1 amount valued in currency0: amount1 * 2^192 / sqrtP^2, as two mulDiv steps.
    function toNumeraire(uint256 amount1, uint160 sqrtP) internal pure returns (uint256) {
        return FullMath.mulDiv(FullMath.mulDiv(amount1, FixedPoint96.Q96, sqrtP), FixedPoint96.Q96, sqrtP);
    }
}
