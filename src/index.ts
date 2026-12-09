#!/usr/bin/env npx tsx
/**
 * The ksUSD keeper: a loop that runs the duties below, in order, every tick.
 *
 * The order is the design. Prices are refreshed before anything reads them, and
 * NAV before anything reasons from it. Keeping the short solvent comes before
 * earning on it, since a liquidation costs more than a missed harvest. Lending
 * comes after the withdrawal queue, so the queue is paid first.
 *
 * `settle` and `attest-nav` are what keep deposits and withdrawals open: both
 * revert once NAV is 30 minutes old.
 *
 *   npm run check                    validate the configuration
 *   npm start                        run
 *   KEEPER_MODE=dry-run npm start    plan and log, send nothing
 *   KEEPER_MODE=simulate npm start   also build and simulate each transaction
 *
 * Trading is off unless `KEEPER_PERP=1`, which the mainnet profile sets. Setting it
 * back to 0 stands the hedge down while `settle` keeps running;
 * `KEEPER_READ_ONLY=1` stops every write, including the ones users depend on.
 */

import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { existsSync } from "node:fs";

import { PROGRAM_ID, connect, vaultProgram } from "./lib/config.js";
import { describeEnv, loadEnv } from "./lib/env.js";
import { assertKeeperConfig } from "./lib/config-check.js";
import { assertFunded, assertKeeperIdentity, loadKeeperWallet } from "./lib/wallet.js";
import { KeeperState } from "./lib/state.js";
import { configureAlerts, alert } from "./lib/alert.js";
import { beginTick, configureLogging, gauge, heartbeat, log, snapshotMetrics } from "./lib/obs.js";
import { MAX_NAV_STALENESS_SECONDS_PAUSED, fetchVaultView } from "./lib/vault.js";
import { KAMINO_USDC } from "./lib/kamino.js";
import { loadVaultLookupTable, missingFromTable, vaultStaticAccounts } from "./lib/lookup-table.js";
import { loadPhoenixConfig, type PhoenixConfig } from "./lib/phoenix.js";
import { readFunding, readYields, type YieldReading } from "./lib/rates.js";
import { runTick, type Duty, type TickCtx } from "./lib/duty.js";

import { preflightDuty } from "./duties/preflight.js";
import { oracleRefreshDuty } from "./duties/oracle-refresh.js";
import { settleDuty } from "./duties/settle.js";
import { marginHealthDuty } from "./duties/margin-health.js";
import { harvestDuty, postHarvestSettleDuty } from "./duties/harvest.js";
import { queueDrainDuty } from "./duties/queue-drain.js";
import { kaminoIdleDuty } from "./duties/kamino-idle.js";
import { attestNavDuty } from "./duties/attest-nav.js";
import { emergencyDuty } from "./duties/emergency.js";
import { regimeDuty } from "./duties/regime.js";
import { rebalanceDuty } from "./duties/rebalance.js";
import { queueUnwindDuty } from "./duties/queue-unwind.js";
import { watchdogDuty } from "./duties/watchdog.js";

