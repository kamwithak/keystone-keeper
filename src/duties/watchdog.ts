/**
 * Observation and alerting. Sends no transactions.
 *
 * Every condition has a fixed key, so a stuck one pages once per cooldown, and
 * `resolveAlert` clears it so that a recurrence pages again at once.
 */

import type { Action, Duty, TickCtx } from "../lib/duty.js";
import { alert, resolveAlert } from "../lib/alert.js";
import { fmtUsdc, gauge, log } from "../lib/obs.js";
import { MAX_NAV_STALENESS_SECONDS, MAX_NAV_STALENESS_SECONDS_PAUSED } from "../lib/vault.js";
import { measureVenueCapacity } from "../lib/phoenix.js";

/** Alert while NAV age is still recoverable, not once users are already broken. */
const NAV_WARN_FRACTION = 2 / 3;

/** Venue depth moves over days, so it is measured every 15 minutes rather than every tick. */
const CAPACITY_TTL_MS = 15 * 60 * 1000;
let capacity: { at: number; hedgeUsd: number } | undefined;

const usdShort = (x: number): string => (x >= 1e6 ? `$${(x / 1e6).toFixed(2)}M` : `$${(x / 1e3).toFixed(0)}k`);


export const watchdogDuty: Duty = {
  name: "watchdog",
  writes: false,
  enabled: () => true,

  async plan(ctx: TickCtx): Promise<Action[]> {
    const v = ctx.vault;
    const bound = v.paused ? MAX_NAV_STALENESS_SECONDS_PAUSED : MAX_NAV_STALENESS_SECONDS;

    // 1. NAV freshness — the user-facing availability SLO.
    if (v.navStale) {
      await alert({
        key: "nav-stale",
        severity: "page",
        message: `NAV is ${v.navAgeSeconds}s old (>${bound}s) — deposits and withdrawals are REVERTING`,
        fields: { nav_age_sec: v.navAgeSeconds, bound_sec: bound, paused: v.paused },
      });
    } else if (v.navAgeSeconds > bound * NAV_WARN_FRACTION) {
      await alert({
        key: "nav-aging",
        severity: "warn",
        message: `NAV is ${v.navAgeSeconds}s old, approaching the ${bound}s staleness bound`,
        fields: { nav_age_sec: v.navAgeSeconds, bound_sec: bound },
      });
    } else {
      await resolveAlert("nav-stale");
      await resolveAlert("nav-aging");
    }

    // 2. Pause state. Distinguishing an admin pause from the settle-time
    //    depeg auto-pause needs event history; surface it either way.
    if (v.paused) {
      await alert({
        key: "vault-paused",
        severity: "page",
        message: "vault is PAUSED — deposits blocked, queue drain blocked",
        fields: { mode: v.mode, pending_queue: Number(v.pendingQueueCount) },
      });
    } else {
      await resolveAlert("vault-paused");
    }

    // 3. Drawdown counter. `emergency_close` needs N consecutive observations,
    //    so the first one is the early warning.
    if (v.consecutiveDdSettlesObserved >= v.consecutiveDdSettlesRequired && v.consecutiveDdSettlesRequired > 0) {
      await alert({
        key: "drawdown-armed",
        severity: "page",
        message: "drawdown trigger is ARMED — emergency_close can now fire",
        fields: {
          observed: v.consecutiveDdSettlesObserved,
          required: v.consecutiveDdSettlesRequired,
          dd_bps: v.emergencyCloseDdBps,
        },
      });
    } else if (v.consecutiveDdSettlesObserved >= 1) {
      await alert({
        key: "drawdown-observed",
        severity: "warn",
        message: `drawdown observed on ${v.consecutiveDdSettlesObserved} consecutive settle(s)`,
        fields: { observed: v.consecutiveDdSettlesObserved, required: v.consecutiveDdSettlesRequired },
      });
    } else {
      await resolveAlert("drawdown-observed");
      await resolveAlert("drawdown-armed");
    }

    // 4. Share-price drop between ticks. Parked NAV should be monotonic, so any
    //    fall is either a real loss or an accounting bug — both want eyes.
    const prev = ctx.state.data.lastSharePrice1e9 ? BigInt(ctx.state.data.lastSharePrice1e9) : undefined;
    const now = v.sharePrice1e9;
    if (prev !== undefined && prev > 0n && now < prev) {
      const dropBps = Number(((prev - now) * 10_000n) / prev);
      if (dropBps >= 50) {
        await alert({
          key: "share-price-drop",
          severity: "page",
          message: `share price fell ${dropBps} bps since the last tick`,
          fields: { prev_1e9: prev.toString(), now_1e9: now.toString(), drop_bps: dropBps },
        });
      } else if (dropBps > 0) {
        log.warn("share price ticked down", { drop_bps: dropBps });
      }
    }
    ctx.state.data.lastSharePrice1e9 = now.toString();
    ctx.state.markDirty();

    // 5. Capacity — two separate conditions.

    // 5a. Deposits approaching the configured cap.
    if (v.depositCapUsdc > 0n) {
      const utilization = Number((v.cachedNavUsdc * 10_000n) / v.depositCapUsdc) / 10_000;
      gauge("ksusd_deposit_cap_utilization", utilization);
      if (utilization >= 0.9) {
        await alert({
          key: "deposit-cap-near",
          severity: "warn",
          message: `deposits are at ${(utilization * 100).toFixed(1)}% of the cap`,
          fields: { nav_usdc: fmtUsdc(v.cachedNavUsdc), cap_usdc: fmtUsdc(v.depositCapUsdc) },
        });
      } else {
        await resolveAlert("deposit-cap-near");
      }
    }

    // 5b. The venue shrank under the money already here. The deposit cap is a
    //     fixed number, but what Phoenix can absorb moves with its open interest
    //     and volume. Past it, part of the vault can only be lent.
    try {
      if (!capacity || Date.now() - capacity.at > CAPACITY_TTL_MS) {
        capacity = { at: Date.now(), hedgeUsd: (await measureVenueCapacity()).hedgeUsd };
      }
      const navUsd = Number(v.effectiveNavUsdc) / 1e6;
      const hedgeable = navUsd > 0 ? Math.min(1, capacity.hedgeUsd / navUsd) : 1;
      gauge("ksusd_hedge_capacity_usdc", capacity.hedgeUsd);
      gauge("ksusd_hedged_fraction", hedgeable);
      if (hedgeable < 1) {
        await alert({
          key: "capacity-below-deposits",
          severity: "warn",
          message:
            `Phoenix can absorb ${usdShort(capacity.hedgeUsd)} of ${usdShort(navUsd)} deposited — ` +
            `only ${(hedgeable * 100).toFixed(0)}% of the vault can be hedged`,
        });
      } else {
        await resolveAlert("capacity-below-deposits");
      }
    } catch (e: any) {
      log.debug("capacity check unavailable", { error: e?.message });
    }

    // 6. Funding-signal staleness — blocks `open_position` with FundingSignalStale.
    if (v.fundingMaxStalenessSeconds > 0) {
      const age = ctx.nowSec - v.fundingSmoothLastTs;
      gauge("ksusd_funding_signal_age_seconds", age);
      if (age > v.fundingMaxStalenessSeconds) {
        await alert({
          key: "funding-signal-stale",
          severity: "warn",
          message: `funding EMA is ${age}s old (> ${v.fundingMaxStalenessSeconds}s) — opens would revert`,
          fields: { age_sec: age, bound_sec: v.fundingMaxStalenessSeconds },
        });
      } else {
        await resolveAlert("funding-signal-stale");
      }
    }

    // 7. Hurdle drift — is the fee schedule still honest?
    //
    // `hurdle_apr_bps` is a hardcoded number; the benchmark it stands for moves.
    // The failure is silent and one-directional: if USDC lending spikes to 12%
    // and the hurdle is still 3.5%, the vault charges 20% on 8.5 points of
    // return the holder could have had by lending directly — the exact defect
    // the hurdle exists to prevent, just larger. Nothing on-chain notices.
    //
    // Measured against the SMOOTHED lend APY (state.ts keeps a 0.7/0.3 EMA), not
    // the spot rate, because the on-chain ratchet is one-way: raising the hurdle
    // for a spike that reverts leaves the accumulated gap behind. The gap is
    // bounded by MAX_HURDLE_GAP_BPS on-chain, but the right operator response to
    // a spike is still "wait and see if it holds", not "react this tick".
    {
      const lendApy = ctx.state.data.realizedLendApy;
      const hurdleBps = v.hurdleAprBps;
      if (lendApy !== undefined && hurdleBps > 0) {
        const lendBps = Math.round(lendApy * 10_000);
        const driftBps = lendBps - hurdleBps;
        gauge("ksusd_hurdle_drift_bps", driftBps);
        if (driftBps > 150) {
          await alert({
            key: "hurdle-below-benchmark",
            severity: "warn",
            message:
              `USDC lending is ${(lendApy * 100).toFixed(2)}% but the hurdle is ` +
              `${(hurdleBps / 100).toFixed(2)}% — the vault is charging a performance ` +
              "fee on returns a holder could get by lending directly. Raise " +
              "hurdle_apr_bps via update_params IF the move looks durable.",
            fields: { lend_apy_bps: lendBps, hurdle_bps: hurdleBps, drift_bps: driftBps },
          });
        } else if (driftBps < -150) {
          // Over-generous rather than unfair: worth knowing, not worth paging.
          log.info("hurdle sits above the lending benchmark — fees are suppressed", {
            lend_apy_bps: lendBps,
            hurdle_bps: hurdleBps,
            drift_bps: driftBps,
          });
          await resolveAlert("hurdle-below-benchmark");
        } else {
          await resolveAlert("hurdle-below-benchmark");
        }
      }
    }

    // 8. Keeper wedged — N consecutive tick failures.
    const failures = ctx.state.data.consecutiveTickFailures;
    gauge("ksusd_consecutive_tick_failures", failures);
    if (failures >= 3) {
      await alert({
        key: "keeper-wedged",
        severity: "page",
        message: `keeper has failed ${failures} consecutive ticks`,
        fields: { failures },
      });
    }

    return [];
  },
};
