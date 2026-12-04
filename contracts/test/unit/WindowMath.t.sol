// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {WindowMath as W_} from "../../src/libraries/WindowMath.sol";

contract WindowMathHarness {
    function decay(uint128 W, uint128 F, uint16 b, uint256 e) external pure returns (uint128) {
        return W_.decay(W, F, b, e);
    }
}

contract WindowMathTest is Test {
    uint128 constant F = 50e6;
    uint128 constant C = 1000e6;
    uint128 constant STEP = 25e6;
    uint128 constant K = 4000e6; // 20e6 * 10_000 / 50

    // ---- demo examples
    function test_demoDecay() public pure {
        assertEq(W_.decay(250e6, F, 500, 1), 240e6); // 250 - 200*5%
        assertEq(W_.decay(250e6, F, 500, 0), 250e6);
        assertEq(W_.decay(F, F, 500, 10), F);
        assertEq(W_.decay(0, F, 500, 10), 0);
    }

    function test_demoHalve() public pure {
        (uint128 w, uint128 s) = W_.halve(200e6, F);
        assertEq(w, 100e6);
        assertEq(s, 100e6);
        (w, s) = W_.halve(60e6, F);
        assertEq(w, F);
        assertEq(s, 30e6);
        (w, s) = W_.halve(0, F);
        assertEq(w, 0);
        assertEq(s, 0);
    }

    function test_demoGrow() public pure {
        // slow start: W < S doubles up to S
        assertEq(W_.grow(50e6, 200e6, C, STEP, K, 10_000), 100e6);
        assertEq(W_.grow(150e6, 200e6, C, STEP, K, 10_000), 200e6);
        // additive: full quality adds step, worst quality adds step/2
        assertEq(W_.grow(100e6, 50e6, C, STEP, K, 10_000), 125e6);
        assertEq(W_.grow(100e6, 50e6, C, STEP, K, 5_000), 112_500_000);
        // ceiling and free capacity bind
        assertEq(W_.grow(990e6, 0, C, STEP, K, 10_000), C);
        assertEq(W_.grow(100e6, 0, C, STEP, 10e6, 10_000), 110e6);
        // C below W never shrinks
        assertEq(W_.grow(100e6, 0, 80e6, STEP, K, 10_000), 100e6);
    }

    function test_demoQuality() public pure {
        assertEq(W_.quality(0, 50), 10_000);
        assertEq(W_.quality(25, 50), 7_500);
        assertEq(W_.quality(50, 50), 5_000);
        assertEq(W_.quality(500, 50), 5_000);
    }

    function test_demoDeviation() public pure {
        assertEq(W_.deviation(60e6, 40e6, 6_000), 0);
        assertEq(W_.deviation(70e6, 30e6, 6_000), 10e6);
        assertEq(W_.deviation(50e6, 50e6, 6_000), 10e6);
    }

    function test_demoCredit() public pure {
        // starts at preDev; move 10 -> 4 earns 6, capped by v
        (uint256 c, uint128 m) = W_.credit(W_.NO_MIN, 10e6, 4e6, 100e6);
        assertEq(c, 6e6);
        assertEq(m, 4e6);
        (c, m) = W_.credit(W_.NO_MIN, 10e6, 4e6, 5e6);
        assertEq(c, 5e6);
        // moving away earns 0 and keeps best
        (c, m) = W_.credit(4e6, 4e6, 9e6, 100e6);
        assertEq(c, 0);
        assertEq(m, 4e6);
    }

    // ---- fuzz
    function testFuzz_halve(uint128 W, uint128 F_) public pure {
        (uint128 nw, uint128 ns) = W_.halve(W, F_);
        uint128 h = W / 2;
        assertLe(nw, h > F_ ? h : F_);
        if (W > 0 && F_ > 0) assertGe(nw, F_);
        if (W == 0) assertEq(nw, 0);
        assertEq(ns, h);
    }

    function testFuzz_grow(uint128 W, uint128 S, uint128 C_, uint128 step, uint128 free, uint16 q) public pure {
        uint256 qBps = bound(q, 5_000, 10_000);
        uint128 r = W_.grow(W, S, C_, step, free, qBps);
        assertGe(r, W);
        assertLe(r - W, free);
        assertLe(r, W > C_ ? W : C_);
        if (W < S) {
            assertLe(uint256(r), 2 * uint256(W));
            assertLe(r, W > S ? W : S);
        } else {
            uint256 add = (uint256(step) * qBps) / 10_000;
            assertLe(r - W, add);
            if (C_ >= W && free >= add && uint256(W) + add <= C_) {
                assertEq(r - W, add);
                assertGe(add, uint256(step) / 2);
                assertLe(add, step);
            }
        }
    }

    function testFuzz_decay(uint128 W, uint128 F_, uint16 b, uint256 e) public {
        b = uint16(bound(b, 0, 10_000)); // gate validates decayBps <= 10_000
        WindowMathHarness h = new WindowMathHarness();
        uint256 g = gasleft();
        uint128 r = h.decay(W, F_, b, e);
        assertLt(g - gasleft(), 2_000_000); // 64-cap bounds gas
        assertLe(r, W);
        assertGe(r, W < F_ ? W : F_);
        if (W == 0) assertEq(r, 0);
        assertEq(W_.decay(W, F_, b, 0), W);
        // monotone in epochs
        assertLe(h.decay(W, F_, b, e == type(uint256).max ? e : e + 1), r);
    }

    function test_decayHugeEpochsCap() public {
        WindowMathHarness h = new WindowMathHarness();
        assertEq(h.decay(1000e6, F, 500, type(uint256).max), h.decay(1000e6, F, 500, 64));
    }

    function testFuzz_quality(uint256 impact, uint16 cap) public pure {
        cap = uint16(bound(cap, 1, type(uint16).max));
        uint256 q = W_.quality(impact, cap);
        assertGe(q, 5_000);
        assertLe(q, 10_000);
        assertEq(W_.quality(0, cap), 10_000);
    }

    function testFuzz_deviation(uint128 b0, uint128 v1, uint16 t) public pure {
        t = uint16(bound(t, 0, 10_000));
        uint256 d = W_.deviation(b0, v1, t);
        uint256 tgt = (uint256(t) * (uint256(b0) + v1)) / 10_000;
        assertEq(d, b0 > tgt ? b0 - tgt : tgt - b0);
        // exact target -> 0 (b0 chosen as target of total V = 10_000 * x)
        uint256 x = bound(v1, 0, 1e24);
        uint256 total = x * 10_000;
        uint256 bt = x * t;
        assertEq(W_.deviation(bt, total - bt, t), 0);
    }

    function testFuzz_creditRoundTrip(uint128 pre, uint128 away, uint256 v1, uint256 v2) public pure {
        pre = uint128(bound(pre, 0, type(uint120).max));
        away = uint128(bound(away, 0, type(uint120).max));
        (uint256 c1, uint128 m1) = W_.credit(W_.NO_MIN, pre, away, v1);
        (uint256 c2, uint128 m2) = W_.credit(m1, away, pre, v2);
        v1 = bound(v1, 0, type(uint128).max);
        v2 = bound(v2, 0, type(uint128).max);
        (c1, m1) = W_.credit(W_.NO_MIN, pre, away, v1);
        (c2, m2) = W_.credit(m1, away, pre, v2);
        // coming back to the starting distance never earns; away-first earns nothing at all
        assertEq(c2, 0);
        if (away >= pre) assertEq(c1, 0);
        assertLe(m2, pre);
        assertLe(m1, pre);
    }

    function testFuzz_creditToward(uint128 best, uint128 post, uint256 v) public pure {
        best = uint128(bound(best, 0, type(uint120).max));
        post = uint128(bound(post, 0, type(uint120).max));
        (uint256 c, uint128 m) = W_.credit(best, 0, post, v);
        assertLe(c, v);
        assertLe(m, best);
        uint256 red = best > post ? best - post : 0;
        assertEq(c, red < v ? red : v);
    }
}
