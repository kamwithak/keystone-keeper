/** How large a short Phoenix can absorb, and how much of it one order may move. */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { capacity, recommendedClipLots } from "../../src/lib/policy.js";

// Measured on Phoenix SOL-PERP, 2026-07-30.
const OI = 3.30e6;
const VOL_MEDIAN_30D = 0.79e6;
const VOL_MEAN_30D = 1.91e6;
/** 0.01 SOL, in lamports. */
const LOT = 10_000_000n;

describe("capacity", () => {
  it("takes the smaller limb and names it", () => {
    const c = capacity({ openInterestUsd: OI, dailyVolumeUsd: VOL_MEDIAN_30D });
    assert.equal(Math.round(c.oiLimbUsd), 495_000);
    assert.equal(Math.round(c.volumeLimbUsd), 197_500);
    assert.equal(Math.round(c.hedgeUsd), 197_500);
    assert.equal(c.binds, "volume");
  });

  it("is measured on a median day, because a mean one is 2.4x larger", () => {
    const onMedian = capacity({ openInterestUsd: OI, dailyVolumeUsd: VOL_MEDIAN_30D });
    const onMean = capacity({ openInterestUsd: OI, dailyVolumeUsd: VOL_MEAN_30D });
    assert.equal(onMedian.binds, "volume");
    assert.ok(
      onMean.hedgeUsd / onMedian.hedgeUsd > 2.3,
      `mean basis inflates capacity ${(onMean.hedgeUsd / onMedian.hedgeUsd).toFixed(1)}x`,
    );
  });

  it("switches to the OI limb when volume is deep", () => {
    const c = capacity({ openInterestUsd: OI, dailyVolumeUsd: 10e6 });
    assert.equal(c.binds, "oi");
    assert.equal(Math.round(c.hedgeUsd), 495_000);
  });

  it("honours custom fractions", () => {
    const c = capacity({
      openInterestUsd: 1e6,
      dailyVolumeUsd: 1e6,
      oiFraction: 0.1,
      volumeFraction: 0.5,
    });
    assert.equal(c.oiLimbUsd, 100_000);
    assert.equal(c.volumeLimbUsd, 500_000);
    assert.equal(c.binds, "oi");
  });

  it("is zero on a dead venue", () => {
    const c = capacity({ openInterestUsd: 0, dailyVolumeUsd: 0 });
    assert.equal(c.hedgeUsd, 0);
  });
});

/**
 * The clip is how much one rebalance order may take. `initialize` leaves it at 0,
 * which the program reads as no limit, so this must never suggest a 0 by accident.
 */
describe("recommendedClipLots", () => {
  const MARK = 180;

  it("takes 1% of a typical day by default", () => {
    const lots = recommendedClipLots({
      dailyVolumeUsd: 3.48e6,
      markPrice: MARK,
      baseLotLamports: LOT,
    });
    // 1% of $3.48M = $34.8k; one 0.01-SOL lot is $1.80 → 19_333 lots.
    assert.equal(lots, 19_333n);
  });

  it("scales linearly with the order fraction", () => {
    const base = { dailyVolumeUsd: 3.48e6, markPrice: MARK, baseLotLamports: LOT };
    const onePct = recommendedClipLots(base);
    const twoPct = recommendedClipLots({ ...base, orderFraction: 0.02 });
    // Within a lot of exactly double — the gap is flooring, not a scaling error.
    const drift = twoPct - onePct * 2n;
    assert.ok(drift >= 0n && drift <= 1n, `expected ~2x, got ${twoPct} vs ${onePct}`);
  });

  it("a thinner book gives a smaller clip", () => {
    const thin = recommendedClipLots({
      dailyVolumeUsd: 0.79e6,
      markPrice: MARK,
      baseLotLamports: LOT,
    });
    const thick = recommendedClipLots({
      dailyVolumeUsd: 3.48e6,
      markPrice: MARK,
      baseLotLamports: LOT,
    });
    assert.ok(thin < thick, `thin ${thin} should be below thick ${thick}`);
  });

  it("a bigger lot means fewer lots for the same notional", () => {
    const small = recommendedClipLots({
      dailyVolumeUsd: 3.48e6, markPrice: MARK, baseLotLamports: 10_000_000n,
    });
    const big = recommendedClipLots({
      dailyVolumeUsd: 3.48e6, markPrice: MARK, baseLotLamports: 100_000_000n,
    });
    assert.equal(small / 10n, big);
  });

  it("returns 0 on unusable inputs rather than a garbage clip", () => {
    const ok = { dailyVolumeUsd: 3.48e6, markPrice: MARK, baseLotLamports: LOT };
    assert.equal(recommendedClipLots({ ...ok, markPrice: 0 }), 0n);
    assert.equal(recommendedClipLots({ ...ok, markPrice: -1 }), 0n);
    assert.equal(recommendedClipLots({ ...ok, dailyVolumeUsd: 0 }), 0n);
    assert.equal(recommendedClipLots({ ...ok, dailyVolumeUsd: -1 }), 0n);
    assert.equal(recommendedClipLots({ ...ok, baseLotLamports: 0n }), 0n);
  });

  it("never rounds a real book down to an unclipped 0", () => {
    // A dust-thin day still has to produce at least one lot: 0 would read as
    // "no clip" on-chain, which is the opposite of what a thin book wants.
    const lots = recommendedClipLots({
      dailyVolumeUsd: 1, markPrice: MARK, baseLotLamports: LOT,
    });
    assert.equal(lots, 1n);
  });
});
