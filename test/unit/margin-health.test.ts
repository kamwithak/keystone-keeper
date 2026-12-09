/**
 * Perp margin health — the top-up / pull-back planner.
 *
 * Companion to `margin.test.ts`, which covers the static `min_margin_bps` floor
 * at entry. This covers the ACTIVE defence once a position is live.
 *
 * The failure it exists for: the book is delta-neutral, but the jitoSOL leg is
 * in the vault and the margin is on Phoenix, and Phoenix can only see its own
 * side. On a rally the short's loss eats margin while the offsetting jitoSOL
 * gain sits somewhere Phoenix cannot count — so a position that is economically
 * fine gets liquidated. `emergency_close` won't fire either, because NAV
 * doesn't drop in a hedged rally.
 *
 * Measured on 730 days of SOL, a 10x short is inside a liquidating intraday
 * move ~139 times. These clamps are what make 10x shippable.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  distanceToLiquidation,
  planMarginTopUp,
  MAX_MARGIN_FRACTION_OF_NAV,
  type MarginPlanInputs,
} from "../../src/lib/policy.js";

const usd = (n: number): bigint => BigInt(Math.round(n * 1e6));

/** A healthy 10x book: $100k NAV, ~$9.1k margin, health 4.0. */
const BASE: MarginPlanInputs = {
  effectiveCollateralUsdc: usd(9_100),
  maintenanceMarginUsdc: usd(2_275), // health = 4.0
  postedMarginUsdc: usd(9_100),
  idleUsdc: usd(20_000),
  bufferTargetUsdc: usd(10_000),
  effectiveNavUsdc: usd(100_000),
  deployedUsdc: usd(100_000),
  minMarginBps: 900,
  minActionUsdc: usd(50),
};

describe("planMarginTopUp — no action", () => {
  it("does nothing inside the band", () => {
    const p = planMarginTopUp(BASE);
    assert.equal(p.kind, "none");
    assert.ok(Math.abs(p.health - 4.0) < 0.01);
  });

  it("does nothing when there is no position", () => {
    const p = planMarginTopUp({ ...BASE, maintenanceMarginUsdc: 0n });
    assert.equal(p.kind, "none");
    if (p.kind !== "none") return;
    assert.match(p.reason, /no maintenance requirement/);
  });

  it("degrades to no-action rather than throwing on unreadable state", () => {
    // A venue-API hiccup must not make the keeper act blind.
    const p = planMarginTopUp({
      ...BASE,
      maintenanceMarginUsdc: 0n,
      effectiveCollateralUsdc: 0n,
    });
    assert.equal(p.kind, "none");
  });
});

describe("planMarginTopUp — topping up", () => {
  /** health 2.0 — under the 2.5 trigger. */
  const stressed = { ...BASE, effectiveCollateralUsdc: usd(4_550) };

  it("adds enough to restore the 4.0 target", () => {
    const p = planMarginTopUp(stressed);
    assert.equal(p.kind, "add");
    if (p.kind !== "add") return;
    assert.ok(Math.abs(p.health - 2.0) < 0.01);
    // target 4.0 x 2275 = 9100; have 4550; need 4550
    assert.equal(p.shortfallUsdc, usd(4_550));
    assert.equal(p.usdcAmount, usd(4_550));
  });

  it("never funds a top-up out of the withdrawal buffer", () => {
    // Only $2k spendable above the buffer, but $4,550 is needed.
    const p = planMarginTopUp({ ...stressed, idleUsdc: usd(12_000) });
    assert.equal(p.kind, "add");
    if (p.kind !== "add") return;
    assert.equal(p.usdcAmount, usd(2_000), "clamped to idle - buffer");
    assert.equal(p.shortfallUsdc, usd(4_550), "still reports the true shortfall");
  });

  it("respects the on-chain margin ceiling (half of NAV)", () => {
    // Already $49.9k posted; ceiling is $50k, so only $100 of headroom.
    const p = planMarginTopUp({ ...stressed, postedMarginUsdc: usd(49_900) });
    assert.equal(p.kind, "add");
    if (p.kind !== "add") return;
    assert.equal(p.usdcAmount, usd(100));
  });

  it("reports no-headroom rather than a zero-size action", () => {
    const p = planMarginTopUp({ ...stressed, idleUsdc: usd(10_000) }); // idle == buffer
    assert.equal(p.kind, "none");
    if (p.kind !== "none") return;
    assert.match(p.reason, /no headroom/);
  });

  it("honours the deadband so it doesn't churn", () => {
    const p = planMarginTopUp({
      ...BASE,
      effectiveCollateralUsdc: (BASE.maintenanceMarginUsdc * 2490n) / 1000n, // health 2.49
      minActionUsdc: usd(10_000),
    });
    assert.equal(p.kind, "none");
    if (p.kind !== "none") return;
    assert.match(p.reason, /deadband/);
  });

  it("still acts when health is critical", () => {
    const p = planMarginTopUp({ ...BASE, effectiveCollateralUsdc: usd(2_500) }); // health ~1.1
    assert.equal(p.kind, "add");
    if (p.kind !== "add") return;
    assert.ok(p.health < 1.2, "critical tier");
  });
});

