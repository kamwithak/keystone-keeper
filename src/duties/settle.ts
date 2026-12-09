/**
 * `settle`, the duty everything else depends on.
 *
 * It runs every tick because, while the vault is parked, it is the only thing
 * refreshing `last_nav_attest_ts`. Deposits and withdrawals revert `NavStale` once
 * that is 30 minutes old (5 for instant withdrawals while paused), so a keeper that
 * stops settling takes the vault offline for its users.
 *
 * It also updates the funding average that gates `open_position` (the program only
 * takes that value from the keeper), checks the jitoSOL peg, accrues fees and
 * advances the drawdown counter.
 */

import { PublicKey } from "@solana/web3.js";
import type { Action, Duty, TickCtx } from "../lib/duty.js";
import { log } from "../lib/obs.js";

export const settleDuty: Duty = {
  name: "settle",
  critical: false,
  writes: true,

  // No cadence gate and no conditions: the NAV-freshness SLO is per-tick.
  enabled: () => true,

  async plan(ctx: TickCtx): Promise<Action[]> {
    const v = ctx.vault;

    // Funding is read once per tick by the caller. If every source failed we
    // still settle — NAV freshness and the depeg guard matter more than the
    // EMA, and passing 0 would corrupt the signal that gates open_position.
    // Reusing the last on-chain EMA is the neutral choice.
    const aprBps = ctx.fundingAprBps ?? v.fundingAprSmoothedBps;
    if (ctx.fundingAprBps === undefined) {
      log.warn("no funding reading this tick — settling with the last on-chain EMA", {
        ema_bps: v.fundingAprSmoothedBps,
      });
    }

    const ix = await (ctx.program.methods as any)
      .settle(aprBps)
      .accounts({
        vault: v.address,
        vaultUsdcAccount: ctx.vaultUsdcAta,
        solOracle: v.solOracle,
        jitosolOracle: v.jitosolOracle,
        jitoStakePool: v.jitoStakePool,
        cranker: ctx.keeper.publicKey,
      })
      .instruction();

    return [
      {
        label: `settle(${aprBps} bps)`,
        ixs: [ix],
        meta: {
          funding_apr_bps: aprBps,
          ema_bps: v.fundingAprSmoothedBps,
          nav_age_sec: v.navAgeSeconds,
          mode: v.mode,
        },
      },
    ];
  },
};

/**
 * Standalone `settle` instruction for the permissionless backup cranker.
 * Split out because `settle-only.ts` runs with a non-keeper key and must not
 * pull in the rest of the duty machinery.
 */
export async function buildSettleIx(
  program: any,
  vault: {
    address: PublicKey;
    solOracle: PublicKey;
    jitosolOracle: PublicKey;
    jitoStakePool: PublicKey;
  },
  vaultUsdcAta: PublicKey,
  cranker: PublicKey,
  aprBps: number,
) {
  return program.methods
    .settle(aprBps)
    .accounts({
      vault: vault.address,
      vaultUsdcAccount: vaultUsdcAta,
      solOracle: vault.solOracle,
      jitosolOracle: vault.jitosolOracle,
      jitoStakePool: vault.jitoStakePool,
      cranker,
    })
    .instruction();
}
