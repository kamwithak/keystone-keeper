/**
 * Keep idle USDC at target: lend the surplus, unlend the shortfall.
 *
 *     target = instant buffer + withdrawal queue + margin need + float
 *
 * The instant buffer is the raw-USDC floor, not the whole liquidity buffer. The
 * rest of the buffer sits in Kamino, where it can be redeemed on demand and earns
 * the lending rate meanwhile. Both are measured on effective NAV, net of the queue
 * and accrued fees, as the program does.
 *
 * The queue and margin needs are part of the target, so this is the only duty that
 * moves money in or out of Kamino and no two duties can fight over it.
 */

import { getAccount } from "@solana/spl-token";
import type { Action, Duty, TickCtx } from "../lib/duty.js";
import { collateralForUsdc, lendIxs, unlendIxs, valueLent, collateralBalance } from "../lib/kamino.js";
import { deployPending } from "./regime.js";
import { planIdle, queueNeedUsdc } from "../lib/policy.js";
import { fetchPendingRequests } from "../lib/vault.js";
import { alert, resolveAlert } from "../lib/alert.js";
import { fmtUsdc, gauge, log } from "../lib/obs.js";
import { kaminoCtx } from "./harvest.js";

/**
 * Vault USDC balance. Throws on an RPC failure: read as zero, it would look like
 * an empty account and silently switch lending off.
 */
export async function readIdleUsdc(ctx: TickCtx): Promise<bigint> {
  try {
    return (await getAccount(ctx.conn, ctx.vaultUsdcAta)).amount;
  } catch (e: any) {
    if (String(e?.name ?? "").includes("TokenAccountNotFound")) return 0n;
    throw new Error(`could not read vault USDC account ${ctx.vaultUsdcAta.toBase58()}: ${e?.message}`);
  }
}

