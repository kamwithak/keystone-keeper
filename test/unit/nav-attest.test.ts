/**
 * NAV attestation while hedged, and the sizing of the hedge.
 *
 * With a position open the keeper is the only thing keeping NAV current, so these
 * pin its copy of every check in `attest_nav.rs`, and the unit conversions in the
 * hedge size.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  composeNormalNav,
  hedgeLotsForSpot,
  jitosolValueUsdc,
  planDeploy,
  planNavAttest,
  type NavComponents,
} from "../../src/lib/policy.js";

const usd = (n: number): bigint => BigInt(Math.round(n * 1e6));
/** jitoSOL / SOL native, 1e9. */
const sol = (n: number): bigint => BigInt(Math.round(n * 1e9));
/** A Pyth price scaled 1e8, as `read_jitosol_usd_1e8` returns it. */
const px = (n: number): bigint => BigInt(Math.round(n * 1e8));

/** Live figures, 2026-08-23: jitoSOL $123.90, redemption rate 1.297489. */
const JITOSOL_USD = px(123.9032);
const JITOSOL_PER_SOL = sol(1.297489);

function components(over: Partial<NavComponents> = {}): NavComponents {
  return {
    idleUsdc: usd(10_000),
    lentIdleUsdc: usd(40_000),
    jitosolNative: sol(400),
    jitosolUsd1e8: JITOSOL_USD,
    perpEquityUsdc: usd(5_000),
    ...over,
  };
}

describe("jitoSOL valuation", () => {
  it("mirrors attest_nav.rs: native x usd_1e8 / 1e11", () => {
    assert.equal(jitosolValueUsdc(sol(400), JITOSOL_USD), usd(49_561.28));
  });

  it("is zero for an empty balance or an unreadable price", () => {
    assert.equal(jitosolValueUsdc(0n, JITOSOL_USD), 0n);
    assert.equal(jitosolValueUsdc(sol(400), 0n), 0n);
  });

  it("truncates dust to zero rather than inventing NAV", () => {
    assert.equal(jitosolValueUsdc(1n, JITOSOL_USD), 0n);
  });
});

describe("Normal-mode NAV composition", () => {
  it("adds the spot leg and the Phoenix equity to the parked terms", () => {
    const n = composeNormalNav(components(), usd(5_000));
    // 10,000 idle + 40,000 lent + 49,561.28 jitoSOL + 5,000 perp
    assert.equal(n.navUsdc, usd(104_561.28));
    assert.equal(n.jitosolUsdc, usd(49_561.28));
  });

  it("collapses to settle.rs's Idle NAV when there is no position", () => {
    const c = components({ jitosolNative: 0n, perpEquityUsdc: 0n });
    const n = composeNormalNav(c, 0n);
    const settleNav = c.idleUsdc + c.lentIdleUsdc;
    assert.equal(n.navUsdc, settleNav);
  });

  it("subtracts a perp leg that is under water", () => {
    const n = composeNormalNav(components({ perpEquityUsdc: -usd(2_000) }), usd(5_000));
    assert.equal(n.navUsdc, usd(97_561.28));
  });

  it("floors at zero rather than reporting a negative NAV", () => {
    const n = composeNormalNav(
      components({ idleUsdc: 0n, lentIdleUsdc: 0n,
                   jitosolNative: 0n, perpEquityUsdc: -usd(1) }), 0n);
    assert.equal(n.navUsdc, 0n);
  });

  it("counts margin toward the ceiling but not the floor", () => {
    // attest_nav.rs is deliberately asymmetric: a stressed perp leg can lose
    // the margin, so the floor must not assume it is still there.
    const n = composeNormalNav(components(), usd(5_000));
    assert.equal(n.oracleFloorComponentsUsdc, usd(99_561.28));
    assert.equal(n.oracleCeilingUsdc, usd(109_561.28)); // + 2x margin
  });

  it("stays flat through a SOL move — the delta hedge, in one assertion", () => {
    // THE property the product rests on. A 20% fall costs the spot leg 20% of
    // its value and pays the short back the same, so NAV barely moves. Only
    // the sign of the residual matters here, not its size.
    const spotAt = (mult: number) =>
      composeNormalNav(
        components({
          jitosolUsd1e8: px(123.9032 * mult),
          // The short gains exactly what the spot leg loses.
          perpEquityUsdc: usd(5_000) + (usd(49_561.28) - jitosolValueUsdc(sol(400), px(123.9032 * mult))),
        }),
        usd(5_000),
      ).navUsdc;

    const flat = spotAt(1);
    for (const mult of [0.8, 0.9, 1.1, 1.25]) {
      const moved = spotAt(mult);
      const driftBps = Number(((moved - flat) * 10_000n) / flat);
      assert.ok(Math.abs(driftBps) <= 1, `NAV moved ${driftBps}bps on a ${mult}x SOL move`);
    }
  });
});