describe("planMarginTopUp — surplus margin (reportable, not actionable)", () => {
  // v1 has no `remove_margin` (see the scope rule in lib.rs): surplus margin is
  // reported so an operator can decide whether the drag is worth closing early,
  // and clears on its own at the next mode flip.

  /** health 10 — above the 8.0 surplus trigger. */
  const fat = {
    ...BASE,
    effectiveCollateralUsdc: usd(22_750),
    postedMarginUsdc: usd(22_750),
  };

  it("reports the surplus over the target", () => {
    const p = planMarginTopUp(fat);
    assert.equal(p.kind, "surplus");
    if (p.kind !== "surplus") return;
    // keep 4.0 x 2275 = 9100; surplus = 22750 - 9100 = 13650
    assert.equal(p.usdcAmount, usd(13_650));
  });

  it("stays quiet inside the band", () => {
    const p = planMarginTopUp({ ...BASE, effectiveCollateralUsdc: usd(13_650) }); // health 6
    assert.equal(p.kind, "none");
  });

  it("stays quiet when the surplus is below the deadband", () => {
    const p = planMarginTopUp({
      ...BASE,
      effectiveCollateralUsdc: usd(20_000),
      minActionUsdc: usd(50_000),
    });
    assert.equal(p.kind, "none");
  });

  it("never proposes an instruction the program does not have", () => {
    // The one that matters: nothing in the planner may return a `remove` the
    // keeper cannot build.
    const p = planMarginTopUp(fat);
    assert.notEqual(p.kind, "remove" as never);
  });
});

describe("planMarginTopUp — invariants", () => {
  it("never proposes an action that breaches a clamp", () => {
    for (let i = 0; i < 3_000; i++) {
      const inputs: MarginPlanInputs = {
        effectiveCollateralUsdc: usd(Math.random() * 40_000),
        maintenanceMarginUsdc: usd(Math.random() * 10_000),
        postedMarginUsdc: usd(Math.random() * 40_000),
        idleUsdc: usd(Math.random() * 60_000),
        bufferTargetUsdc: usd(Math.random() * 20_000),
        effectiveNavUsdc: usd(Math.random() * 500_000 + 1_000),
        deployedUsdc: usd(Math.random() * 300_000),
        minMarginBps: [0, 900, 1667][Math.floor(Math.random() * 3)],
        minActionUsdc: usd(50),
      };
      const p = planMarginTopUp(inputs);

      if (p.kind === "add") {
        const spendable =
          inputs.idleUsdc > inputs.bufferTargetUsdc
            ? inputs.idleUsdc - inputs.bufferTargetUsdc
            : 0n;
        assert.ok(p.usdcAmount > 0n, "no zero-size actions");
        assert.ok(p.usdcAmount <= spendable, "never dips into the buffer");
        assert.ok(
          inputs.postedMarginUsdc + p.usdcAmount <=
            inputs.effectiveNavUsdc / MAX_MARGIN_FRACTION_OF_NAV,
          "never breaches the on-chain margin ceiling",
        );
      }

      if (p.kind === "surplus") {
        assert.ok(p.usdcAmount > 0n, "a reported surplus must be a real amount");
      }
    }
  });

  it("the add and surplus bands never overlap", () => {
    for (const h of [0.5, 1.0, 2.4, 2.5, 4.0, 7.9, 8.1, 20]) {
      const p = planMarginTopUp({
        ...BASE,
        effectiveCollateralUsdc:
          (BASE.maintenanceMarginUsdc * BigInt(Math.round(h * 1000))) / 1000n,
        postedMarginUsdc: usd(40_000),
      });
      if (h < 2.5) assert.notEqual(p.kind, "surplus", `h=${h} is not a surplus`);
      if (h > 8.0) assert.notEqual(p.kind, "add", `h=${h} should never add`);
    }
  });
});

describe("distanceToLiquidation", () => {
  it("converts cushion into an adverse-move percentage", () => {
    const d = distanceToLiquidation({
      effectiveCollateralUsdc: usd(9_100),
      maintenanceMarginUsdc: usd(2_275),
      notionalUsdc: usd(90_900),
    });
    assert.ok(Math.abs(d - 0.0751) < 0.001, `got ${d}`);
  });

  it("is zero once the cushion is gone", () => {
    const d = distanceToLiquidation({
      effectiveCollateralUsdc: usd(2_000),
      maintenanceMarginUsdc: usd(2_275),
      notionalUsdc: usd(90_900),
    });
    assert.equal(d, 0);
  });

  it("is infinite with no position", () => {
    assert.equal(
      distanceToLiquidation({
        effectiveCollateralUsdc: usd(1),
        maintenanceMarginUsdc: 0n,
        notionalUsdc: 0n,
      }),
      Infinity,
    );
  });
});
