/**
 * Keep the Pyth feeds fresh enough for the program to use them.
 *
 * Pyth writes SOL/USD every 30 seconds or so, but jitoSOL/USD can go many hours
 * without an update. The program accepts a price up to an hour old to value the
 * vault and five minutes old to check the peg, so without this duty a hedged
 * vault stops working.
 *
 * Anyone may refresh a price account, and it is updated in place, so the address
 * the vault has pinned does not change.
 *
 * This is the one duty that sends its own transactions: a refresh needs two
 * versioned transactions and an extra signer, which an `Action` cannot express.
 */

import type { Action, Duty, TickCtx } from "../lib/duty.js";
import { alert, resolveAlert } from "../lib/alert.js";
import { gauge, log } from "../lib/obs.js";
import {
  JITOSOL_USD_FEED_ID,
  MAX_ORACLE_AGE_DEPEG,
  readOracleHealth,
  refreshCanonicalFeeds,
  SOL_USD_FEED_ID,
} from "../lib/pyth.js";

export const oracleRefreshDuty: Duty = {
  name: "oracle-refresh",
  // Not critical: a refresh failure must not stop the tick. `settle` still
  // works on a stale feed (it drops the depeg guard rather than reverting), so
  // a parked vault keeps cranking NAV even when Pyth or Hermes is unreachable.
  critical: false,
  writes: true,

  enabled: (ctx: TickCtx) =>
    ctx.vault.oraclesInitialized && !ctx.readOnly && ctx.env.pythRefresh !== false,

  async plan(ctx: TickCtx): Promise<Action[]> {
    let health;
    try {
      health = await readOracleHealth(
        ctx.conn, ctx.vault.solOracle, ctx.vault.jitosolOracle, ctx.nowSec,
      );
    } catch (e: any) {
      await alert({
        key: "oracle-unreadable",
        severity: "page",
        message: `cannot read the vault's oracle accounts: ${e.message}`,
        fields: {
          sol: ctx.vault.solOracle.toBase58(),
          jitosol: ctx.vault.jitosolOracle.toBase58(),
        },
      });
      return [];
    }
    await resolveAlert("oracle-unreadable");

    gauge("ksusd_oracle_age_sol_seconds", health.sol.ageSeconds);
    gauge("ksusd_oracle_age_jitosol_seconds", health.jitosol.ageSeconds);
    gauge("ksusd_oracle_skew_seconds", health.skewSeconds);

    if (health.depegGuardOk) {
      await resolveAlert("oracle-guard-down");
      return [];
    }

    // Refresh only what is actually behind. SOL/USD almost never is.
    const stale = [
      ...(health.sol.freshForDepeg ? [] : [SOL_USD_FEED_ID]),
      ...(health.jitosol.freshForDepeg ? [] : [JITOSOL_USD_FEED_ID]),
    ];
    // Both marks fresh but too far apart in time: refreshing the older one
    // pulls them together. Refreshing neither would loop forever.
    if (stale.length === 0) stale.push(
      health.sol.publishTime < health.jitosol.publishTime ? SOL_USD_FEED_ID : JITOSOL_USD_FEED_ID,
    );

    // This duty submits outside the Action pipeline, so it has to honour the
    // run mode itself — nothing upstream will stop it. Reading health above is
    // free and worth doing in every mode; sending is not.
    if (ctx.env.mode !== "live") {
      log.info(`plan  refresh ${stale.length} Pyth feed(s)`, {
        duty: "oracle-refresh",
        mode: ctx.env.mode,
        sol_age: health.sol.ageSeconds,
        jitosol_age: health.jitosol.ageSeconds,
      });
      return [];
    }

    try {
      const sigs = await refreshCanonicalFeeds(ctx.conn, ctx.keeper, { feedIds: stale });
      log.info("refreshed Pyth feeds", {
        duty: "oracle-refresh",
        feeds: stale.length,
        sol_age: health.sol.ageSeconds,
        jitosol_age: health.jitosol.ageSeconds,
        signatures: sigs.join(","),
      });
      await resolveAlert("oracle-guard-down");
    } catch (e: any) {
      // Worth paging only when it leaves the vault unable to value its book;
      // a guard that is merely disarmed is degraded, not down.
      await alert({
        key: "oracle-guard-down",
        severity: health.valuationOk ? "warn" : "page",
        message: health.valuationOk
          ? `depeg guard is disarmed — jitoSOL mark is ${health.jitosol.ageSeconds}s old ` +
            `(bound ${MAX_ORACLE_AGE_DEPEG}s) and the refresh failed: ${e.message}`
          : `oracle valuation is BROKEN — attest_nav and the position path will revert: ${e.message}`,
        fields: {
          sol_age: health.sol.ageSeconds,
          jitosol_age: health.jitosol.ageSeconds,
          skew: health.skewSeconds,
        },
      });
    }
    return [];
  },
};
