/**
 * Which guards a deployed vault has switched on. A 0 must never read as fine: an
 * unconfigured vault would look like one somebody chose to leave open.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { auditSafetyBounds, type SafetyBoundsState } from "../../src/lib/policy.js";

/** What `initialize` actually leaves behind. */
const FRESH: SafetyBoundsState = {
  // The worst case: one key is both admin and keeper.
  admin: "AdminAdminAdminAdminAdminAdminAdminAdminAdm",
  authorizedKeeper: "AdminAdminAdminAdminAdminAdminAdminAdminAdm",
  minMarginBps: 0,
  hardMarginFloorBps: 0,
  deltaBandBps: 25,
  perpBaseLotLamports: 0n,
  maxRebalanceClipLots: 0n,
  maxPositionBaseLots: 0n,
  mintWindowSeconds: 0,
  mintLimitPerWindowUsdc: 0n,
  depositCapUsdc: 0n,
};

const CONFIGURED: SafetyBoundsState = {
  admin: "AdminAdminAdminAdminAdminAdminAdminAdminAdm",
  authorizedKeeper: "KeeperKeeperKeeperKeeperKeeperKeeperKeeperK",
  minMarginBps: 900,
  hardMarginFloorBps: 600,
  deltaBandBps: 25,
  perpBaseLotLamports: 1_000_000n,
  maxRebalanceClipLots: 500n,
  maxPositionBaseLots: 10_000n,
  mintWindowSeconds: 3_600,
  mintLimitPerWindowUsdc: 100_000_000_000n,
  depositCapUsdc: 500_000_000_000n,
};

const find = (s: SafetyBoundsState, guard: string) =>
  auditSafetyBounds(s).find((f) => f.guard === guard)!;

describe("safety bounds audit", () => {
  it("a freshly initialized vault is not clear to take money", () => {
    const f = auditSafetyBounds(FRESH);
    assert.ok(f.some((x) => x.level === "fail"), "a fresh vault must not pass");
  });

  it("a fully configured vault reports every guard armed", () => {
    assert.deepEqual(
      auditSafetyBounds(CONFIGURED).filter((f) => f.level !== "pass"),
      [],
    );
  });

  it("min_margin_bps = 0 fails, and says BOTH guards are gone", () => {
    const f = find({ ...CONFIGURED, minMarginBps: 0 }, "leverage floor");
    assert.equal(f.level, "fail");
    assert.match(f.detail, /open_position/);
    assert.match(f.detail, /clamp/);
  });

  it("reports the leverage a non-zero min_margin_bps actually permits", () => {
    // 900bp margin backs 9100bp of notional -> ~10.1x.
    assert.match(find({ ...CONFIGURED, minMarginBps: 900 }, "leverage floor").detail, /10\.1x/);
  });

  it("a live band with no clip or cap is a blocker", () => {
    const f = find({ ...CONFIGURED, maxRebalanceClipLots: 0n }, "rebalance bounds");
    assert.equal(f.level, "fail");
    assert.match(f.detail, /max_rebalance_clip_lots/);
  });

  it("a zero lot size means rebalancing is OFF, not unbounded", () => {
    // The program reverts RebalanceDisabled, so an unset clip cannot bite --
    // reporting this as an unbounded clip would be the wrong alarm.
    const f = find({ ...CONFIGURED, perpBaseLotLamports: 0n, maxRebalanceClipLots: 0n }, "rebalance bounds");
    assert.equal(f.level, "warn");
    assert.match(f.detail, /rebalancing is OFF/);
    assert.match(f.detail, /perp_base_lot_lamports/);
  });

  it("rebalancing off still warns about unbounded delta drift", () => {
    assert.match(find({ ...CONFIGURED, deltaBandBps: 0 }, "rebalance bounds").detail, /drifts/);
  });

  it("no margin floor warns that the keeper is the only defence", () => {
    const f = find({ ...CONFIGURED, hardMarginFloorBps: 0 }, "margin backstop");
    assert.equal(f.level, "warn");
    assert.match(f.detail, /keeper/);
  });

  it("a deposit cap softens a missing mint limit, but does not replace it", () => {
    const f = find({ ...CONFIGURED, mintWindowSeconds: 0, mintLimitPerWindowUsdc: 0n }, "mint rate limit");
    assert.equal(f.level, "warn");
    assert.match(f.detail, /bounds the RATE/);
  });

  it("no mint limit AND no deposit cap is a blocker, not a warning", () => {
    const f = find(
      { ...CONFIGURED, mintWindowSeconds: 0, mintLimitPerWindowUsdc: 0n, depositCapUsdc: 0n },
      "mint rate limit",
    );
    assert.equal(f.level, "fail");
  });

  it("a keeper that is also the admin is a blocker", () => {
    // The keeper key lives hot in a container; the admin key is meant to be
    // cold. Same key means whoever reaches the container holds admin.
    const f = find({ ...CONFIGURED, authorizedKeeper: CONFIGURED.admin }, "key separation");
    assert.equal(f.level, "fail");
    assert.match(f.detail, /update_params/);
  });

  it("distinct admin and keeper keys pass", () => {
    assert.equal(find(CONFIGURED, "key separation").level, "pass");
  });

  it("half a mint limit is no mint limit", () => {
    // A window with no amount, or an amount with no window, leaves the guard off.
    for (const half of [
      { mintWindowSeconds: 3_600, mintLimitPerWindowUsdc: 0n },
      { mintWindowSeconds: 0, mintLimitPerWindowUsdc: 100_000_000_000n },
    ]) {
      assert.notEqual(find({ ...CONFIGURED, ...half }, "mint rate limit").level, "pass");
    }
  });
});
