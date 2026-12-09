/**
 * Idle balancing + harvest triggering.
 *
 * The oscillation test is the important one: `planIdle` is called every tick,
 * so a target with no deadband would lend the surplus, then unlend it back,
 * forever — paying Kamino rounding and priority fees each way.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { harvestDue, planIdle, type IdlePlanInputs } from "../../src/lib/policy.js";

const usd = (n: number): bigint => BigInt(Math.round(n * 1e6));

const BASE: IdlePlanInputs = {
  idleUsdc: usd(1_000),
  bufferTargetUsdc: usd(1_000),
  queueNeedUsdc: 0n,
  marginNeedUsdc: 0n,
  opsFloatUsdc: 0n,
  lentValueUsdc: usd(9_000),
  lentCollateral: 9_000_000_000n,
  minLendUsdc: usd(50),
  deadbandUsdc: usd(5),
};

describe("planIdle", () => {
  it("does nothing when idle is already at target", () => {
    const p = planIdle(BASE);
    assert.equal(p.kind, "none");
    assert.equal(p.desiredIdleUsdc, usd(1_000));
  });

  it("unlends to fund a margin top-up rather than leaving it stranded", () => {
    // The failure this replaces: margin is funded from idle, and this planner
    // drives idle to the instant tranche every tick, so a defensive top-up
    // found $0 available at every vault size while the money sat in cTokens
    // with nothing asking for it back. `KEEPER_AUTO_MARGIN` — the first line of
    // defence before the permissionless `reduce_position` — could never fire.
    const p = planIdle({ ...BASE, marginNeedUsdc: usd(400) });
    assert.equal(p.kind, "unlend");
    assert.equal(p.desiredIdleUsdc, usd(1_400), "margin need must raise the idle target");
    if (p.kind === "unlend") assert.equal(p.wantUsdc, usd(400));
  });

  it("still lends when no margin is owed, so the need is not a permanent floor", () => {
    const p = planIdle({ ...BASE, idleUsdc: usd(1_500), marginNeedUsdc: 0n });
    assert.equal(p.kind, "lend");
  });

  it("lends the surplus above target", () => {
    const p = planIdle({ ...BASE, idleUsdc: usd(1_500) });
    assert.equal(p.kind, "lend");
    if (p.kind !== "lend") return;
    assert.equal(p.usdcAmount, usd(500));
  });

  it("does not lend a surplus below the minimum", () => {
    const p = planIdle({ ...BASE, idleUsdc: usd(1_020) }); // $20 surplus, min $50
    assert.equal(p.kind, "none");
  });

  it("unlends to cover a shortfall", () => {
    const p = planIdle({ ...BASE, idleUsdc: usd(200) });
    assert.equal(p.kind, "unlend");
    if (p.kind !== "unlend") return;
    assert.equal(p.wantUsdc, usd(800));
    assert.equal(p.full, false);
    assert.equal(p.shortfallUsdc, 0n);
  });

  it("folds the withdrawal queue into the target", () => {
    const p = planIdle({ ...BASE, queueNeedUsdc: usd(2_000) });
    assert.equal(p.desiredIdleUsdc, usd(3_000));
    assert.equal(p.kind, "unlend");
    if (p.kind !== "unlend") return;
    assert.equal(p.wantUsdc, usd(2_000));
  });

  it("reserves the accrued perf fee as ops float", () => {
    // collect_fees requires idle >= pending_perf_fees, so it must stay liquid.
    const p = planIdle({ ...BASE, opsFloatUsdc: usd(300) });
    assert.equal(p.desiredIdleUsdc, usd(1_300));
  });

  it("redeems everything when the shortfall is most of the position", () => {
    // 96% of the lent value — take it all rather than leave dust.
    const p = planIdle({ ...BASE, idleUsdc: 0n, bufferTargetUsdc: usd(8_650) });
    assert.equal(p.kind, "unlend");
    if (p.kind !== "unlend") return;
    assert.equal(p.full, true, "near-total redemption should be a full unlend");
  });

  it("flags a shortfall that even a full redemption cannot cover", () => {
    const p = planIdle({ ...BASE, idleUsdc: 0n, queueNeedUsdc: usd(20_000), bufferTargetUsdc: 0n });
    assert.equal(p.kind, "unlend");
    if (p.kind !== "unlend") return;
    assert.equal(p.full, true);
    assert.equal(p.shortfallUsdc, usd(11_000)); // 20k needed - 9k available
  });

  it("does not oscillate: lend then re-plan is stable", () => {
    let idle = usd(5_000);
    let lent = usd(5_000);
    const inputs = { ...BASE, bufferTargetUsdc: usd(1_000), lentValueUsdc: lent };

    const actions: string[] = [];
    for (let tick = 0; tick < 10; tick++) {
      const p = planIdle({ ...inputs, idleUsdc: idle, lentValueUsdc: lent });
      actions.push(p.kind);
      if (p.kind === "lend") {
        idle -= p.usdcAmount;
        lent += p.usdcAmount;
      } else if (p.kind === "unlend") {
        const got = p.wantUsdc;
        idle += got;
        lent -= got;
      }
    }
    // First tick lends the surplus; every tick after must be a no-op.
    assert.equal(actions[0], "lend");
    assert.deepEqual(
      actions.slice(1),
      Array(9).fill("none"),
      `expected stability after the first lend, got ${actions.join(",")}`,
    );
  });

  it("never plans a lend that would breach the on-chain buffer guard", () => {
    // lend_idle_usdc.rs requires usdc_amount <= idle - buffer_target.
    for (let i = 0; i < 500; i++) {
      const idleUsdc = usd(Math.random() * 50_000);
      const bufferTargetUsdc = usd(Math.random() * 20_000);
      const queueNeedUsdc = usd(Math.random() * 10_000);
      const opsFloatUsdc = usd(Math.random() * 1_000);

      const p = planIdle({ ...BASE, idleUsdc, bufferTargetUsdc, queueNeedUsdc, opsFloatUsdc });
      if (p.kind !== "lend") continue;

      const headroom = idleUsdc > bufferTargetUsdc ? idleUsdc - bufferTargetUsdc : 0n;
      assert.ok(
        p.usdcAmount <= headroom,
        `planned lend ${p.usdcAmount} exceeds on-chain headroom ${headroom}`,
      );
    }
  });
});

describe("planIdle drain", () => {
  // `init_wind_down` refuses while anything is lent, and both unlend
  // instructions are keeper-only — so if the keeper could not be told to empty
  // the position, WindDown would be unreachable with lending on, and entering
  // it another way would strand the lent basis with no key able to recover it.
  it("redeems the whole position regardless of every target", () => {
    const p = planIdle({ ...BASE, drain: true, idleUsdc: 0n, bufferTargetUsdc: usd(50_000) });
    assert.equal(p.kind, "unlend");
    if (p.kind !== "unlend") return;
    assert.equal(p.full, true, "a drain must redeem everything, not a slice");
    assert.equal(p.wantUsdc, BASE.lentValueUsdc);
    assert.equal(p.shortfallUsdc, 0n, "a drain has no target to fall short of");
  });

  it("never lends, however large the surplus", () => {
    const p = planIdle({ ...BASE, drain: true, idleUsdc: usd(500_000), lentCollateral: 0n, lentValueUsdc: 0n });
    assert.equal(p.kind, "none");
  });

  it("is finished once nothing is lent", () => {
    const p = planIdle({ ...BASE, drain: true, lentCollateral: 0n, lentValueUsdc: 0n });
    assert.equal(p.kind, "none", "an empty position must not keep planning unlends");
  });
});

describe("harvestDue", () => {
  const H = {
    effectiveNavUsdc: usd(1_000_000),
    minUsdc: usd(5),
    minBps: 1, // 1bp of $1M = $100
    maxIntervalSec: 86_400,
    nowSec: 1_000_000,
  };

  it("does not fire on dust", () => {
    assert.equal(harvestDue({ ...H, unrecognizedUsdc: usd(1), lastHarvestAt: H.nowSec - 60 }), false);
  });

  it("fires once interest clears the bps floor", () => {
    assert.equal(harvestDue({ ...H, unrecognizedUsdc: usd(100), lastHarvestAt: H.nowSec - 60 }), true);
  });

  it("uses the absolute floor when NAV is small", () => {
    // 1bp of $1,000 is $0.10, so the $5 absolute floor should dominate.
    const small = { ...H, effectiveNavUsdc: usd(1_000) };
    assert.equal(harvestDue({ ...small, unrecognizedUsdc: usd(1), lastHarvestAt: H.nowSec - 60 }), false);
    assert.equal(harvestDue({ ...small, unrecognizedUsdc: usd(5), lastHarvestAt: H.nowSec - 60 }), true);
  });

  it("fires on the time backstop even for a small amount", () => {
    assert.equal(
      harvestDue({ ...H, unrecognizedUsdc: usd(1), lastHarvestAt: H.nowSec - 90_000 }),
      true,
    );
  });

  it("never fires with zero unrecognized interest", () => {
    assert.equal(harvestDue({ ...H, unrecognizedUsdc: 0n, lastHarvestAt: H.nowSec - 90_000 }), false);
  });
});
