/**
 * Keep NAV live while a position is open.
 *
 * Parked, `settle` computes NAV on-chain and stamps `last_nav_attest_ts`. With
 * a position open it does neither, because marking a NAV fresh while the venue
 * side is unknown would let users transact at a stale price. This duty is then
 * the only writer of both:
 *
 *   - after 30 minutes without it, deposits and withdrawals revert `NavStale`;
 *   - the share price stops moving, so the drawdown breaker can never arm;
 *   - after 2 hours `settle` pauses the vault, which lets anyone close the
 *     position. That is the backstop.
 *
 * So it runs whenever the vault is hedged, whatever `KEEPER_PERP` says.
 *
 * NAV is composed from chain state alone: token balances, the Pyth marks, and
 * the Phoenix trader account decoded in `lib/phoenix.ts`. Phoenix's REST view
 * is only a cross-check, since it cannot see a trader on a fork.
 */

import { PublicKey, SYSVAR_CLOCK_PUBKEY, type Connection } from "@solana/web3.js";
import BN from "bn.js";
import { alert, resolveAlert } from "../lib/alert.js";
import type { Action, Duty, TickCtx } from "../lib/duty.js";
import { fmtUsdc as usd, gauge, log } from "../lib/obs.js";
import { perpEquityUsdc, readTraderPosition, traderPda, type PhoenixConfig, type TraderPosition } from "../lib/phoenix.js";
import { composeNormalNav, planNavAttest } from "../lib/policy.js";
import { balanceOf } from "../lib/position.js";
import { JITOSOL_USD_FEED_ID, SOL_USD_FEED_ID, readFeed } from "../lib/pyth.js";
import { readMarginHealth } from "./margin-health.js";

/**
 * The chain's own clock.
 *
 * `attest_nav` caps how far NAV may move by elapsed chain time, and the keeper
 * clamps to exactly that cap. Its own clock can run a second or two ahead, which
 * just after an open is enough for the program to reject the value. The
 * transaction lands at or after the time read here, so the real cap is never
 * tighter than the planned one.
 */
async function chainUnixTime(conn: Connection): Promise<number> {
  const info = await conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "confirmed");
  if (!info) throw new Error("Clock sysvar unreadable");
  return Number(info.data.readBigInt64LE(32));
}
/** Everything the composition needs, or a reason we could not get it. */
type NavInputs =
  | { ok: true; navUsdc: bigint; jitosolUsdc: bigint; perpEquityUsdc: bigint; pos: TraderPosition;
      oracleCeilingUsdc: bigint; oracleFloorComponentsUsdc: bigint }
  | { ok: false; reason: string };

async function gatherNav(ctx: TickCtx, phoenix: PhoenixConfig): Promise<NavInputs> {
  const v = ctx.vault;

  // 1. The Pyth mark. Refuse on anything the program itself would reject —
  //    otherwise we spend a transaction to be told `StaleOracle`.
  const jito = await readFeed(ctx.conn, v.jitosolOracle, JITOSOL_USD_FEED_ID, ctx.nowSec);
  if (!jito.freshForValuation) {
    return { ok: false, reason: `jitoSOL oracle is ${jito.ageSeconds}s old — too stale to value` };
  }
  if (!jito.confidenceOk) {
    return { ok: false, reason: `jitoSOL oracle confidence ${jito.confBps}bps exceeds the 200bps bound` };
  }
  const sol = await readFeed(ctx.conn, v.solOracle, SOL_USD_FEED_ID, ctx.nowSec);
  if (!sol.freshForValuation) {
    return { ok: false, reason: `SOL oracle is ${sol.ageSeconds}s old — cannot mark the perp leg` };
  }

  // 2. The Phoenix leg, decoded from the account itself.
  const trader = (v.raw.phoenixTrader as PublicKey) ??
    traderPda(v.address, new PublicKey(phoenix.program));
  const pos = await readTraderPosition(ctx.conn, trader, phoenix.meta.assetId);
  if (!pos) return { ok: false, reason: `Phoenix trader ${trader.toBase58()} does not exist` };

  const equity = perpEquityUsdc(pos, sol.price1e8, phoenix.meta.baseLotsDecimals);

  // 3. Balances.
  const [idleUsdc, jitosolNative] = await Promise.all([
    balanceOf(ctx, ctx.vaultUsdcAta),
    balanceOf(ctx, ctx.vaultJitosolAta),
  ]);

  const composed = composeNormalNav(
    {
      idleUsdc,
      lentIdleUsdc: v.usdcLentKamino,
      jitosolNative,
      jitosolUsd1e8: jito.price1e8,
      perpEquityUsdc: equity,
    },
    v.usdcMarginPosted,
  );

  return {
    ok: true,
    navUsdc: composed.navUsdc,
    jitosolUsdc: composed.jitosolUsdc,
    perpEquityUsdc: equity,
    pos,
    oracleCeilingUsdc: composed.oracleCeilingUsdc,
    oracleFloorComponentsUsdc: composed.oracleFloorComponentsUsdc,
  };
}

/**
 * Cross-check the on-chain read against Phoenix's own view.
 *
 * Advisory by construction: REST cannot see a fork trader, so a null response
 * is normal off mainnet and must not block. What it CAN do is catch a decode
 * that has silently drifted — if Phoenix reorders the trader account, the
 * collateral we read stops matching the collateral they report, and that is
 * exactly the failure this is here to make loud.
 */
