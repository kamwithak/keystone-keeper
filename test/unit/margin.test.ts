/**
 * `min_margin_bps` — the leverage bound in `open_position`.
 *
 * The hole it closes: `max_position_base_lots` caps absolute SIZE, but the only
 * constraint on `margin_usdc` was `margin_usdc <= usdc_amount`. So a buggy or
 * compromised keeper could post token margin against a full-size short and sit
 * one wick from liquidation.
 *
 * On-chain (open_position.rs):
 *   required = ceil(usdc_amount * min_margin_bps / 10_000)
 *   require!(margin_usdc >= required, MarginBelowMinimum)
 *
 * Because the short is sized delta-neutral against the `usdc_amount - margin`
 * spot leg, notional tracks deployed capital and effective leverage is
 * `(usdc_amount - margin) / margin`. These tests pin the mapping from the bps
 * knob to the leverage it actually permits.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

/** Mirror of the on-chain check. `ceil` so we never under-margin by a unit. */
function requiredMargin(usdcAmount: bigint, minMarginBps: number): bigint {
  if (minMarginBps === 0) return 0n;
  const bps = BigInt(minMarginBps);
  return (usdcAmount * bps + 9_999n) / 10_000n;
}

function passes(usdcAmount: bigint, marginUsdc: bigint, minMarginBps: number): boolean {
  return marginUsdc >= requiredMargin(usdcAmount, minMarginBps);
}

/** Effective leverage on the short given the split. */
function leverage(usdcAmount: bigint, marginUsdc: bigint): number {
  if (marginUsdc === 0n) return Infinity;
  return Number(usdcAmount - marginUsdc) / Number(marginUsdc);
}

const usd = (n: number): bigint => BigInt(Math.round(n * 1e6));

describe("min_margin_bps", () => {
  it("rejects the attack it exists to stop: 1% margin at full size", () => {
    const deployed = usd(100_000);
    const margin = usd(1_000); // 1%
    assert.equal(passes(deployed, margin, 900), false);
    assert.ok(leverage(deployed, margin) > 98, "1% margin is ~99x — must be rejected");
  });

  it("accepts the v1 target sizing (~10x at 9%)", () => {
    const deployed = usd(100_000);
    const margin = usd(9_100); // the keeper's MARGIN_FRACTION 0.091
    assert.equal(passes(deployed, margin, 900), true);
    assert.ok(Math.abs(leverage(deployed, margin) - 9.99) < 0.1);
  });

  it("maps bps to a max leverage of (10000 - bps) / bps", () => {
    for (const bps of [500, 900, 1_000, 2_000, 5_000]) {
      const deployed = usd(1_000_000);
      const atFloor = requiredMargin(deployed, bps);
      const lev = leverage(deployed, atFloor);
      const expected = (10_000 - bps) / bps;
      assert.ok(
        Math.abs(lev - expected) < 0.01,
        `${bps} bps should permit <= ${expected.toFixed(2)}x, got ${lev.toFixed(2)}x`,
      );
    }
  });

  it("is monotonic — more margin always still passes", () => {
    const deployed = usd(50_000);
    const floor = requiredMargin(deployed, 900);
    for (const extra of [0n, 1n, usd(1), usd(10_000)]) {
      const m = floor + extra;
      if (m > deployed) continue; // margin_usdc <= usdc_amount is checked separately
      assert.equal(passes(deployed, m, 900), true, `margin ${m} should pass`);
    }
    assert.equal(passes(deployed, floor - 1n, 900), false, "one unit under must fail");
  });

  it("rounds the requirement UP so rounding never under-margins", () => {
    // 3 base units at 900 bps = 0.27 -> must require 1, not 0.
    assert.equal(requiredMargin(3n, 900), 1n);
    // Exact division stays exact.
    assert.equal(requiredMargin(10_000n, 900), 900n);
  });

  it("0 disables the check (parked-only vaults)", () => {
    assert.equal(requiredMargin(usd(100_000), 0), 0n);
    assert.equal(passes(usd(100_000), 0n, 0), true);
  });

  it("10000 bps demands full collateralisation (0x leverage)", () => {
    const deployed = usd(1_000);
    assert.equal(requiredMargin(deployed, 10_000), deployed);
    assert.equal(leverage(deployed, deployed), 0);
  });

  it("keeps the vault inside Phoenix's own 15x cap at the default 900 bps", () => {
    // Phoenix SOL-PERP allows up to 15x. Relying on the venue for a solvency
    // parameter is the thing this fixes — at 900 bps we are bounded by OUR
    // config, with headroom, rather than by Ellipsis's.
    const deployed = usd(250_000);
    const lev = leverage(deployed, requiredMargin(deployed, 900));
    assert.ok(lev < 15, `must stay under the venue cap, got ${lev.toFixed(2)}x`);
  });

  it("no under-margined split passes, across random sizings", () => {
    for (let i = 0; i < 2_000; i++) {
      const deployed = usd(Math.floor(Math.random() * 1_000_000) + 1);
      const margin = BigInt(Math.floor(Math.random() * Number(deployed)));
      const bps = 900;
      if (passes(deployed, margin, bps)) {
        assert.ok(
          leverage(deployed, margin) <= (10_000 - bps) / bps + 0.01,
          `accepted a split at ${leverage(deployed, margin).toFixed(2)}x`,
        );
      }
    }
  });
});
