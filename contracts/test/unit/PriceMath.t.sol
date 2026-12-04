// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {PriceMath} from "../../src/libraries/PriceMath.sol";

contract PriceMathHarness {
    function impactBps(uint160 a, uint160 b) external pure returns (uint256) {
        return PriceMath.impactBps(a, b);
    }
}

contract PriceMathTest is Test {
    uint160 constant Q96 = 2 ** 96;

    function test_impactZeroWhenUnchanged() public pure {
        assertEq(PriceMath.impactBps(Q96, Q96), 0);
    }

    // sqrtP * 1.1 => price * 1.21 => 2100 bps
    function test_impactKnown() public pure {
        assertApproxEqAbs(PriceMath.impactBps(Q96, uint160(uint256(Q96) * 11 / 10)), 2100, 1); // floors
    }

    function test_impactDownKnown() public pure {
        // sqrtP / 2 => price / 4 => 7500 bps
        assertEq(PriceMath.impactBps(Q96, Q96 / 2), 7500);
    }

    function test_toNumeraire_price1() public pure {
        assertEq(PriceMath.toNumeraire(123e6, Q96), 123e6);
    }

    // raw price token1/token0 with tUSD 6dp (token0) and tWETH 18dp (token1): 1 WETH = 2500 USD
    // => raw token1/token0 = 1e18/2500e6 = 4e8; sqrtP = sqrt(4e8) * 2^96 = 20000 * 2^96
    function test_toNumeraire_2500() public pure {
        uint160 sqrtP = uint160(uint256(20000) * Q96);
        assertEq(PriceMath.toNumeraire(1e18, sqrtP), 2500e6);
        assertEq(PriceMath.toNumeraire(2e17, sqrtP), 500e6);
    }

    function test_impactRoughlySymmetric() public pure {
        uint256 up = PriceMath.impactBps(Q96, uint160(uint256(Q96) * 101 / 100));
        uint256 down = PriceMath.impactBps(uint160(uint256(Q96) * 101 / 100), Q96);
        assertApproxEqAbs(up, 201, 1);
        assertApproxEqAbs(down, up, 5); // different base => slightly smaller
        assertLt(down, up);
    }

    function testFuzz_noRevert(uint160 a, uint160 b, uint128 amt) public pure {
        // sane range: raw price 2^-32 .. 2^32 (covers 6/18-dp pairs); beyond it toNumeraire can overflow by design
        a = uint160(bound(a, 2 ** 80, 2 ** 112));
        b = uint160(bound(b, 2 ** 80, 2 ** 112));
        PriceMath.impactBps(a, b);
        PriceMath.toNumeraire(amt, a);
    }
}
