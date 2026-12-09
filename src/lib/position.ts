/**
 * Opening, adding to and closing the hedge. Plans only; `lib/duty.ts` sends.
 *
 * The order of the remaining accounts differs by instruction, and the wrong
 * order reverts opaquely inside the CPI:
 *   open_position                     [jupiter…, arenas…]
 *   close_position / emergency_close  [arenas…, jupiter…]
 */

import { PublicKey, type AccountMeta } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAccount } from "@solana/spl-token";
import BN from "bn.js";
import type { Action, TickCtx } from "./duty.js";
import { JITOSOL_MINT, JUPITER_V6, USDC_MINT, assembleVaultSwap, type VaultSwapRoute } from "./jupiter.js";
import { fmtUsdc as usd, log } from "./obs.js";
import { measureVenueCapacity, type PhoenixConfig } from "./phoenix.js";
import { hedgeLotsForSpot, planDeploy } from "./policy.js";
import { getJitosolSolRatio } from "./stake-pool.js";
import { spendableIdleFor } from "./vault.js";

/** A token balance, with a missing account read as zero. */
export async function balanceOf(ctx: TickCtx, ata: PublicKey): Promise<bigint> {
  return getAccount(ctx.conn, ata).then((a) => a.amount, () => 0n);
}

/** The accounts open, close and emergency_close share. */
export function perpAccounts(ctx: TickCtx, phoenix: PhoenixConfig) {
  const v = ctx.vault;
  const raw = v.raw;
  return {
    vault: v.address,
    vaultUsdcAccount: ctx.vaultUsdcAta,
    vaultJitosolAccount: ctx.vaultJitosolAta,
    vaultCanonicalAccount: raw.phoenixCanonicalAta as PublicKey,
    phoenixProgram: new PublicKey(phoenix.program),
    emberProgram: new PublicKey(phoenix.emberProgram),
    phoenixLogAuthority: new PublicKey(phoenix.logAuthority),
    phoenixGlobalConfig: raw.phoenixGlobalConfig as PublicKey,
    phoenixTrader: raw.phoenixTrader as PublicKey,
    phoenixMarket: raw.phoenixMarket as PublicKey,
    perpAssetMap: new PublicKey(phoenix.perpAssetMap),
    globalVault: new PublicKey(phoenix.globalVault),
    splineCollection: new PublicKey(phoenix.splineCollection),
    emberState: new PublicKey(phoenix.emberState),
    emberVault: new PublicKey(phoenix.emberVault),
    canonicalMint: new PublicKey(phoenix.canonicalMint),
    usdcMint: v.usdcMint,
    jupiterProgram: JUPITER_V6,
    solOracle: v.solOracle,
    jitosolOracle: v.jitosolOracle,
    jitoStakePool: v.jitoStakePool,
    keeper: ctx.keeper.publicKey,
    tokenProgram: TOKEN_PROGRAM_ID,
  };
}

export const arenaMetas = (phoenix: PhoenixConfig): AccountMeta[] =>
  phoenix.arenaAccounts.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true }));

/**
 * Everything `open_position.rs` checks before it will accept a transaction.
 *
 * Mirrored here so a revert is never how we discover a precondition. Returns a
 * reason string when the entry is not legal, or null when it is.
 */