/** Duties run in this order. Order encodes the dependencies between them. */
const DUTIES: Duty[] = [
  preflightDuty,
  // Before settle, and before anything that reads a price: the sponsored
  // jitoSOL/USD account is stale for most of every hour, and `attest_nav` /
  // `open_position` / `close_position` revert on it.
  oracleRefreshDuty,
  settleDuty,
  // NAV before anything that reasons from it. In Normal mode `settle` stops
  // writing NAV entirely, so until this runs `vault.effectiveNavUsdc` is last
  // tick's number — and margin-health sizes the liquidation cushion off it.
  // It also gates every user path at 30 minutes, so it goes as early as it can.
  attestNavDuty,
  // Solvency before yield: a liquidated short costs more than a missed harvest.
  marginHealthDuty,
  // The drawdown breaker, once armed, outranks everything below it.
  emergencyDuty,
  // Delta correction. After margin health because a book that is about to be
  // liquidated does not care that it is 30 bps off-hedge, and before the yield
  // duties because unhedged accrual is the exposure the product promises not to
  // have.
  rebalanceDuty,
  harvestDuty,
  postHarvestSettleDuty,
  queueDrainDuty,
  kaminoIdleDuty,
  // After kamino-idle, and only ever acting on what it could not cover: the
  // shortfall it reports is this duty's entire trigger.
  queueUnwindDuty,
  regimeDuty,
  watchdogDuty,
];

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function main(): Promise<void> {
  const env = loadEnv();
  configureLogging(env);

  // Everything decidable from the environment alone is decided here, before a
  // single RPC round-trip or disk read. A config that cannot do the job should
  // cost nothing to reject — and should say which variable and what to set it
  // to, rather than surfacing later as a duty that quietly does nothing.
  assertKeeperConfig(env);

  const { network, conn } = connect(env);
  const wallet = loadKeeperWallet(env, network);
  const programId = PROGRAM_ID;
  const program = vaultProgram(conn, wallet.keypair);

  const state = KeeperState.load(env.stateFile);
  configureAlerts(env, state);

  // Read the vault once before anything else so identity can be asserted
  // against real state rather than assumed.
  let vault = await fetchVaultView(program, programId);
  assertKeeperIdentity(wallet, vault, network);
  const sol = await assertFunded(conn, wallet, env);

  const kamino = KAMINO_USDC;

  // Phoenix accounts (incl. the arena slices) come from their REST snapshot.
  // Only the perp duties need them, so a Phoenix outage must not stop a parked
  // vault from settling — resolve it best-effort and let margin-health alert.
  let phoenix: PhoenixConfig | undefined;
  const getPhoenix = async (): Promise<PhoenixConfig | undefined> => {
    if (phoenix) return phoenix;
    try {
      phoenix = await loadPhoenixConfig();
    } catch (e: any) {
      log.warn("phoenix config unavailable", { error: e?.message });
    }
    return phoenix;
  };
  if (vault.mode === "Normal") await getPhoenix();
  const vaultUsdcAta = getAssociatedTokenAddressSync(vault.usdcMint, vault.address, true);
  const vaultJitosolAta = getAssociatedTokenAddressSync(vault.jitosolMint, vault.address, true);

  // Loaded once: the table only changes when someone extends it, and that is a
  // deploy-time act. A bad address stops the keeper here, not mid-hedge.
  let vaultLookupTable: Awaited<ReturnType<typeof loadVaultLookupTable>> | undefined;
  if (process.env.VAULT_LOOKUP_TABLE) {
    vaultLookupTable = await loadVaultLookupTable(conn, process.env.VAULT_LOOKUP_TABLE);
    const missing = missingFromTable(
      vaultLookupTable,
      vaultStaticAccounts({ vault, vaultUsdcAta, vaultJitosolAta, phoenix: await getPhoenix(), kamino }),
    );
    if (missing.length) {
      // Usually a new Phoenix arena. Each costs 32 bytes inline until added.
      log.warn("vault lookup table is missing fixed accounts", {
        table: vaultLookupTable.key.toBase58(),
        missing: missing.map((k) => k.toBase58()),
        fix: "VAULT_LOOKUP_TABLE=<addr> npm run lookup-table",
      });
    }
  }

  log.info("keeper starting", {
    network,
    program: programId.toBase58(),
    vault: vault.address.toBase58(),
    keeper: wallet.keypair.publicKey.toBase58(),
    keeper_sol: sol,
    mode_onchain: vault.mode,
    paused: vault.paused,
    ...describeEnv(env),
  });

  let stopping = false;
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      if (stopping) process.exit(130);
      stopping = true;
      log.info(`${sig} received — finishing the current tick then exiting`);
    });
  }
  // A stray rejection is logged rather than taking the process down silently.
  process.on("unhandledRejection", (reason) => {
    log.error("unhandled rejection", { error: String((reason as any)?.message ?? reason) });
  });

  let tickNo = 0;
  let lastIntervalSec = env.intervalSec;
  do {
    tickNo++;
    beginTick(tickNo);
    const startedAt = Date.now();

    try {
      const nowSec = Math.floor(Date.now() / 1000);
      vault = await fetchVaultView(program, programId, nowSec);

      // Kill switch: keep observing and alerting, stop writing.
      // Two ways to stop writing. The env var is the one that survives a
      // redeploy on a platform with no durable filesystem; the file is the one
      // you can flip without a restart.
      const killed = existsSync(env.killFile);
      const readOnly = env.readOnly || killed;
      if (readOnly) {
        log.warn("kill switch active — read-only tick", {
          source: env.readOnly ? "KEEPER_READ_ONLY" : env.killFile,
        });
      }

      let fundingAprBps: number | undefined;
      try {
        const reading = await readFunding(env);
        fundingAprBps = reading.aprBps;
        gauge("ksusd_funding_apr_bps", reading.aprBps);
        if (reading.degraded) {
          log.warn("funding reading is single-source", { samples: reading.samples });
        }
      } catch (e: any) {
        // Not fatal: settle still refreshes NAV, which is what users need.
        log.warn("funding unavailable this tick", { error: e?.message });
      }

      // Both legs of the regime threshold, resolved once per tick. A rise in
      // lending and a fall in staking are the same economic event — the hedge
      // stops paying for itself — so reading only one of them left half the
      // rule blind.
      let yields: YieldReading | undefined;
      try {
        yields = await readYields(env, conn, state, kamino.reserve.toBase58());
        gauge("ksusd_lend_apy_bps", Math.round(yields.lendApy * 10_000));
        gauge("ksusd_stake_apy_bps", Math.round(yields.stakeApy * 10_000));
        log.info("yields", {
          lend_apy: yields.lendApy,
          lend_source: yields.lendSource,
          stake_apy: yields.stakeApy,
          stake_source: yields.stakeSource,
        });
      } catch (e: any) {
        log.warn("yields unavailable this tick", { error: e?.message });
      }

      const ctx: TickCtx = {
        env,
        conn,
        program,
        programId,
        keeper: wallet.keypair,
        state,
        network,
        kamino,
        vaultLookupTable,
        phoenix: await getPhoenix(),
        vault,
        vaultUsdcAta,
        vaultJitosolAta,
        refreshVault: async () => {
          ctx.vault = await fetchVaultView(program, programId, Math.floor(Date.now() / 1000));
          vault = ctx.vault;
          return ctx.vault;
        },
        fundingAprBps,
        yields,
        readOnly,
        nowSec,
      };

      const outcomes = await runTick(ctx, DUTIES);
      state.noteTickOk();

      const sent = outcomes.reduce((n, o) => n + o.sent, 0);
      const failed = outcomes.filter((o) => o.error);
      // Why each duty did nothing, on the line that is already emitted. One
      // field, no extra lines, and it answers "is this thing actually working?"
      // without reading anything else.
      const idle: Record<string, string> = {};
      for (const o of outcomes) if (o.reason) idle[o.duty] = o.reason;
      log.info("tick complete", {
        duration_ms: Date.now() - startedAt,
        actions_sent: sent,
        duties_failed: failed.length,
        idle,
        nav_age_sec: ctx.vault.navAgeSeconds,
        share_price_1e9: ctx.vault.sharePrice1e9.toString(),
      });

      await heartbeat(env, { tick: tickNo, sent, metrics: snapshotMetrics() });
    } catch (e: any) {
      const failures = state.noteTickFailed();
      log.error("tick failed", { error: e?.message ?? String(e), consecutive_failures: failures });
      await alert({
        key: "tick-failed",
        severity: failures >= 3 ? "page" : "warn",
        message: `keeper tick failed (${failures} in a row): ${e?.message ?? e}`,
      });
    } finally {
      gauge("ksusd_tick_duration_seconds", (Date.now() - startedAt) / 1000);
      state.flush();
    }

    if (stopping || env.runOnce) break;

    // While paused, `withdraw_instant` drops to a 5-minute NAV bound
    // (withdraw_instant.rs) — the same 300s as the stock mainnet interval, so
    // at the configured cadence NAV reaches the cliff before the next settle
    // lands and instant withdrawals revert `NavStale` for the whole pause.
    // Halve the bound so it is met with room for the tick itself.
    const intervalSec = vault.paused
      ? Math.min(env.intervalSec, Math.floor(MAX_NAV_STALENESS_SECONDS_PAUSED / 2))
      : env.intervalSec;
    if (intervalSec !== lastIntervalSec) {
      log.info("tick interval changed", {
        interval_sec: intervalSec,
        configured_sec: env.intervalSec,
        reason: vault.paused ? "vault is paused — tighter NAV bound" : "vault is not paused",
      });
      lastIntervalSec = intervalSec;
    }
    await sleep(intervalSec * 1000);
  } while (!stopping);

  state.flush(true);
  log.info("keeper stopped", { ticks: tickNo });
}

main().catch((e) => {
  log.error("keeper failed to start", { error: e?.message ?? String(e) });
  process.exit(1);
});