export const kaminoIdleDuty: Duty = {
  name: "kamino-idle",
  writes: true,

  enabled: (ctx) => ctx.vault.kaminoLendingInitialized,

  async plan(ctx: TickCtx): Promise<Action[]> {
    const v = ctx.vault;
    const kctx = kaminoCtx(ctx);

    const idle = await readIdleUsdc(ctx);
    gauge("ksusd_idle_usdc", Number(idle) / 1e6);

    // Every pending request, not just this tick's batch — the target must
    // cover the whole queue or we'd unlend in dribs.
    const pending = await fetchPendingRequests(
      ctx.program,
      ctx.programId,
      v,
      Number(v.pendingQueueCount) || 0,
    );
    const queueNeed = queueNeedUsdc(pending, v.sharePrice1e9);

    // Only price the lent position when we might need to touch it.
    const lentCollateral = await collateralBalance(ctx.conn, kctx);
    const lent =
      lentCollateral > 0n
        ? await valueLent(ctx.conn, kctx, ctx.keeper)
        : { collateral: 0n, valueUsdc: 0n, basisUsdc: 0n, unrecognizedUsdc: 0n };

    // Do not lend while a deploy is imminent. This duty runs BEFORE regime and
    // lends idle down to the instant-buffer target — the exact limb
    // `spendable_idle_usdc` binds on — so after it runs spendable is zero and
    // `open_position` cannot be funded at ANY vault size. Left alone, the vault
    // would deposit, lend, earn the Kamino rate, log success every tick, and
    // never hedge.
    // A drain ignores this hold. It is an operator unwinding toward wind-down,
    // so waiting on a deploy that is never coming would block it indefinitely —
    // and the hold exists to protect lending, which a drain never does.
    if (!ctx.env.drainLending && deployPending(ctx, idle)) {
      log.info("holding idle for a pending deploy", {
        idle_usdc: fmtUsdc(idle),
        note: "regime will deploy this idle this tick; lending it first would zero out spendable",
      });
      return [];
    }

    const plan = planIdle({
      idleUsdc: idle,
      bufferTargetUsdc: v.instantBufferTarget,
      queueNeedUsdc: queueNeed,
      marginNeedUsdc: ctx.marginNeedUsdc ?? 0n,
      // Keep the accrued perf fee liquid so an admin collect_fees never needs
      // an emergency unlend first.
      opsFloatUsdc: v.pendingPerfFeesUsdc,
      lentValueUsdc: lent.valueUsdc,
      lentCollateral: lent.collateral,
      minLendUsdc: ctx.env.lendMinUsdc,
      deadbandUsdc: ctx.env.idleDeadbandUsdc,
      drain: ctx.env.drainLending,
    });

    log.info("idle balance", {
      idle_usdc: fmtUsdc(idle),
      desired_usdc: fmtUsdc(plan.desiredIdleUsdc),
      buffer_target_usdc: fmtUsdc(v.instantBufferTarget),
      queue_need_usdc: fmtUsdc(queueNeed),
      lent_value_usdc: fmtUsdc(lent.valueUsdc),
      action: plan.kind,
    });

    if (plan.kind === "none") return [];

    if (plan.kind === "lend") {
      // Mirror the on-chain guard (lend_idle_usdc.rs: amount <= idle − buffer)
      // so we never spend a fee on a certain revert.
      const headroom = idle > v.instantBufferTarget ? idle - v.instantBufferTarget : 0n;
      const amount = plan.usdcAmount < headroom ? plan.usdcAmount : headroom;
      if (amount < ctx.env.lendMinUsdc) return [];

      return [
        {
          label: `lend_idle_usdc ${fmtUsdc(amount)}`,
          ixs: await lendIxs(kctx, amount),
          meta: { amount_usdc: fmtUsdc(amount) },
        },
      ];
    }

    // unlend
    if (plan.shortfallUsdc > 0n) {
      // Even redeeming everything can't cover the target. The reserve fund is
      // admin-gated (pay_from_reserve) and is not shareholder money, so the
      // keeper must not self-serve — surface it instead.
      await alert({
        key: "queue-underfunded",
        severity: "page",
        message:
          `withdrawal queue cannot be funded: short ${fmtUsdc(plan.shortfallUsdc)} USDC ` +
          "even after redeeming the entire Kamino position",
        fields: {
          idle_usdc: fmtUsdc(idle),
          lent_value_usdc: fmtUsdc(lent.valueUsdc),
          queue_need_usdc: fmtUsdc(queueNeed),
          shortfall_usdc: fmtUsdc(plan.shortfallUsdc),
          mode: v.mode,
        },
      });
    } else {
      await resolveAlert("queue-underfunded");
    }

    if (lent.collateral === 0n) return [];

    const collateral = plan.full
      ? lent.collateral
      : collateralForUsdc(plan.wantUsdc, lent, ctx.env.unlendOvershootBps);
    if (collateral === 0n) return [];

    const isFull = collateral >= lent.collateral;
    const principal = lent.basisUsdc;
    const interest = lent.unrecognizedUsdc;
    const lastAt = ctx.state.lastHarvestAt();
    const heldSec = lastAt === undefined ? ctx.env.harvestMaxIntervalSec : ctx.nowSec - lastAt;

    return [
      {
        label:
          `unlend_usdc ${collateral} cTokens (~${fmtUsdc(plan.wantUsdc)} USDC needed)` +
          (isFull ? " [full — also recognizes interest]" : ""),
        ixs: await unlendIxs(kctx, collateral),
        meta: {
          collateral: collateral.toString(),
          want_usdc: fmtUsdc(plan.wantUsdc),
          full: isFull,
        },
        onConfirmed: () => {
          // A full redemption drives basis to zero, so it IS a harvest —
          // record it so the cadence and realized-APY estimate stay accurate.
          if (isFull && interest > 0n) ctx.state.noteHarvest(principal, interest, heldSec);
        },
      },
    ];
  },
};