function openBlockers(ctx: TickCtx, lots: bigint, amountUsdc: bigint, marginUsdc: bigint): string | null {
  const v = ctx.vault;
  if (v.paused) return "vault is paused";
  if (!v.oraclesInitialized) return "oracles are not initialized";
  if (!v.phoenixInitialized) return "Phoenix is not enabled on the vault";
  if (lots <= 0n) return "hedge sizes to zero lots";
  // Mirrors `Vault::short_within_size_cap`: when adding, the cap is on the total.
  const held = v.mode === "Normal" ? (v.positionBaseAmount < 0n ? -v.positionBaseAmount : v.positionBaseAmount) : 0n;
  if (v.maxPositionBaseLots > 0n && held + lots > v.maxPositionBaseLots) {
    return `hedge of ${held} + ${lots} lots exceeds max_position_base_lots ${v.maxPositionBaseLots}`;
  }
  if (marginUsdc > amountUsdc) return "margin exceeds the deployed amount";
  if (v.minMarginBps > 0) {
    const required = (amountUsdc * BigInt(v.minMarginBps) + 9_999n) / 10_000n;
    if (marginUsdc < required) return `margin ${marginUsdc} below the required ${required}`;
  }
  // An add changes no mode, so the program only applies dwell to an open from Idle.
  const dwell = ctx.nowSec - v.lastModeChangeTs;
  if (v.mode === "Idle" && dwell < v.minDwellSeconds) {
    return `min dwell not elapsed (${dwell}/${v.minDwellSeconds}s)`;
  }
  if (v.fundingSmoothLastTs === 0) return "funding EMA has never been seeded";
  const emaAge = ctx.nowSec - v.fundingSmoothLastTs;
  if (emaAge > v.fundingMaxStalenessSeconds) {
    return `funding EMA is ${emaAge}s stale (bound ${v.fundingMaxStalenessSeconds}s)`;
  }
  if (v.fundingAprSmoothedBps < v.fundingThresholdNormalBps) {
    return `funding EMA ${v.fundingAprSmoothedBps}bps is below the on-chain floor ${v.fundingThresholdNormalBps}bps`;
  }
  return null;
}

/** Deploy spendable USDC: buy jitoSOL, post margin, short the same SOL. */
export async function planOpen(ctx: TickCtx, phoenix: PhoenixConfig): Promise<Action[]> {
  const v = ctx.vault;

  const idleUsdc = await balanceOf(ctx, ctx.vaultUsdcAta);
  const spendable = spendableIdleFor(v, idleUsdc);

  // Venue capacity. Re-measured, never quoted: which limb binds has already
  // changed hands once, so `min(15% OI, 25% median daily volume)` is computed
  // fresh rather than read off a constant.
  let venueHedgeUsd: number | undefined;
  if (ctx.env.perpRespectVenueCap) {
    try {
      venueHedgeUsd = (await measureVenueCapacity()).hedgeUsd;
      // Capacity is a ceiling on the WHOLE short. When adding, what is already
      // on the venue has used part of it.
      if (v.mode === "Normal") {
        const held = v.positionBaseAmount < 0n ? -v.positionBaseAmount : v.positionBaseAmount;
        const heldUsd = (Number(held) * Number(v.perpBaseLotLamports)) / 1e9 * phoenix.meta.markPrice;
        venueHedgeUsd = Math.max(0, venueHedgeUsd - heldUsd);
      }
    } catch (e: any) {
      log.warn("venue capacity unreadable — not opening blind", { error: e?.message });
      return [];
    }
  }

  const plan = planDeploy({
    spendableIdleUsdc: spendable,
    marginFraction: ctx.env.marginFraction,
    minMarginBps: v.minMarginBps,
    minDeployUsdc: ctx.env.perpMinDeployUsdc,
    headroomBps: ctx.env.perpHeadroomBps,
    venueHedgeUsd,
  });
  if (plan.kind === "none") {
    log.info("open_position declined", { reason: plan.reason, spendable_usdc: usd(spendable) });
    return [];
  }

  // The spot leg first: the hedge is sized against what we ACTUALLY expect to
  // receive, not against the USDC spent, because jitoSOL is not 1:1 with SOL.
  const route = await assembleVaultSwap({
    conn: ctx.conn,
    vault: v.address,
    inputMint: USDC_MINT,
    outputMint: JITOSOL_MINT,
    amount: plan.swapUsdc,
    slippageBps: ctx.env.perpSlippageBps,
  });

  const ratio = await getJitosolSolRatio(ctx.conn);
  if (!Number.isFinite(ratio) || ratio <= 1) {
    log.warn("jitoSOL/SOL redemption rate unreadable — cannot size the hedge", { ratio });
    return [];
  }
  // The program sizes the short itself, from the jitoSOL the swap actually
  // delivers. This is the EXPECTED order — the quote's total target less what
  // is already short — and it sets the ceiling the program may not exceed.
  const heldJitosol = await balanceOf(ctx, ctx.vaultJitosolAta);
  const heldShort = v.mode === "Normal" && v.positionBaseAmount < 0n ? -v.positionBaseAmount : 0n;
  const targetTotal = hedgeLotsForSpot({
    jitosolNative: heldJitosol + route.quotedOut,
    jitosolPerSol1e9: BigInt(Math.round(ratio * 1e9)),
    baseLotsDecimals: phoenix.meta.baseLotsDecimals,
  });
  const lots = targetTotal > heldShort ? targetTotal - heldShort : 0n;
  // Headroom for a fill that beats the quote by up to the vault's slippage
  // band, so a better fill is hedged exactly rather than clipped. The program's
  // own post-fill check holds the total to the same band either way.
  const ceilingLots =
    lots === 0n ? 0n : lots + (targetTotal * BigInt(v.maxSwapSlippageBps) + 9_999n) / 10_000n + 1n;

  // The program checks the size cap against the ceiling, so the blockers do too.
  const blocker = openBlockers(ctx, ceilingLots, plan.amountUsdc, plan.marginUsdc);
  if (blocker) {
    log.info("open_position blocked by a precondition", { reason: blocker });
    return [];
  }

  const jup = route.metas;
  const arenas = arenaMetas(phoenix);
  const ix = await (ctx.program.methods as any)
    .openPosition(
      new BN(plan.amountUsdc.toString()),
      new BN(plan.marginUsdc.toString()),
      new BN(ceilingLots.toString()), // max_short_base_lots — the program sizes the order
      new BN(0), // min_base_lots_to_fill — the on-chain oracle floor is the real guard
      new BN(0), // min_quote_lots_to_fill
      new BN(route.minOut.toString()),
      route.data,
      jup.length,
      arenas.length,
    )
    .accounts(perpAccounts(ctx, phoenix))
    // open_position: [jupiter…, arenas…]
    .remainingAccounts([...jup, ...arenas])
    .instruction();

  return [
    {
      label:
        `${v.mode === "Normal" ? "add_to_position" : "open_position"} ${usd(plan.amountUsdc)} (margin ${usd(plan.marginUsdc)}, ` +
        `spot ${usd(plan.swapUsdc)} via ${route.labels.join("+")}, short ~${lots} lots, ≤ ${ceilingLots})`,
      ixs: [ix],
      lookupTables: route.lookupTables,
      meta: {
        amount_usdc: usd(plan.amountUsdc),
        margin_usdc: usd(plan.marginUsdc),
        short_lots: lots.toString(),
        quoted_jitosol: route.quotedOut.toString(),
      },
    },
  ];
}

