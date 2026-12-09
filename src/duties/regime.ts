/**
 * Decide whether the vault should be hedged or parked, and make the switch.
 *
 * The signal is the vault's own smoothed funding rate against a threshold
 * computed from live lending and staking rates, with a band around it so that
 * funding hovering near the line does not flip the vault back and forth.
 *
 * Everything that moves money sits behind `KEEPER_PERP`. With it off, the duty
 * still logs the switch it would have made.
 */

import type { Action, Duty, TickCtx } from "../lib/duty.js";
import { log } from "../lib/obs.js";
import { computeDynamicThresholdBps, desiredRegime } from "../lib/policy.js";
import { balanceOf, planClose, planOpen } from "../lib/position.js";
import { spendableIdleFor } from "../lib/vault.js";

/**
 * The regime decision, without acting on it.
 *
 * Extracted so `kamino-idle` can see a pending deploy. It plans BEFORE regime in
 * the tick order and lends idle down to the instant-buffer target — which is
 * exactly the limb `spendable_idle_usdc` binds on, so once it has run spendable
 * is zero and `open_position` can never be funded. That is true at every deposit
 * size, so no `PERP_MIN_DEPLOY_USDC` could have made Normal mode reachable.
 */
export function regimeSignal(ctx: TickCtx): {
  want: ReturnType<typeof desiredRegime>;
  thresholdBps: number;
  dwellOk: boolean;
  transitionDue: boolean;
  /** Hedged and the signal still says stay hedged: new idle may be added. */
  addDue: boolean;
} {
  const v = ctx.vault;
  const yields = ctx.yields;
  const thresholdBps = computeDynamicThresholdBps({
    lendApy: yields?.lendApy ?? ctx.state.data.realizedLendApy ?? ctx.env.lendApyOverride ?? 0.04,
    stakeApy: yields?.stakeApy ?? ctx.env.stakeApyOverride ?? 0.07,
    marginFraction: ctx.env.marginFraction,
    perpFees: ctx.env.perpFees,
    riskBuffer: ctx.env.riskBuffer,
    onchainFloorBps: v.fundingThresholdNormalBps,
  });
  const want = desiredRegime({
    emaBps: v.fundingAprSmoothedBps,
    thresholdBps,
    hysteresisBps: ctx.env.hysteresisBps,
    currentMode: v.mode,
  });
  return {
    want,
    thresholdBps,
    dwellOk: ctx.nowSec - v.lastModeChangeTs >= v.minDwellSeconds,
    transitionDue:
      (v.mode === "Idle" && want === "STANDARD") || (v.mode === "Normal" && want === "PARKED"),
    addDue: v.mode === "Normal" && want === "STANDARD",
  };
}

/**
 * True when a deploy is imminent, so the lend crank must leave idle alone:
 * an open from Idle, or — when hedged — an add of new deposits large enough
 * to clear the deploy floor. Lending them first would leave nothing to add.
 */
export function deployPending(ctx: TickCtx, idleUsdc: bigint): boolean {
  if (!ctx.env.perp) return false;
  const s = regimeSignal(ctx);
  if (ctx.vault.mode === "Idle") return s.want === "STANDARD" && s.dwellOk;
  return (
    s.addDue &&
    !ctx.state.addDeclinedRecently(ctx.nowSec) &&
    spendableIdleFor(ctx.vault, idleUsdc) >= ctx.env.perpMinDeployUsdc
  );
}

export const regimeDuty: Duty = {
  name: "regime",
  writes: true,

  enabled: (ctx) => ctx.fundingAprBps !== undefined,

  async plan(ctx: TickCtx): Promise<Action[]> {
    const v = ctx.vault;
    const { want, thresholdBps, dwellOk, transitionDue } = regimeSignal(ctx);

    log.info("regime signal", {
      funding_now_bps: ctx.fundingAprBps,
      ema_bps: v.fundingAprSmoothedBps,
      threshold_bps: thresholdBps,
      band: [thresholdBps - ctx.env.hysteresisBps, thresholdBps + ctx.env.hysteresisBps],
      mode: v.mode,
      want,
      transition_due: transitionDue,
      dwell_ok: dwellOk,
    });

    if (!transitionDue) {
      // Hedged and staying hedged: deploy whatever has been deposited since.
      // Silent below the floor — that is the steady state, every tick.
      const { addDue } = regimeSignal(ctx);
      if (!addDue || !ctx.env.perp || !ctx.phoenix) return [];
      const idle = await balanceOf(ctx, ctx.vaultUsdcAta);
      if (spendableIdleFor(v, idle) < ctx.env.perpMinDeployUsdc) return [];
      const actions = await planOpen(ctx, ctx.phoenix);
      // Declined for a reason that will hold next tick too — capacity, the size
      // cap. Release the lending hold so the deposit earns while it waits.
      if (actions.length === 0) ctx.state.noteAddDeclined(ctx.nowSec);
      return actions;
    }

    const action = v.mode === "Idle" ? "open_position" : "close_position";
    if (!ctx.env.perp) {
      // Observe-only remains the default posture, and it is genuinely useful:
      // it validates the threshold model against live funding while parked.
      log.info(`signal: ${action} would fire — perp leg is disabled`, {
        hint: "set KEEPER_PERP=1 to act on it",
      });
      return [];
    }
    if (!dwellOk) return [];

    const phoenix = ctx.phoenix;
    if (!phoenix) {
      log.warn(`${action} is due but Phoenix config is unavailable this tick`);
      return [];
    }

    return v.mode === "Idle" ? planOpen(ctx, phoenix) : planClose(ctx, phoenix);
  },
};