async function crossCheck(ctx: TickCtx, pos: TraderPosition): Promise<string | null> {
  const health = await readMarginHealth(ctx.vault.phoenixTraderAuthority ?? ctx.vault.address);
  if (!health) return null;

  const theirs = health.effectiveCollateralUsdc;
  const ours = pos.quoteCollateralUsdc;
  if (theirs <= 0n && ours <= 0n) return null;

  const scale = theirs > ours ? theirs : ours;
  const drift = theirs > ours ? theirs - ours : ours - theirs;
  const driftBps = scale === 0n ? 0n : (drift * 10_000n) / scale;
  gauge("ksusd_nav_crosscheck_drift_bps", Number(driftBps));

  if (driftBps > BigInt(ctx.env.navCrossCheckToleranceBps)) {
    return (
      `on-chain collateral ${usd(ours)} disagrees with Phoenix's ${usd(theirs)} ` +
      `by ${driftBps}bps — the trader-account decode may have drifted`
    );
  }
  return null;
}

export const attestNavDuty: Duty = {
  name: "attest-nav",
  writes: true,

  // Deliberately NOT gated on `env.perp`: if a position exists, NAV liveness
  // is mandatory however it got there.
  enabled: (ctx) => ctx.vault.mode === "Normal",

  async plan(ctx: TickCtx): Promise<Action[]> {
    const v = ctx.vault;

    const phoenix = ctx.phoenix;
    if (!phoenix) {
      await alert({
        key: "attest-nav-blocked",
        severity: "page",
        message: "vault is in Normal mode but Phoenix config is unavailable — cannot compose NAV",
        fields: { nav_age_sec: v.navAgeSeconds },
      });
      return [];
    }

    // Cadence floor. Cheap insurance against burning fees every tick, but it
    // must never approach the 30-minute staleness bound.
    const age = v.navAgeSeconds;
    const sinceLast = ctx.nowSec - (ctx.state.lastRun("attest-nav") ?? 0);
    if (sinceLast < ctx.env.navAttestMinIntervalSec && age < 15 * 60) return [];

    const inputs = await gatherNav(ctx, phoenix);
    if (!inputs.ok) {
      // Refuse and page. Attesting a number we do not believe is worse than
      // going stale: the 2h auto-pause re-opens the permissionless unwind,
      // whereas a wrong NAV silently mis-prices every deposit and redemption.
      await alert({
        key: "attest-nav-blocked",
        severity: "page",
        message: `cannot attest NAV: ${inputs.reason}`,
        fields: {
          nav_age_sec: age,
          user_paths_frozen: age > 30 * 60,
          auto_pause_in_sec: Math.max(0, 7_200 - age),
        },
      });
      return [];
    }

    const drift = await crossCheck(ctx, inputs.pos);
    if (drift) {
      await alert({ key: "attest-nav-crosscheck", severity: "page", message: drift });
      return [];
    }
    await resolveAlert("attest-nav-crosscheck");

    const verdict = planNavAttest({
      proposedNavUsdc: inputs.navUsdc,
      prevNavUsdc: v.cachedNavUsdc,
      elapsedSec: (await chainUnixTime(ctx.conn)) - v.lastNavAttestTs,
      maxNavChangeBpsPerHour: v.maxNavChangeBpsPerHour,
      oracleCeilingUsdc: inputs.oracleCeilingUsdc,
      oracleFloorComponentsUsdc: inputs.oracleFloorComponentsUsdc,
    });

    gauge("ksusd_nav_composed_usdc", Number(inputs.navUsdc) / 1e6);
    gauge("ksusd_perp_equity_usdc", Number(inputs.perpEquityUsdc) / 1e6);
    gauge("ksusd_spot_leg_usdc", Number(inputs.jitosolUsdc) / 1e6);

    log.info("nav composed", {
      nav_usdc: usd(inputs.navUsdc),
      spot_leg_usdc: usd(inputs.jitosolUsdc),
      perp_equity_usdc: usd(inputs.perpEquityUsdc),
      base_lots: inputs.pos.baseLots.toString(),
      verdict: verdict.kind,
      nav_age_sec: age,
    });

    if (verdict.kind === "skip") return [];

    if (verdict.kind === "refuse") {
      await alert({
        key: "attest-nav-blocked",
        severity: "page",
        message: `composed NAV is outside the oracle band — refusing to attest: ${verdict.reason}`,
        fields: { nav_usdc: usd(verdict.navUsdc), nav_age_sec: age },
      });
      return [];
    }
    await resolveAlert("attest-nav-blocked");

    if (verdict.clamped) {
      // Not fatal — the program's per-hour cap did its job — but a persistent
      // clamp means NAV is chasing reality and never catching it.
      await alert({
        key: "attest-nav-clamped",
        severity: "warn",
        message:
          `NAV moved further than the ${v.maxNavChangeBpsPerHour}bps/h cap allows: wanted ` +
          `${usd(verdict.requestedUsdc)}, posting ${usd(verdict.navUsdc)}`,
      });
    } else {
      await resolveAlert("attest-nav-clamped");
    }

    const ix = await (ctx.program.methods as any)
      .attestNav(new BN(verdict.navUsdc.toString()))
      .accounts({
        vault: v.address,
        vaultUsdcAccount: ctx.vaultUsdcAta,
        vaultJitosolAccount: ctx.vaultJitosolAta,
        solOracle: v.solOracle,
        jitosolOracle: v.jitosolOracle,
        // The program now reads the perp leg itself rather than trusting the
        // number below — see `NAV_ATTEST_MEASURED_BAND_BPS`.
        phoenixTrader: v.raw.phoenixTrader as PublicKey,
        jitoStakePool: v.jitoStakePool,
        keeper: ctx.keeper.publicKey,
      })
      .instruction();

    return [
      {
        label: `attest_nav ${usd(verdict.navUsdc)}${verdict.clamped ? " (capped)" : ""}`,
        ixs: [ix],
        meta: { nav_usdc: usd(verdict.navUsdc), clamped: verdict.clamped },
      },
    ];
  },
};