describe("planNavAttest — the mirror of attest_nav.rs", () => {
  const base = {
    prevNavUsdc: usd(100_000),
    elapsedSec: 600,
    maxNavChangeBpsPerHour: 500, // 5%/h
    oracleCeilingUsdc: usd(110_000),
    oracleFloorComponentsUsdc: usd(100_000),
  };

  it("posts an unremarkable move untouched", () => {
    const v = planNavAttest({ ...base, proposedNavUsdc: usd(100_100) });
    assert.equal(v.kind, "post");
    assert.equal(v.kind === "post" && v.navUsdc, usd(100_100));
    assert.equal(v.kind === "post" && v.clamped, false);
  });

  it("CLAMPS to the per-hour cap instead of going stale", () => {
    // The window is integer bps, exactly as the Rust computes it:
    // 500 bps/h x 600s / 3600 truncates to 83 bps, NOT 83.33. Mirroring that
    // truncation is the point — a keeper that rounds up posts a delta the
    // program rejects, and finds out by burning a transaction.
    const v = planNavAttest({ ...base, proposedNavUsdc: usd(105_000) });
    assert.equal(v.kind, "post");
    assert.equal(v.kind === "post" && v.clamped, true);
    assert.equal(v.kind === "post" && v.navUsdc, usd(100_830)); // +83 bps of 100k
    // Still reports what it actually believed, so the alert can say so.
    assert.equal(v.kind === "post" && v.requestedUsdc, usd(105_000));
  });

  it("clamps downward moves symmetrically", () => {
    const v = planNavAttest({ ...base, proposedNavUsdc: usd(90_000) });
    assert.equal(v.kind === "post" && v.navUsdc, usd(99_170)); // -83 bps of 100k
    assert.equal(v.kind === "post" && v.clamped, true);
  });

  it("truncates the bps window down, never up", () => {
    // Any elapsed time that does not divide evenly into an integer bps must
    // round toward zero headroom. 599s of a 500bps/h cap is 83.19 bps -> 83.
    const at = (elapsedSec: number) => {
      // 160k is inside the oracle band (ceiling 110k +50% = 165k) but far above
      // the per-hour cap, so the clamp is what decides the answer.
      const v = planNavAttest({ ...base, elapsedSec, proposedNavUsdc: usd(160_000) });
      return v.kind === "post" ? v.navUsdc - base.prevNavUsdc : -1n;
    };
    assert.equal(at(599), usd(830));  // 83 bps
    assert.equal(at(600), usd(830));  // 83 bps
    assert.equal(at(608), usd(840));  // 84 bps — the next whole step
  });

  it("still posts the unchanged value when the window permits no movement", () => {
    // The liveness argument in one test: a 1-second window allows a delta of
    // zero, but posting anyway refreshes `last_nav_attest_ts` — which is the
    // half of this instruction that keeps deposits and withdrawals working.
    const v = planNavAttest({ ...base, elapsedSec: 1, proposedNavUsdc: usd(105_000) });
    assert.equal(v.kind, "post");
    assert.equal(v.kind === "post" && v.navUsdc, base.prevNavUsdc);
    assert.equal(v.kind === "post" && v.clamped, true);
  });

  it("refuses to move at all in the same slot", () => {
    // attest_nav.rs forbids any change when elapsed == 0, so a keeper cannot
    // bounce NAV uncapped within one slot around a deposit.
    const v = planNavAttest({ ...base, elapsedSec: 0, proposedNavUsdc: usd(100_100) });
    assert.equal(v.kind, "skip");
  });

  it("is uncapped on the bootstrap attestation", () => {
    const v = planNavAttest({ ...base, prevNavUsdc: 0n, proposedNavUsdc: usd(100_000) });
    assert.equal(v.kind, "post");
    assert.equal(v.kind === "post" && v.clamped, false);
  });

  it("REFUSES outside the oracle band rather than clamping", () => {
    // Outside the band means the composition is wrong, not merely fast-moving.
    // Attesting a number we don't believe is worse than going stale.
    assert.equal(planNavAttest({ ...base, proposedNavUsdc: usd(200_000) }).kind, "refuse");
    assert.equal(planNavAttest({ ...base, proposedNavUsdc: usd(10_000) }).kind, "refuse");
  });

  it("accepts the full width of the +/-50% band and nothing beyond it", () => {
    // ceiling 110k + 50% = 165k; floor 100k - 50% = 50k.
    for (const nav of [usd(165_000), usd(50_000)]) {
      assert.equal(planNavAttest({ ...base, prevNavUsdc: 0n, proposedNavUsdc: nav }).kind, "post");
    }
    for (const nav of [usd(165_001), usd(49_999)]) {
      assert.equal(planNavAttest({ ...base, prevNavUsdc: 0n, proposedNavUsdc: nav }).kind, "refuse");
    }
  });

  it("refuses a negative composed NAV", () => {
    assert.equal(planNavAttest({ ...base, proposedNavUsdc: -1n }).kind, "refuse");
  });
});

