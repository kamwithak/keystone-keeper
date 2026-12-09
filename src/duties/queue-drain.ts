/**
 * Drain the withdrawal queue, oldest first.
 *
 * Two accounts come from the request rather than from the caller, and the program
 * pins both: the USDC goes to `withdrawal_request.user_usdc_account`, and the rent
 * goes back to `withdrawal_request.user`, not to whoever cranks it.
 *
 * The next request to pay is `queue_processed_through` itself, not the one after.
 *
 * Finding the money is `kamino-idle`'s job.
 */

import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import type { Action, Duty, TickCtx } from "../lib/duty.js";
import { fetchPendingRequests } from "../lib/vault.js";
import { planQueueDrain } from "../lib/policy.js";
import { alert, resolveAlert } from "../lib/alert.js";
import { fmtUsdc, gauge, log } from "../lib/obs.js";
import { readIdleUsdc } from "./kamino-idle.js";

export const queueDrainDuty: Duty = {
  name: "queue-drain",
  writes: true,

  enabled: (ctx) => ctx.vault.pendingQueueCount > 0n,

  async plan(ctx: TickCtx): Promise<Action[]> {
    const v = ctx.vault;

    // `process_withdrawal` calls require_not_paused. Nothing we can do but
    // surface it — users' funds are stuck until an admin unpauses.
    if (v.paused) {
      await alert({
        key: "queue-frozen-paused",
        severity: "page",
        message: `withdrawal queue frozen: vault is paused with ${v.pendingQueueCount} request(s) waiting`,
        fields: { pending: Number(v.pendingQueueCount) },
      });
      return [];
    }
    await resolveAlert("queue-frozen-paused");

    const requests = await fetchPendingRequests(ctx.program, ctx.programId, v, ctx.env.queueMaxPerTick);
    if (requests.length === 0) return [];

    const oldestAge = ctx.nowSec - requests[0].requestedTs;
    gauge("ksusd_queue_oldest_age_seconds", oldestAge);
    if (oldestAge > ctx.env.queueSlaSec) {
      await alert({
        key: "queue-sla-breach",
        severity: "page",
        message: `head withdrawal request has been waiting ${Math.round(oldestAge / 60)} min`,
        fields: { request_id: Number(requests[0].requestId), age_sec: oldestAge },
      });
    } else {
      await resolveAlert("queue-sla-breach");
    }

    const idle = await readIdleUsdc(ctx);
    const plan = planQueueDrain({
      requests,
      idleUsdc: idle,
      price1e9: v.sharePrice1e9,
      maxPerTick: ctx.env.queueMaxPerTick,
    });

    if (plan.blockedBy) {
      log.info("queue head not yet fundable — kamino-idle will unlend to cover", {
        request_id: Number((plan.blockedBy.request as any).requestId),
        payable_usdc: fmtUsdc(plan.blockedBy.payableUsdc),
        idle_usdc: fmtUsdc(plan.remainingIdle),
      });
    }

    const actions: Action[] = [];
    for (const { request, payableUsdc } of plan.drain) {
      const ix = await (ctx.program.methods as any)
        .processWithdrawal()
        .accountsStrict({
          vault: v.address,
          withdrawalRequest: request.address,
          vaultUsdcAccount: ctx.vaultUsdcAta,
          // Both pinned by the program to the request record — never derived.
          userUsdcAccount: request.userUsdcAccount,
          recipientForRent: request.user,
          cranker: ctx.keeper.publicKey,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .instruction();

      actions.push({
        label: `process_withdrawal #${request.requestId} → ${fmtUsdc(payableUsdc)} USDC`,
        ixs: [ix],
        meta: {
          request_id: Number(request.requestId),
          user: request.user.toBase58(),
          payable_usdc: fmtUsdc(payableUsdc),
          owed_usdc: fmtUsdc(request.usdcOwed),
        },
      });
    }
    return actions;
  },
};
