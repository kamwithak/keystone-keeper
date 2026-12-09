/**
 * Where the next dollar of margin comes from.
 *
 * The ordering is the safety property. Margin runs short in a RALLY — that is
 * when the short loses — so the naive fix of selling jitoSOL would shrink the
 * long leg while the short stays whole, leaving the vault net short into a
 * rising market and compounding losses in exactly the scenario that caused the
 * top-up. De-levering must therefore be LAST, and when it happens it must move
 * both legs (`reduce_position`), never the spot leg alone.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { planMarginSource } from "../../src/lib/policy.js";

const usd = (n: number): bigint => BigInt(Math.round(n * 1e6));

describe("margin waterfall", () => {
  const base = { spendableIdleUsdc: usd(10_000), lentUsdc: usd(50_000), currentBaseLots: -10_000n };

  it("spends idle USDC first — it is free", () => {
    const p = planMarginSource({ ...base, neededUsdc: usd(5_000) });
    assert.equal(p.kind, "idle");
    assert.equal(p.kind === "idle" && p.usdcAmount, usd(5_000));
  });

  it("unlends only the shortfall, not the whole need", () => {
    // Idle covers 10k of a 30k need; recall 20k, not 30k. Over-recalling costs
    // lending yield on money that never had to move.
    const p = planMarginSource({ ...base, neededUsdc: usd(30_000) });
    assert.equal(p.kind, "unlend");
    assert.equal(p.kind === "unlend" && p.usdcAmount, usd(20_000));
  });

  it("de-levers only once both liquid sources are exhausted", () => {
    // 100k needed, 10k idle + 50k lent = 60k available, 40k short.
    const p = planMarginSource({ ...base, neededUsdc: usd(100_000) });
    assert.equal(p.kind, "delever");
    if (p.kind !== "delever") return;
    assert.equal(p.fractionBps, 4_000n); // 40% of the need
    assert.equal(p.lots, 4_000n); // 40% of a 10,000-lot position
  });

  it("scales the de-lever to the share of the need still uncovered", () => {
    // 10M needed against 10k idle + 50k lent: 99.4% of it is still uncovered,
    // so 99.4% of the position comes off — not all of it.
    const p = planMarginSource({ ...base, neededUsdc: usd(10_000_000) });
    assert.equal(p.kind, "delever");
    if (p.kind !== "delever") return;
    assert.equal(p.fractionBps, 9_940n);
    assert.equal(p.lots, 9_940n);
  });

  it("never de-levers more than the position holds", () => {
    // With no liquid sources at all the whole need is uncovered, so the
    // fraction is 100% and the cap is what stops it asking for more.
    const p = planMarginSource({
      spendableIdleUsdc: 0n, lentUsdc: 0n, currentBaseLots: -10_000n, neededUsdc: usd(999_999),
    });
    assert.equal(p.kind, "delever");
    if (p.kind !== "delever") return;
    assert.equal(p.fractionBps, 10_000n);
    assert.equal(p.lots, 10_000n);
  });

  it("rounds the de-lever UP, so a top-up is never one lot short", () => {
    const p = planMarginSource({
      spendableIdleUsdc: 0n, lentUsdc: 0n, currentBaseLots: -3n, neededUsdc: usd(100),
    });
    assert.equal(p.kind, "delever");
    assert.equal(p.kind === "delever" && p.lots, 3n);
  });

  it("declines when there is no position left to de-lever", () => {
    const p = planMarginSource({
      spendableIdleUsdc: 0n, lentUsdc: 0n, currentBaseLots: 0n, neededUsdc: usd(100),
    });
    assert.equal(p.kind, "none");
    assert.match(p.kind === "none" ? p.reason : "", /no position to de-lever/);
  });

  it("does nothing when nothing is needed", () => {
    assert.equal(planMarginSource({ ...base, neededUsdc: 0n }).kind, "none");
  });
});