describe("hedge sizing", () => {
  it("hedges the SOL-equivalent, not the jitoSOL count", () => {
    // THE bug this exists to stop. jitoSOL trades ABOVE 1.0 and climbs every
    // epoch, so shorting one lot per 0.01 jitoSOL leaves the book ~23% under
    // hedged — and it drifts further under with every epoch that accrues.
    const lots = hedgeLotsForSpot({
      jitosolNative: sol(100), jitosolPerSol1e9: JITOSOL_PER_SOL, baseLotsDecimals: 2,
    });
    assert.equal(lots, 12_975n); // 100 x 1.297489 = 129.7489 SOL at 0.01 SOL/lot

    const naive = hedgeLotsForSpot({
      jitosolNative: sol(100), jitosolPerSol1e9: sol(1), baseLotsDecimals: 2,
    });
    assert.equal(naive, 10_000n);
    const shortfall = Number(lots - naive) / Number(lots);
    assert.ok(shortfall > 0.22, `naive hedging is ${(shortfall * 100).toFixed(1)}% short`);
  });

  it("respects the market's baseLotsDecimals", () => {
    // SOL-PERP is 2 (0.01 SOL/lot); BTC is 4. Reading the wrong market's
    // decimals mis-sizes the hedge by orders of magnitude.
    const args = { jitosolNative: sol(100), jitosolPerSol1e9: JITOSOL_PER_SOL };
    assert.equal(hedgeLotsForSpot({ ...args, baseLotsDecimals: 2 }), 12_975n);
    assert.equal(hedgeLotsForSpot({ ...args, baseLotsDecimals: 4 }), 1_297_489n);
  });

  it("rounds to nearest — half a lot is not tradeable either way", () => {
    const lots = hedgeLotsForSpot({
      jitosolNative: sol(1), jitosolPerSol1e9: sol(1.005), baseLotsDecimals: 2,
    });
    assert.equal(lots, 101n); // 1.005 SOL -> 100.5 lots -> 101
  });

  it("is zero on an empty spot leg or an unreadable rate", () => {
    assert.equal(hedgeLotsForSpot({ jitosolNative: 0n, jitosolPerSol1e9: JITOSOL_PER_SOL, baseLotsDecimals: 2 }), 0n);
    assert.equal(hedgeLotsForSpot({ jitosolNative: sol(100), jitosolPerSol1e9: 0n, baseLotsDecimals: 2 }), 0n);
  });
});

