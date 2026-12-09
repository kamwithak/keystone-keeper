/**
 * The Phoenix trader account layout, pinned against real accounts captured from a
 * mainnet fork. `POSMAP` in `lib/phoenix.ts` explains how the layout was worked out.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeTraderPosition,
  perpEquityUsdc,
  positionValueUsdc,
  POSMAP,
  TRADER_POSMAP_ENTRIES_OFFSET,
  TRADER_POSMAP_STRIDE,
  TRADER_QUOTE_COLLATERAL_OFFSET,
} from "../../src/lib/phoenix.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");

function fixture(name: string): Buffer {
  const j = JSON.parse(readFileSync(path.join(REPO, "test/fixtures", name), "utf8"));
  return Buffer.from(j.account.data[0], "base64");
}

/** A live 7-lot short, captured from a mainnet fork on 2026-08-23. */
const POSITION = fixture("trader-position.json");
/** A registered trader that has never traded. */
const ENABLED = fixture("trader-enabled.json");

/** SOL/USD from the Pyth account the same fill marked against: $95.5743. */
const SOL_1e8 = 9_557_430_000n;
const SOL_DECIMALS = 2; // one base lot = 0.01 SOL

describe("trader account geometry", () => {
  it("is the real 5,360-byte account with capacity 128", () => {
    assert.equal(POSITION.length, 5_360);
    assert.equal(POSITION.readBigUInt64LE(232), 128n);
    // 240 + 128 x 40 = 5360 lands exactly on the account length. That identity
    // is what pins the entries offset and the stride to something other than a
    // guess.
    assert.equal(TRADER_POSMAP_ENTRIES_OFFSET + 128 * TRADER_POSMAP_STRIDE, POSITION.length);
  });

  it("keeps account-level collateral inside the header, before the posmap", () => {
    assert.ok(TRADER_QUOTE_COLLATERAL_OFFSET + 8 <= TRADER_POSMAP_ENTRIES_OFFSET);
  });
});

describe("decodeTraderPosition", () => {
  it("reads the 7-lot short exactly as captured", () => {
    const p = decodeTraderPosition(POSITION, 0);
    assert.equal(p.baseLots, -7n); // negative = short
    assert.equal(p.quoteEntryUsdc, 6_650_700n); // positive = a short received quote
    assert.equal(p.quoteCollateralUsdc, 9_997_672n); // 10 USDC margin, less fees
  });

  it("reads a registered-but-flat trader as no position", () => {
    const p = decodeTraderPosition(ENABLED, 0);
    assert.equal(p.baseLots, 0n);
    assert.equal(p.quoteEntryUsdc, 0n);
  });

  it("returns no position for an asset the trader does not hold", () => {
    const p = decodeTraderPosition(POSITION, 1); // BTC
    assert.equal(p.baseLots, 0n);
    assert.equal(p.quoteEntryUsdc, 0n);
    // Collateral is account-level, so it is still reported.
    assert.equal(p.quoteCollateralUsdc, 9_997_672n);
  });

  it("does not panic on a truncated account", () => {
    const p = decodeTraderPosition(POSITION.subarray(0, 100), 0);
    assert.equal(p.baseLots, 0n);
    assert.equal(p.quoteCollateralUsdc, 9_997_672n); // offset 88 still present
    assert.equal(decodeTraderPosition(Buffer.alloc(8), 0).quoteCollateralUsdc, 0n);
  });

  it("pins quoteEntry as a SIZE, not a price", () => {
    // The disambiguation the 7-lot fill exists for. Per lot the field is
    // 950,100 -> a $95.01 fill. An entry-PRICE field would be lot-invariant and
    // would have read ~957,300 at both sizes.
    const p = decodeTraderPosition(POSITION, 0);
    const perLot = p.quoteEntryUsdc / -p.baseLots;
    assert.equal(perLot, 950_100n);
    assert.notEqual(p.quoteEntryUsdc, 957_300n);
  });

  it("places quoteEntry immediately after baseLots in the entry", () => {
    assert.equal(POSMAP.assetId, 0);
    assert.equal(POSMAP.baseLots, 8);
    assert.equal(POSMAP.quoteEntry, 16);
  });
});

describe("marking the position to market", () => {
  it("values a short as a negative number — it costs that much to buy back", () => {
    const v = positionValueUsdc(-7n, SOL_1e8, SOL_DECIMALS);
    assert.equal(v, -6_690_201n); // 7 x 0.01 SOL x $95.5743
    assert.equal(positionValueUsdc(7n, SOL_1e8, SOL_DECIMALS), 6_690_201n);
    assert.equal(positionValueUsdc(0n, SOL_1e8, SOL_DECIMALS), 0n);
  });

  it("scales with the market's lot decimals, not a hardcoded lot size", () => {
    // BTC is 4 decimals. Reading the wrong market's value mis-sizes by 100x.
    // Compared with a 1-unit tolerance because each scale truncates its own
    // integer division independently — the point is the factor, not the dust.
    const two = positionValueUsdc(-7n, SOL_1e8, 2);
    const four = positionValueUsdc(-7n, SOL_1e8, 4);
    const drift = four * 100n - two;
    assert.ok(drift >= -1n && drift <= 1n, `expected a 100x factor, off by ${drift}`);
  });

  it("reproduces the venue's own entry slippage", () => {
    // THE check that proves the field is read correctly. The fill printed at
    // $95.01 against a $95.5743 mark — 59 bps low, because a 7-lot sell walked
    // down the book. Marking it must therefore show ~59 bps of unrealized LOSS
    // on the notional, and it does. A misread field would not reproduce the
    // book's slippage to the basis point.
    const p = decodeTraderPosition(POSITION, 0);
    const equity = perpEquityUsdc(p, SOL_1e8, SOL_DECIMALS);
    const upnl = equity - p.quoteCollateralUsdc;
    assert.equal(upnl, -39_501n);

    const bps = Number(upnl * 10_000n) / Number(p.quoteEntryUsdc);
    assert.ok(bps > -60 && bps < -58, `expected ~-59 bps of notional, got ${bps.toFixed(1)}`);
  });

  it("nets to zero unrealized PnL when marked at its own fill price", () => {
    // Equity == collateral exactly at the entry price. This is the invariant
    // that makes the composition trustworthy: the position contributes nothing
    // until the market moves.
    const p = decodeTraderPosition(POSITION, 0);
    const fill1e8 = 9_501_000_000n; // $95.01, the price it actually filled at
    assert.equal(perpEquityUsdc(p, fill1e8, SOL_DECIMALS), p.quoteCollateralUsdc);
  });

  it("gains as SOL falls and loses as SOL rises", () => {
    const p = decodeTraderPosition(POSITION, 0);
    const at = (usd: number) => perpEquityUsdc(p, BigInt(Math.round(usd * 1e8)), SOL_DECIMALS);
    assert.ok(at(80) > at(95.01), "a short must gain as the mark falls");
    assert.ok(at(110) < at(95.01), "a short must lose as the mark rises");
    // 10% down on a $6.65 notional short is ~$0.665 of profit.
    assert.equal(at(85.509) - at(95.01), 665_070n);
  });

  it("reports a flat trader's equity as just its collateral", () => {
    const p = decodeTraderPosition(ENABLED, 0);
    assert.equal(perpEquityUsdc(p, SOL_1e8, SOL_DECIMALS), p.quoteCollateralUsdc);
  });
});
