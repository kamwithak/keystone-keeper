/**
 * Keep the short matched to the jitoSOL.
 *
 * jitoSOL gains on SOL at the staking rate, about 1.35 bps a day, and that gain
 * is unhedged until the short grows to cover it. Selling it forward is what turns
 * a yield paid in SOL into one paid in dollars. At the default 25 bps band it
 * takes a small trade every two or three weeks.
 *
 * The keeper supplies no size: `rebalance_hedge` reads the balances, the
 * redemption rate and the Phoenix position, and works out the target itself.
 * `planRebalance` copies its checks so that a call is never wasted.
 */

import { PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import type { Action, Duty, TickCtx } from "../lib/duty.js";
import { planRebalance, recommendedClipLots } from "../lib/policy.js";
import { measureVenueCapacity, readTraderPosition } from "../lib/phoenix.js";
import { arenaMetas, balanceOf } from "../lib/position.js";
import { readFeed, JITOSOL_USD_FEED_ID, SOL_USD_FEED_ID } from "../lib/pyth.js";
import { alert, resolveAlert } from "../lib/alert.js";
import { gauge, log } from "../lib/obs.js";
import { getJitosolSolRatio } from "../lib/stake-pool.js";

export const rebalanceDuty: Duty = {
  name: "rebalance",
  writes: true,

  // Both interlocks: this trades on a venue. Inert while Parked — there is no
  // delta without a position.
  enabled: (ctx) =>
    ctx.env.perp && ctx.vault.mode === "Normal" && ctx.vault.deltaBandBps > 0,

  async plan(ctx: TickCtx): Promise<Action[]> {
    const v = ctx.vault;

    const phoenix = ctx.phoenix;
    if (!phoenix) {
      log.warn("rebalance skipped — Phoenix config unavailable this tick");
      return [];
    }
    if (v.perpBaseLotLamports <= 0n) {
      // Admin-set venue metadata. Without it the program cannot compute a
      // target, so it would reject the call — say why rather than retry forever.
      await alert({
        key: "rebalance-unconfigured",
        severity: "warn",
        message: "perp_base_lot_lamports is unset — rebalancing cannot run until admin sets it",
      });
      return [];
    }
    await resolveAlert("rebalance-unconfigured");

    // The oracles the PROGRAM will use. Checking them here turns a revert into a
    // skip — and note the TWO different bounds, which is easy to get wrong.
    //
    // The SOL feed only has to be fresh enough to VALUE the delta (3600s). But
    // `rebalance_hedge` also runs the depeg guard before it will re-hedge, and
    // that needs the jitoSOL mark inside the much tighter 300s depeg bound. A
    // duty that checked only the valuation bound would sail past this and get
    // `StaleOracle` from the program — which is exactly what it did on the fork
    // before this check existed.
    const sol = await readFeed(ctx.conn, v.solOracle, SOL_USD_FEED_ID, ctx.nowSec);
    if (!sol.freshForValuation) {
      log.warn("rebalance skipped — SOL oracle too stale to value the delta", {
        age_sec: sol.ageSeconds,
      });
      return [];
    }
    const jito = await readFeed(ctx.conn, v.jitosolOracle, JITOSOL_USD_FEED_ID, ctx.nowSec);
    if (!jito.freshForDepeg) {
      // Not an alert: the sponsored jitoSOL feed is legitimately outside this
      // bound for most of every hour. `oracle-refresh` is what closes it, and it
      // runs earlier in the tick.
      log.info("rebalance skipped — jitoSOL mark outside the depeg bound", {
        age_sec: jito.ageSeconds,
        bound_sec: 300,
      });
      return [];
    }

    const trader = (v.raw.phoenixTrader as PublicKey) ?? undefined;
    if (!trader) return [];
    const pos = await readTraderPosition(ctx.conn, trader, phoenix.meta.assetId);
    if (!pos) return [];

    const ratio = await getJitosolSolRatio(ctx.conn);
    if (!Number.isFinite(ratio) || ratio <= 1) {
      log.warn("rebalance skipped — jitoSOL/SOL redemption rate unreadable", { ratio });
      return [];
    }

    const jitosolNative = await balanceOf(ctx, ctx.vaultJitosolAta);

    const plan = planRebalance({
      jitosolNative,
      jitosolPerSol1e9: BigInt(Math.round(ratio * 1e9)),
      currentBaseLots: pos.baseLots,
      baseLotLamports: v.perpBaseLotLamports,
      solPrice1e8: sol.price1e8,
      effectiveNavUsdc: v.effectiveNavUsdc,
      deltaBandBps: v.deltaBandBps,
      maxClipLots: v.maxRebalanceClipLots,
      maxPositionBaseLots: v.maxPositionBaseLots,
      quoteCollateralUsdc: pos.quoteCollateralUsdc,
      minMarginBps: v.minMarginBps,
    });

    gauge("ksusd_delta_bps", Number(plan.observedBps));
    gauge("ksusd_hedge_target_lots", Number(plan.targetLots));

    if (plan.kind === "none") {
      // Not an error — most ticks land here, which is the band doing its job.
      log.debug("no rebalance", {
        reason: plan.reason,
        delta_bps: plan.observedBps.toString(),
        target_lots: plan.targetLots.toString(),
      });
      return [];
    }

    log.info("rebalance due", {
      target_lots: plan.targetLots.toString(),
      current_lots: plan.currentLots.toString(),
      order_lots: plan.orderLots.toString(),
      direction: plan.increase ? "sell (under-hedged)" : "buy back (over-hedged)",
      delta_bps: plan.observedBps.toString(),
      clipped: plan.clipped,
      collateral_capped: plan.collateralCapped,
    });

    // The keeper cannot set the clip — `update_params` is admin-gated — but it
    // can see the book and say when the configured value has stopped matching
    // it. An unset clip is the more dangerous case: it means one order may take
    // the whole correction through however thin the book happens to be.
    try {
      const venue = await measureVenueCapacity();
      const want = recommendedClipLots({
        dailyVolumeUsd: venue.dailyVolumeUsd,
        markPrice: venue.markPrice,
        baseLotLamports: v.perpBaseLotLamports,
      });
      gauge("ksusd_recommended_clip_lots", Number(want));
      if (v.maxRebalanceClipLots === 0n) {
        await alert({
          key: "clip-unset",
          severity: "warn",
          message:
            `max_rebalance_clip_lots is unset, so a rebalance may take the full correction in one ` +
            `order. Measured depth suggests ${want} lots.`,
        });
      } else if (want > 0n && v.maxRebalanceClipLots > want * 4n) {
        await alert({
          key: "clip-oversized",
          severity: "warn",
          message:
            `max_rebalance_clip_lots is ${v.maxRebalanceClipLots}, more than 4x what the book now ` +
            `supports (${want}).`,
        });
      } else {
        await resolveAlert("clip-unset");
        await resolveAlert("clip-oversized");
      }
    } catch (e: any) {
      // Venue depth is advisory here; failing to read it must not stop a
      // rebalance the program has already agreed is due.
      log.debug("clip check skipped — venue depth unreadable", { error: e?.message });
    }

    if (plan.collateralCapped) {
      // Not a clip problem — the position needs margin, and another rebalance
      // call will not help.
      await alert({
        key: "rebalance-collateral-capped",
        severity: "warn",
        message:
          `hedge is ${plan.observedBps}bps off target but posted collateral only carries ` +
          `${plan.currentLots + plan.orderLots} lots — add margin to close the rest`,
      });
    } else {
      await resolveAlert("rebalance-collateral-capped");
    }

    if (plan.clipped) {
      // A clip is correct behaviour, but a PERSISTENT clip means the correction
      // is bigger than one order may take — worth a human knowing.
      await alert({
        key: "rebalance-clipped",
        severity: "warn",
        message:
          `delta of ${plan.observedBps}bps needs ${plan.targetLots - plan.currentLots} lots but the ` +
          `clip allows ${plan.orderLots} — the book stays partly un-hedged until the next call`,
      });
    } else {
      await resolveAlert("rebalance-clipped");
    }

    const arenas = arenaMetas(phoenix);
    const ix = await (ctx.program.methods as any)
      .rebalanceHedge(arenas.length, new BN(0), new BN(0))
      .accounts({
        vault: v.address,
        vaultJitosolAccount: ctx.vaultJitosolAta,
        phoenixProgram: new PublicKey(phoenix.program),
        phoenixLogAuthority: new PublicKey(phoenix.logAuthority),
        phoenixGlobalConfig: v.raw.phoenixGlobalConfig as PublicKey,
        phoenixTrader: trader,
        phoenixMarket: v.raw.phoenixMarket as PublicKey,
        perpAssetMap: new PublicKey(phoenix.perpAssetMap),
        splineCollection: new PublicKey(phoenix.splineCollection),
        solOracle: v.solOracle,
        jitosolOracle: v.jitosolOracle,
        jitoStakePool: v.jitoStakePool,
        keeper: ctx.keeper.publicKey,
      })
      .remainingAccounts(arenas)
      .instruction();

    return [
      {
        label:
          `rebalance_hedge ${plan.increase ? "+" : "-"}${plan.orderLots} lots ` +
          `(${plan.currentLots} -> target ${plan.targetLots}, delta ${plan.observedBps}bps)`,
        // No compute-budget instruction here: `lib/tx.ts` prepends its own,
        // sized from the simulation, and a second one is a DuplicateInstruction
        // error rather than an override.
        ixs: [ix],
        meta: {
          target_lots: plan.targetLots.toString(),
          order_lots: plan.orderLots.toString(),
          delta_bps: plan.observedBps.toString(),
        },
      },
    ];
  },
};
