/**
 * Regime threshold + hysteresis.
 *
 * The property that matters most is NO WHIPSAW: at realistic (near-zero)
 * funding the signal chops around the line, and a keeper without a hysteresis
 * band churns open/close and burns the carry it is trying to earn. That was
 * measured as the single biggest yield leak in the backtests.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { computeDynamicThresholdBps, desiredRegime, type Regime } from "../../src/lib/policy.js";

const BASE = {
  marginFraction: 0.091,
  perpFees: 0.001,
  riskBuffer: 0.013,
  onchainFloorBps: 0,
};

describe("computeDynamicThresholdBps", () => {
  it("matches the carry break-even formula", () => {
    // lend/(1-m) - stake + fees + buffer
    //  = 0.04/0.909 - 0.07 + 0.001 + 0.013 = -0.0120  -> -120 bps
    const raw = Math.round((0.04 / (1 - 0.091) - 0.07 + 0.001 + 0.013) * 10_000);
    assert.equal(raw, -120);
    // ...which the 0bp on-chain floor clamps to 0.
    assert.equal(computeDynamicThresholdBps({ ...BASE, lendApy: 0.04, stakeApy: 0.07 }), 0);
  });

  it("is floored at 0 at today's real rates — staking beats parked before any funding", () => {
    // This is the result behind the "2% -> 0% floor" change (~+2 net points):
    // at lend 4% / stake 7% the basis is already worth running at zero funding,
    // so an operational threshold above zero just leaves carry on the table.
    assert.equal(computeDynamicThresholdBps({ ...BASE, lendApy: 0.04, stakeApy: 0.07 }), 0);
  });

  it("returns a positive threshold once lending out-earns staking", () => {
    // lend 9% / stake 3%: 0.09/0.909 - 0.03 + 0.014 = 0.0830 -> 830 bps
    const bps = computeDynamicThresholdBps({ ...BASE, lendApy: 0.09, stakeApy: 0.03 });
    assert.equal(bps, Math.round((0.09 / (1 - 0.091) - 0.03 + 0.001 + 0.013) * 10_000));
    assert.ok(bps > 0);
  });

  it("tightens when USDC lending is rich", () => {
    const cheap = computeDynamicThresholdBps({ ...BASE, lendApy: 0.02, stakeApy: 0.07 });
    const rich = computeDynamicThresholdBps({ ...BASE, lendApy: 0.09, stakeApy: 0.07 });
    assert.ok(rich > cheap, "higher lending APY must demand more funding to justify the perp");
  });

  it("loosens when staking dominates", () => {
    const low = computeDynamicThresholdBps({ ...BASE, lendApy: 0.04, stakeApy: 0.03 });
    const high = computeDynamicThresholdBps({ ...BASE, lendApy: 0.04, stakeApy: 0.12 });
    assert.ok(high < low, "higher staking APY must lower the funding bar");
  });

  it("never goes below the on-chain safety floor", () => {
    // Staking far above lending would imply a negative break-even; the program
    // gate must still win, so the keeper can never be looser than the chain.
    const bps = computeDynamicThresholdBps({
      ...BASE,
      lendApy: 0.01,
      stakeApy: 0.5,
      onchainFloorBps: 200,
    });
    assert.equal(bps, 200);
  });

  it("floors at zero when the on-chain gate is zero", () => {
    const bps = computeDynamicThresholdBps({ ...BASE, lendApy: 0.01, stakeApy: 0.5 });
    assert.equal(bps, 0, "must never return a negative threshold — that would short into negative funding");
  });
});

describe("desiredRegime hysteresis", () => {
  const threshold = 300;
  const band = 300; // enter at 600, exit at 0

  it("requires funding clearly above the threshold to enter", () => {
    for (const ema of [0, 299, 300, 599]) {
      assert.equal(
        desiredRegime({ emaBps: ema, thresholdBps: threshold, hysteresisBps: band, currentMode: "Idle" }),
        "PARKED",
        `ema=${ema} should not trigger entry`,
      );
    }
    assert.equal(
      desiredRegime({ emaBps: 600, thresholdBps: threshold, hysteresisBps: band, currentMode: "Idle" }),
      "STANDARD",
    );
  });

  it("holds the position until funding is clearly below", () => {
    for (const ema of [599, 300, 1]) {
      assert.equal(
        desiredRegime({ emaBps: ema, thresholdBps: threshold, hysteresisBps: band, currentMode: "Normal" }),
        "STANDARD",
        `ema=${ema} should not trigger exit while already short`,
      );
    }
    assert.equal(
      desiredRegime({ emaBps: -1, thresholdBps: threshold, hysteresisBps: band, currentMode: "Normal" }),
      "PARKED",
    );
  });

  it("does not whipsaw when funding oscillates inside the band", () => {
    // Funding chopping across the raw threshold — the classic near-zero case.
    const series = [280, 320, 290, 310, 295, 305, 299, 301];
    let mode: "Idle" | "Normal" = "Idle";
    let switches = 0;

    for (const emaBps of series) {
      const want: Regime = desiredRegime({
        emaBps,
        thresholdBps: threshold,
        hysteresisBps: band,
        currentMode: mode,
      });
      const next = want === "STANDARD" ? "Normal" : "Idle";
      if (next !== mode) switches++;
      mode = next;
    }
    assert.equal(switches, 0, "hysteresis band must absorb oscillation around the threshold");
  });

  it("with a zero band, the same series whipsaws (the band is load-bearing)", () => {
    const series = [280, 320, 290, 310, 295, 305];
    let mode: "Idle" | "Normal" = "Idle";
    let switches = 0;

    for (const emaBps of series) {
      const want = desiredRegime({ emaBps, thresholdBps: threshold, hysteresisBps: 0, currentMode: mode });
      const next = want === "STANDARD" ? "Normal" : "Idle";
      if (next !== mode) switches++;
      mode = next;
    }
    assert.ok(switches >= 4, `expected churn without a band, got ${switches} switches`);
  });
});
