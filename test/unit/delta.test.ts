/**
 * The hedge arithmetic, and the keeper's copy of `rebalance_hedge`'s own gates.
 *
 * The program computes the size of a correction itself and the keeper only decides
 * when to ask. If they disagreed about the band, the keeper would either pay for a
 * revert or sit still while the hedge drifts. The reference functions below are
 * written from the Rust separately.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  deltaBps,
  hedgeTargetLots,
  jitosolToSol1e9,
  lotsToUsdc,
  maxLotsForCollateral,
  planRebalance,
} from "../../src/lib/policy.js";
import { perpEquityUsdc } from "../../src/lib/phoenix.js";

/** Live figures, 2026-08: 1.297489 SOL/jitoSOL, SOL $95.5743, 0.01 SOL per lot. */
const RR = 1_297_489_000n;
const LOT = 10_000_000n; // lamports
const SOL_PX = 9_557_430_000n;

// ── Reference transliterations of state/vault.rs ──
const refSol = (jito: bigint, rr: bigint) => (jito * rr) / 1_000_000_000n;
const refTarget = (sol: bigint, lot: bigint) => (lot === 0n ? 0n : (sol + lot / 2n) / lot);
const refUsdc = (lots: bigint, lot: bigint, px: bigint) => (lots * lot * px) / 100_000_000_000n;
const refBps = (d: bigint, nav: bigint) => (nav === 0n ? 0n : (d * 10_000n) / nav);

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1_664_525 + 1_013_904_223) >>> 0;
    return s / 4_294_967_296;
  };
}

describe("delta maths", () => {
  it("hedges the SOL-equivalent, not the jitoSOL count", () => {
    // THE conversion this exists to stop. 100 jitoSOL is 129.75 SOL of exposure;
    // hedging the raw count under-hedges by ~23%, widening every epoch.
    const sol = jitosolToSol1e9(100_000_000_000n, RR);
    assert.equal(sol, 129_748_900_000n);
    assert.equal(hedgeTargetLots(sol, LOT), 12_975n);
    assert.equal(hedgeTargetLots(100_000_000_000n, LOT), 10_000n);
  });

  it("rounds the target to nearest — half a lot is untradeable", () => {
    assert.equal(hedgeTargetLots(1_005_000_000n, LOT), 101n);
    assert.equal(hedgeTargetLots(1_004_000_000n, LOT), 100n);
  });

  it("degrades to zero rather than dividing by it", () => {
    assert.equal(hedgeTargetLots(129_748_900_000n, 0n), 0n);
    assert.equal(jitosolToSol1e9(0n, RR), 0n);
    assert.equal(deltaBps(1_000_000n, 0n), 0n);
  });

  it("values lots with the same divisor attest_nav uses", () => {
    assert.equal(lotsToUsdc(7n, LOT, SOL_PX), 6_690_201n);
  });

  it("reproduces the venue's entry slippage on a captured fill", () => {
    // The 7-lot short from test/fixtures/trader-position.json: it
    // printed at $95.01 against a $95.5743 mark, 59 bps low because the order
    // walked down the book. Marking it must show ~59 bps of unrealized loss.
    const fill = { quoteCollateralUsdc: 9_997_672n, quoteEntryUsdc: 6_650_700n, baseLots: -7n };
    const equity = perpEquityUsdc(fill, SOL_PX, 2);
    assert.equal(equity - 9_997_672n, -39_501n);
  });

  it("agrees with the Rust over 20k random states", () => {
    const rng = makeRng(0xDE17A);
    for (let i = 0; i < 20_000; i++) {
      const jito = BigInt(Math.floor(rng() * 1e12));
      const rr = BigInt(Math.floor(rng() * 2e9)) + 1n;
      const lot = [1_000_000n, 10_000_000n, 100_000_000n, 0n][Math.floor(rng() * 4)];
      const px = BigInt(Math.floor(rng() * 5e10));
      const nav = BigInt(Math.floor(rng() * 1e12));
      const lots = BigInt(Math.floor(rng() * 100_000));

      const sol = jitosolToSol1e9(jito, rr);
      assert.equal(sol, refSol(jito, rr), `sol mismatch @${i}`);
      assert.equal(hedgeTargetLots(sol, lot), lot === 0n ? 0n : refTarget(sol, lot), `target @${i}`);
      assert.equal(lotsToUsdc(lots, lot, px), refUsdc(lots, lot, px), `usdc @${i}`);
      const d = refUsdc(lots, lot, px);
      assert.equal(deltaBps(d, nav), refBps(d, nav), `bps @${i}`);
    }
  });
});