/** Sell the whole spot leg. Null on a zero balance, where the program skips the swap. */
export async function sellSpotLeg(ctx: TickCtx): Promise<{ jitosol: bigint; route: VaultSwapRoute | null }> {
  const jitosol = await balanceOf(ctx, ctx.vaultJitosolAta);
  if (jitosol === 0n) return { jitosol, route: null };
  const route = await assembleVaultSwap({
    conn: ctx.conn,
    vault: ctx.vault.address,
    inputMint: JITOSOL_MINT,
    outputMint: USDC_MINT,
    amount: jitosol,
    slippageBps: ctx.env.perpSlippageBps,
  });
  return { jitosol, route };
}

/** Buy the short back, withdraw the margin and sell the spot leg. */
export async function planClose(ctx: TickCtx, phoenix: PhoenixConfig): Promise<Action[]> {
  const { jitosol, route } = await sellSpotLeg(ctx);

  const arenas = arenaMetas(phoenix);
  const jup = route?.metas ?? [];
  const ix = await (ctx.program.methods as any)
    .closePosition(
      arenas.length,
      new BN(0),
      new BN(0),
      new BN((route?.minOut ?? 0n).toString()),
      route?.data ?? Buffer.alloc(0),
    )
    .accounts({ ...perpAccounts(ctx, phoenix), withdrawQueue: new PublicKey(phoenix.withdrawQueue) })
    // close_position: [arenas…, jupiter…] — reversed relative to open.
    .remainingAccounts([...arenas, ...jup])
    .instruction();

  return [
    {
      label: `close_position (unwind ${jitosol} jitoSOL)`,
      ixs: [ix],
      lookupTables: route?.lookupTables,
      meta: { jitosol_native: jitosol.toString(), min_usdc_out: (route?.minOut ?? 0n).toString() },
    },
  ];
}
