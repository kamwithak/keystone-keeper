/**
 * Keep the Phoenix short solvent.
 *
 * THE FAILURE THIS DEFENDS AGAINST
 * The book is delta-neutral, but the two legs live in different places: the
 * jitoSOL spot leg is in the vault, the margin is on Phoenix. Phoenix can only
 * see its own side. On a rally the short's loss eats margin while the exactly
 * offsetting jitoSOL gain sits somewhere Phoenix cannot count — so a position
 * that is economically fine gets liquidated, crystallising a real loss on a
 * hedged book.
 *
 * `emergency_close` does NOT cover this. It triggers on NAV drawdown, and NAV
 * doesn't fall in a hedged rally — the vault reads healthy right up to
 * liquidation. This duty is the only thing watching.
 *
 * Measured on 730 days of SOL, a 10x short sits inside a liquidating intraday
 * move on ~139 of them. A static margin buffer is not a defence at that
 * frequency; the keeper has to be able to act, which is what `add_margin` is
 * for.
 *
 * Runs immediately after `settle` — solvency outranks yield. Inert while
 * Parked, so it costs nothing until the perp leg is live.
 */

import { PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import BN from "bn.js";
import type { Action, Duty, TickCtx } from "../lib/duty.js";
import { phoenixGet, type PhoenixConfig } from "../lib/phoenix.js";
import { distanceToLiquidation, planMarginSource, planMarginTopUp } from "../lib/policy.js";
import { spendableIdleFor } from "../lib/vault.js";
import { alert, resolveAlert } from "../lib/alert.js";
import { fmtUsdc, gauge, log } from "../lib/obs.js";

/** Phoenix quote lots are USDC base units (6dp) for this market. */
interface MarginTotals {
  effectiveCollateralQuoteLots?: string;
  maintenanceMarginQuoteLots?: string;
  unrealizedPnlQuoteLots?: string;
  portfolioValueQuoteLots?: string;
}

export interface MarginHealth {
  effectiveCollateralUsdc: bigint;
  maintenanceMarginUsdc: bigint;
  unrealizedPnlUsdc: bigint;
}

const big = (s: string | undefined): bigint => {
  if (s === undefined) return 0n;
  // Values arrive as decimal strings; truncate any fractional part.
  const [whole] = s.split(".");
  try {
    return BigInt(whole);
  } catch {
    return 0n;
  }
};

/**
 * Read margin health from Phoenix's REST view.
 *
 * Returns null when the venue can't be read or the shape isn't what we expect —
 * the caller treats that as "don't act, but alert". Deliberately defensive:
 * our trader doesn't exist yet, so this response shape has NOT been observed
 * live and must be confirmed the first time a trader is registered.
 */
export async function readMarginHealth(authority: PublicKey): Promise<MarginHealth | null> {
  try {
    const body = await phoenixGet<{
      margin?: MarginTotals;
      subaccounts?: Array<{ margin?: MarginTotals }>;
    }>(`/v1/trader/state/${authority.toBase58()}`, 8_000);
    const m = body.margin ?? body.subaccounts?.[0]?.margin;
    if (!m?.maintenanceMarginQuoteLots || !m?.effectiveCollateralQuoteLots) return null;
    return {
      effectiveCollateralUsdc: big(m.effectiveCollateralQuoteLots),
      maintenanceMarginUsdc: big(m.maintenanceMarginQuoteLots),
      unrealizedPnlUsdc: big(m.unrealizedPnlQuoteLots),
    };
  } catch {
    return null;
  }
}

/** Accounts for add_margin, sourced from vault state. */
function marginAccounts(ctx: TickCtx, phoenix: PhoenixConfig) {
  const v = ctx.vault;
  const raw = v.raw;
  return {
    vault: v.address,
    vaultUsdcAccount: ctx.vaultUsdcAta,
    vaultCanonicalAccount: raw.phoenixCanonicalAta as PublicKey,
    emberProgram: new PublicKey(phoenix.emberProgram),
    emberState: new PublicKey(phoenix.emberState),
    emberVault: new PublicKey(phoenix.emberVault),
    canonicalMint: raw.canonicalMint as PublicKey,
    usdcMint: v.usdcMint,
    phoenixProgram: new PublicKey(phoenix.program),
    phoenixLogAuthority: new PublicKey(phoenix.logAuthority),
    phoenixGlobalConfig: raw.phoenixGlobalConfig as PublicKey,
    phoenixTrader: raw.phoenixTrader as PublicKey,
    globalVault: new PublicKey(phoenix.globalVault),
    phoenixMarket: raw.phoenixMarket as PublicKey,
    splineCollection: new PublicKey(phoenix.splineCollection),
    keeper: ctx.keeper.publicKey,
    tokenProgram: TOKEN_PROGRAM_ID,
  };
}

export const marginHealthDuty: Duty = {
  name: "margin-health",
  writes: true,
  critical: false,

  // Inert while Parked — there is no position to defend.
  enabled: (ctx) => ctx.vault.mode === "Normal",

  async plan(ctx: TickCtx): Promise<Action[]> {
    const v = ctx.vault;

    const phoenix = ctx.phoenix;
    if (!phoenix) {
      // A live position we cannot even address is a page, not a silent skip.
      await alert({
        key: "margin-health-unreadable",
        severity: "page",
        message: "Phoenix accounts unavailable while a position is open — cannot defend margin",
      });
      return [];
    }

    const health = await readMarginHealth(v.phoenixTraderAuthority ?? v.address);
    if (!health) {
      // Blind on a live position is itself the alert condition.
      await alert({
        key: "margin-health-unreadable",
        severity: "page",
        message: "cannot read Phoenix margin health while a position is open — flying blind",
        fields: { trader: (v.raw.phoenixTrader as PublicKey)?.toBase58?.() },
      });
      return [];
    }
    await resolveAlert("margin-health-unreadable");

    // Notional ~ the spot leg: deployed capital less the margin sitting idle at
    // the venue. Used only to express the cushion as a price move.
    const deployed = v.effectiveNavUsdc;
    const notional = deployed > v.usdcMarginPosted ? deployed - v.usdcMarginPosted : 0n;
    const distance = distanceToLiquidation({
      effectiveCollateralUsdc: health.effectiveCollateralUsdc,
      maintenanceMarginUsdc: health.maintenanceMarginUsdc,
      notionalUsdc: notional,
    });

    const plan = planMarginTopUp({
      effectiveCollateralUsdc: health.effectiveCollateralUsdc,
      maintenanceMarginUsdc: health.maintenanceMarginUsdc,
      postedMarginUsdc: v.usdcMarginPosted,
      idleUsdc: await readIdle(ctx),
      // The INSTANT tranche, not the whole liquidity buffer. `lend_idle_usdc`
      // draws idle down to the instant floor by design — the rest of the buffer
      // lives in cTokens that redeem on demand — so clamping against the wider
      // target meant idle was structurally below it and a top-up could never be
      // funded at any vault size.
      bufferTargetUsdc: v.instantBufferTarget,
      effectiveNavUsdc: v.effectiveNavUsdc,
      deployedUsdc: deployed,
      minMarginBps: v.minMarginBps,
      minActionUsdc: ctx.env.marginMinActionUsdc,
    });

    // Hand an unfundable shortfall to the Kamino planner: it runs later in the
    // tick and can unlend the difference, so the next tick's top-up has funds.
    if (plan.kind === "none" && plan.shortfallUsdc && plan.shortfallUsdc > 0n) {
      ctx.marginNeedUsdc = plan.shortfallUsdc;
      log.warn("margin top-up unfunded — asking for an unlend", {
        shortfall_usdc: fmtUsdc(plan.shortfallUsdc),
        reason: plan.reason,
      });
    }

    gauge("ksusd_margin_health", plan.health);
    gauge("ksusd_margin_distance_to_liq_pct", distance * 100);
    gauge("ksusd_margin_posted_usdc", Number(v.usdcMarginPosted) / 1e6);

    log.info("margin health", {
      health: plan.health.toFixed(2),
      distance_to_liq_pct: (distance * 100).toFixed(2),
      collateral_usdc: fmtUsdc(health.effectiveCollateralUsdc),
      maintenance_usdc: fmtUsdc(health.maintenanceMarginUsdc),
      action: plan.kind,
    });

    // ── Alert tiers ──
    if (plan.health < 1.2) {
      await alert({
        key: "margin-critical",
        severity: "page",
        message:
          `margin health ${plan.health.toFixed(2)} — liquidation is ~${(distance * 100).toFixed(1)}% away. ` +
          "A top-up may not land in time; consider close_position.",
        fields: { health: plan.health, distance_pct: distance * 100 },
      });
    } else if (plan.health < 1.5) {
      await alert({
        key: "margin-low",
        severity: "page",
        message: `margin health ${plan.health.toFixed(2)} — topping up`,
        fields: { health: plan.health, distance_pct: distance * 100 },
      });
    } else if (plan.health < 2.5) {
      await alert({
        key: "margin-low",
        severity: "warn",
        message: `margin health ${plan.health.toFixed(2)} — topping up`,
        fields: { health: plan.health, distance_pct: distance * 100 },
      });
    } else {
      await resolveAlert("margin-low");
      await resolveAlert("margin-critical");
    }

    if (plan.kind === "none") {
      if (plan.reason.includes("no headroom")) {
        // Wanted to defend and couldn't — the worst quiet failure here.
        await alert({
          key: "margin-no-headroom",
          severity: "page",
          message:
            "margin top-up is needed but blocked by the liquidity buffer or the margin ceiling",
          fields: { health: plan.health, posted_usdc: fmtUsdc(v.usdcMarginPosted) },
        });
      }
      return [];
    }
    await resolveAlert("margin-no-headroom");

    // The program has no way to withdraw margin from a live position, so a surplus
    // is reported, not acted on. Closing returns it, and the next mode switch does
    // that anyway. A warning rather than a page: it costs yield, not safety.
    if (plan.kind === "surplus") {
      await alert({
        key: "margin-surplus",
        severity: "warn",
        message:
          `margin health ${plan.health.toFixed(2)} — ${fmtUsdc(plan.usdcAmount)} of posted margin is ` +
          "surplus and earning 0%. remove_margin is not in v1; it clears on the next " +
          "close_position, or close early if the drag is worth the round trip.",
        fields: { health: plan.health, surplus_usdc: fmtUsdc(plan.usdcAmount) },
      });
      return [];
    }
    await resolveAlert("margin-surplus");

    if (!ctx.env.autoMargin) {
      log.warn("margin top-up needed but KEEPER_AUTO_MARGIN is off — not acting", {
        amount_usdc: fmtUsdc(plan.usdcAmount),
      });
      return [];
    }

    // ── Where the money comes from ───────────────────────────────────────────
    //
    // `planMarginTopUp` already clamped the amount to what idle USDC allows, so
    // reaching here with a shortfall means the cheap sources are thin. Say which
    // step the waterfall lands on: idle is free, unlending costs a CPI and some
    // yield, and de-levering permanently shrinks the strategy.
    //
    // The third step is the one that matters. Margin runs short in a RALLY, so
    // the naive fix — sell jitoSOL — would shrink the long leg while the short
    // stays whole, leaving the vault net short into a rising market.
    // `reduce_position` moves BOTH legs, which is why it is the only acceptable
    // source once the liquid ones are gone.
    const source = planMarginSource({
      neededUsdc: plan.shortfallUsdc,
      spendableIdleUsdc: spendableIdleFor(v, await readIdle(ctx)),
      lentUsdc: v.usdcLentKamino,
      currentBaseLots: v.positionBaseAmount,
    });
    if (source.kind === "unlend") {
      // `kamino-idle` owns the unlend instruction; surface the need and let it
      // run rather than duplicating that CPI here.
      log.info("margin top-up needs a Kamino recall first", {
        recall_usdc: fmtUsdc(source.usdcAmount),
      });
    } else if (source.kind === "delever") {
      await alert({
        key: "margin-delever-needed",
        severity: "page",
        message:
          `margin needs ${fmtUsdc(plan.shortfallUsdc)} and both liquid sources are exhausted — ` +
          `de-levering ${source.lots} lots (${Number(source.fractionBps) / 100}% of the position) ` +
          "is the only remaining source. Run reduce_position(Margin).",
        fields: { lots: source.lots.toString(), health: plan.health },
      });
      // Deliberately NOT auto-dispatched: `reduce_position` realises slippage on
      // both legs and permanently shrinks the strategy. It is also permissionless
      // below `hard_margin_floor_bps`, so the vault is not defenceless if nobody
      // is watching — this alert is for the case where it has not got that bad.
      return [];
    } else if (source.kind === "none") {
      await alert({
        key: "margin-no-source",
        severity: "page",
        message: `margin top-up of ${fmtUsdc(plan.shortfallUsdc)} has no available source: ${source.reason}`,
      });
      return [];
    }

    const accounts = marginAccounts(ctx, phoenix);
    const arenas = phoenix.arenaAccounts;
    const amount = new BN(plan.usdcAmount.toString());

    const ix = await (ctx.program.methods as any)
      .addMargin(amount, arenas.length)
      .accounts(accounts)
      .remainingAccounts(arenas.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })))
      .instruction();
    return [
      {
        label: `add_margin ${fmtUsdc(plan.usdcAmount)} (health ${plan.health.toFixed(2)})`,
        ixs: [ix],
        meta: { health: plan.health, amount_usdc: fmtUsdc(plan.usdcAmount) },
      },
    ];
  },
};

async function readIdle(ctx: TickCtx): Promise<bigint> {
  const { getAccount } = await import("@solana/spl-token");
  try {
    return (await getAccount(ctx.conn, ctx.vaultUsdcAta)).amount;
  } catch {
    return 0n;
  }
}