describe("planDeploy", () => {
  const base = {
    spendableIdleUsdc: usd(90_000),
    marginFraction: 0.091,
    minMarginBps: 900,
    minDeployUsdc: usd(1_000),
  };

  it("deploys what the on-chain rule says is spendable, less headroom", () => {
    // 50 bps is held back on purpose. `spendableIdleUsdc` is computed from a
    // vault view read at plan time; `open_position` recomputes it from the ATA
    // at execution time. Sizing to the exact boundary reverts
    // `LendingBreachesBuffer` if anything lands in between — observed on a fork.
    const p = planDeploy(base);
    assert.equal(p.kind, "open");
    assert.equal(p.kind === "open" && p.amountUsdc, usd(89_550)); // 90k less 50bps
  });

  it("can have the headroom tuned, including off", () => {
    const exact = planDeploy({ ...base, headroomBps: 0 });
    assert.equal(exact.kind === "open" && exact.amountUsdc, usd(90_000));
    const wide = planDeploy({ ...base, headroomBps: 1_000 });
    assert.equal(wide.kind === "open" && wide.amountUsdc, usd(81_000));
  });

  it("never proposes more than the on-chain rule allows", () => {
    for (const bps of [0, 1, 50, 500]) {
      const p = planDeploy({ ...base, headroomBps: bps });
      assert.ok(
        p.kind === "open" && p.amountUsdc <= base.spendableIdleUsdc,
        `headroom ${bps}bps proposed more than spendable`,
      );
    }
  });

  it("splits margin and spot so the on-chain floor cannot fail by a unit", () => {
    // open_position requires margin >= ceil(amount * min_margin_bps / 1e4).
    const p = planDeploy(base);
    assert.equal(p.kind, "open");
    if (p.kind !== "open") return;
    const required = (p.amountUsdc * 900n + 9_999n) / 10_000n;
    assert.ok(p.marginUsdc >= required, "margin must clear the on-chain floor");
    assert.equal(p.marginUsdc + p.swapUsdc, p.amountUsdc);
  });

  it("takes the larger of the configured fraction and the on-chain floor", () => {
    // A vault configured tighter than the keeper's model must win, or every
    // open reverts MarginBelowMinimum.
    const p = planDeploy({ ...base, marginFraction: 0.05, minMarginBps: 2_000 });
    assert.equal(p.kind, "open");
    assert.equal(p.kind === "open" && p.marginUsdc, usd(17_910)); // 20% of 89.55k, not 5%
  });

  it("declines when there is not enough spendable capital", () => {
    assert.equal(planDeploy({ ...base, spendableIdleUsdc: usd(500) }).kind, "none");
  });

  it("caps at the venue's measured capacity", () => {
    const p = planDeploy({ ...base, venueHedgeUsd: 25_000 });
    assert.equal(p.kind, "open");
    assert.equal(p.kind === "open" && p.amountUsdc, usd(25_000));
  });

  it("declines rather than opening when the venue measures at zero", () => {
    assert.equal(planDeploy({ ...base, venueHedgeUsd: 0 }).kind, "none");
  });

  it("declines a margin fraction that would leave no spot leg", () => {
    assert.equal(planDeploy({ ...base, marginFraction: 1.0 }).kind, "none");
  });
});
