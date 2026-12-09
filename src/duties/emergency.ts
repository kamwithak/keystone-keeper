/** Unwind the position once the on-chain drawdown breaker has armed. */

import { PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import { alert } from "../lib/alert.js";
import type { Action, Duty, TickCtx } from "../lib/duty.js";
import { arenaMetas, perpAccounts, sellSpotLeg } from "../lib/position.js";

/**
 * Automated unwind once the on-chain drawdown breaker has armed.
 *
 * Permissionless on-chain, so this needs no keeper authority — anyone can fire
 * it. The keeper does so promptly because it is the difference between a
 * bounded loss and an unbounded one, and `watchdog` already pages in parallel.
 */
export const emergencyDuty: Duty = {
  name: "emergency",
  writes: true,

  enabled: (ctx) =>
    ctx.env.perp &&
    ctx.vault.mode === "Normal" &&
    ctx.vault.consecutiveDdSettlesRequired > 0 &&
    ctx.vault.consecutiveDdSettlesObserved >= ctx.vault.consecutiveDdSettlesRequired,

  async plan(ctx: TickCtx): Promise<Action[]> {
    const phoenix = ctx.phoenix;
    if (!phoenix) {
      await alert({
        key: "emergency-blocked",
        severity: "page",
        message: "drawdown breaker has armed but Phoenix config is unavailable — unwind by hand",
      });
      return [];
    }

    const v = ctx.vault;
    const { jitosol, route } = await sellSpotLeg(ctx);

    await alert({
      key: "emergency-firing",
      severity: "page",
      message:
        `drawdown breaker armed (${v.consecutiveDdSettlesObserved}/${v.consecutiveDdSettlesRequired} ` +
        `settles) — firing emergency_close`,
    });

    const arenas = arenaMetas(phoenix);
    const jup = route?.metas ?? [];
    const ix = await (ctx.program.methods as any)
      .emergencyClose(arenas.length, new BN(0), new BN(0), route?.data ?? Buffer.alloc(0))
      .accounts({ ...perpAccounts(ctx, phoenix), withdrawQueue: new PublicKey(phoenix.withdrawQueue) })
      // emergency_close: [arenas…, jupiter…], same as close_position.
      .remainingAccounts([...arenas, ...jup])
      .instruction();

    return [
      {
        label: "emergency_close (drawdown breaker)",
        ixs: [ix],
        lookupTables: route?.lookupTables,
        meta: { jitosol_native: jitosol.toString() },
      },
    ];
  },
};