describe("planRebalance — the keeper's mirror of the program's gates", () => {
  const base = {
    jitosolNative: 100_000_000_000n, // 100 jitoSOL -> 12,975 lots
    jitosolPerSol1e9: RR,
    baseLotLamports: LOT,
    solPrice1e8: SOL_PX,
    effectiveNavUsdc: 12_400_000_000n, // ~ the hedged notional
    deltaBandBps: 25,
    maxClipLots: 0n,
    maxPositionBaseLots: 0n,
    // Ample, so the existing cases keep testing the band and the clip rather
    // than tripping the collateral bound. It gets its own tests below.
    quoteCollateralUsdc: 10_000_000_000n,
    minMarginBps: 900,
  };

  it("sells more when the book is under-hedged", () => {
    const p = planRebalance({ ...base, currentBaseLots: -10_000n });
    assert.equal(p.kind, "rebalance");
    if (p.kind !== "rebalance") return;
    assert.equal(p.targetLots, 12_975n);
    assert.equal(p.orderLots, 2_975n);
    assert.equal(p.increase, true);
  });

  it("buys back when the book is over-hedged", () => {
    const p = planRebalance({ ...base, currentBaseLots: -15_000n });
    assert.equal(p.kind, "rebalance");
    if (p.kind !== "rebalance") return;
    assert.equal(p.orderLots, 2_025n);
    assert.equal(p.increase, false);
  });

  it("declines inside the band — this is what stops churn", () => {
    // One lot off target on a $12.4k book is well under 25 bps.
    const p = planRebalance({ ...base, currentBaseLots: -12_974n });
    assert.equal(p.kind, "none");
    assert.match(p.kind === "none" ? p.reason : "", /inside the 25bps band/);
  });

  it("clips a large correction and says so", () => {
    const p = planRebalance({ ...base, currentBaseLots: -10_000n, maxClipLots: 500n });
    assert.equal(p.kind, "rebalance");
    if (p.kind !== "rebalance") return;
    assert.equal(p.orderLots, 500n);
    assert.equal(p.clipped, true);
  });

  it("binds the position cap on the RESULTING total, not the increment", () => {
    // The failure this prevents: capping the increment lets a keeper walk past
    // the ceiling one clip at a time.
    const p = planRebalance({
      ...base, currentBaseLots: -12_000n, maxPositionBaseLots: 12_500n,
    });
    assert.equal(p.kind, "rebalance");
    if (p.kind !== "rebalance") return;
    assert.equal(p.orderLots, 500n, "must stop exactly at the cap");
    assert.equal(p.currentLots + p.orderLots, 12_500n);
  });

  it("declines once already at the cap", () => {
    const p = planRebalance({
      ...base, currentBaseLots: -12_500n, maxPositionBaseLots: 12_500n,
    });
    assert.equal(p.kind, "none");
    assert.match(p.kind === "none" ? p.reason : "", /position cap/);
  });

  it("declines when rebalancing is switched off", () => {
    assert.equal(planRebalance({ ...base, currentBaseLots: -10_000n, deltaBandBps: 0 }).kind, "none");
    assert.equal(
      planRebalance({ ...base, currentBaseLots: -10_000n, baseLotLamports: 0n }).kind, "none");
  });

  it("refuses to trade out of a LONG venue position", () => {
    // Not a state this path should touch, and the program rejects it too.
    const p = planRebalance({ ...base, currentBaseLots: 5_000n });
    assert.equal(p.kind, "none");
    assert.match(p.kind === "none" ? p.reason : "", /long, not short/);
  });
});

describe("the collateral bound", () => {
  const base = {
    jitosolNative: 100_000_000_000n,
    jitosolPerSol1e9: RR,
    baseLotLamports: LOT,
    solPrice1e8: SOL_PX,
    effectiveNavUsdc: 12_400_000_000n,
    deltaBandBps: 25,
    maxClipLots: 0n,
    maxPositionBaseLots: 0n,
    minMarginBps: 900,
  };

  it("carries a short proportional to collateral, independent of the spot leg", () => {
    // The hedge target is a function of jitoSOL. What can be CARRIED is a
    // function of margin. Nothing tied them together before.
    const at = (c: bigint) => maxLotsForCollateral({
      quoteCollateralUsdc: c, minMarginBps: 900, baseLotLamports: LOT, solPrice1e8: SOL_PX,
    });
    assert.equal(at(10_000_000n), 116n);
    assert.equal(at(20_000_000n), 232n);
    assert.equal(at(0n), 0n);
  });

  it("clamps an increase the collateral cannot carry, rather than refusing it", () => {
    // Target is 12,975 lots; collateral carries far fewer. A partial correction
    // still leaves the book closer to neutral.
    const p = planRebalance({ ...base, currentBaseLots: -100n, quoteCollateralUsdc: 10_000_000n });
    assert.equal(p.kind, "rebalance");
    if (p.kind !== "rebalance") return;
    assert.equal(p.collateralCapped, true);
    assert.equal(p.currentLots + p.orderLots, 116n, "stops exactly at what margin carries");
  });

  it("declines when the position already exceeds what collateral carries", () => {
    const p = planRebalance({ ...base, currentBaseLots: -200n, quoteCollateralUsdc: 10_000_000n });
    assert.equal(p.kind, "none");
    assert.match(p.kind === "none" ? p.reason : "", /collateral carries only/);
  });

  it("does not bind a REDUCTION — shrinking the short only improves margin", () => {
    const p = planRebalance({
      ...base, jitosolNative: 1_000_000_000n, currentBaseLots: -5_000n, quoteCollateralUsdc: 1n,
    });
    assert.equal(p.kind, "rebalance");
    assert.equal(p.kind === "rebalance" && p.increase, false);
    assert.equal(p.kind === "rebalance" && p.collateralCapped, false);
  });

  it("does not bind when the leverage floor is disabled", () => {
    const p = planRebalance({ ...base, currentBaseLots: -100n, quoteCollateralUsdc: 1n, minMarginBps: 0 });
    assert.equal(p.kind, "rebalance");
    assert.equal(p.kind === "rebalance" && p.collateralCapped, false);
  });
});
