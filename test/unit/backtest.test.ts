/** The published backtest numbers, so the README cannot drift from the code. */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { DEFAULTS, PUBLISHED, loadFunding, runBacktest } from "../../backtest/backtest.js";

const days = loadFunding(PUBLISHED.start, PUBLISHED.end);
const pct = (x: number, digits: number) => (x * 100).toFixed(digits);

describe("backtest", () => {
  it("reproduces the published result", () => {
    const r = runBacktest(days);
    assert.equal(r.days, 316);
    assert.equal(pct(r.netApy, 2), "7.19");
    assert.equal(pct(r.grossApy, 2), "7.84");
    assert.equal(r.endValue.toFixed(2), "106.19");
    assert.equal(pct(r.maxDrawdown, 3), "-0.314");
    assert.equal(pct(r.hedgedShare, 1), "57.9");
    assert.equal(r.switches, 4);
  });

  it("falls to 5.86% without its last and best month", () => {
    const r = runBacktest(loadFunding(PUBLISHED.start, "2026-08-31"));
    assert.equal(pct(r.netApy, 2), "5.86");
  });

  it("loses to lending without the band, on switching costs", () => {
    const r = runBacktest(days, { ...DEFAULTS, hysteresis: 0 });
    assert.equal(r.switches, 22);
    assert.ok(r.netApy < DEFAULTS.lendApr, `${pct(r.netApy, 2)}%`);
  });
});
