/**
 * Duty registry + runner.
 *
 * The central refactor: a duty PLANS (returns instructions), it never sends.
 * One runner owns sending, so simulation, priority fees, retries, dry-run,
 * in-flight tracking and metrics are implemented once instead of per-duty —
 * and a new duty gets all of them for free.
 */

import {
  type AddressLookupTableAccount,
  Connection,
  Keypair,
  PublicKey,
  TransactionInstruction,
} from "@solana/web3.js";
import type { Program } from "@coral-xyz/anchor";
import type { KeeperEnv } from "./env.js";
import type { KeeperState } from "./state.js";
import type { YieldReading } from "./rates.js";
import type { KaminoConfig } from "./kamino.js";
import type { PhoenixConfig } from "./phoenix.js";
import type { VaultView } from "./vault.js";
import { RetriesExhaustedError, TerminalTxError, resolveSignature, sendAndConfirm, simulate } from "./tx.js";
import { alert } from "./alert.js";
import { auditTx, gauge, incr, log, setDuty } from "./obs.js";

/** Per-tick context handed to every duty. */
export interface TickCtx {
  env: KeeperEnv;
  conn: Connection;
  program: Program;
  programId: PublicKey;
  keeper: Keypair;
  state: KeeperState;
  network: string;
  kamino: KaminoConfig;
  /**
   * The vault's own lookup table (`VAULT_LOOKUP_TABLE`), merged into every
   * action. Without it the one-transaction hedge open does not fit on every
   * Jupiter route — see `src/lib/lookup-table.ts`.
   */
  vaultLookupTable?: AddressLookupTableAccount;
  /** Resolved lazily and best-effort; undefined if the venue is unreachable.
   *  Only the perp duties need it, so a Phoenix outage must not stop a parked
   *  vault from settling. */
  phoenix?: PhoenixConfig;

  /** Current vault view. Refreshed by the runner after any duty that writes. */
  vault: VaultView;
  vaultUsdcAta: PublicKey;
  /** The vault's jitoSOL ATA — where the spot leg of the hedge is held. */
  vaultJitosolAta: PublicKey;
  /** Re-read the vault and update `ctx.vault`. */
  refreshVault: () => Promise<VaultView>;

  /**
   * A margin top-up that `margin-health` wanted but could not fund from idle.
   *
   * Set earlier in the tick and read by `kamino-idle`, which runs later and owns
   * every Kamino movement — so the unlend is planned by the one planner rather
   * than two duties both reaching for the same dollars.
   */
  marginNeedUsdc?: bigint;

  /** Funding APR in bps for this tick, if it could be read. */
  fundingAprBps?: number;
  /** Lending and staking rates for this tick. Both feed the regime threshold,
   *  so they are resolved once per tick rather than per duty. Undefined only if
   *  the read threw; the readers themselves fall back internally. */
  yields?: YieldReading;
  /** True when write duties must be skipped (kill file present). */
  readOnly: boolean;
  nowSec: number;
}

/** One submittable unit of work. */
export interface Action {
  label: string;
  ixs: TransactionInstruction[];
  meta?: Record<string, unknown>;
  /**
   * Address lookup tables this action's transaction must compile against.
   *
   * Only the perp duties set this: an `open_position` carrying a Jupiter route
   * is ~50 accounts and does not fit without the route's own tables. Leaving it
   * undefined compiles a plain v0 message, which is what every other duty wants.
   */
  lookupTables?: AddressLookupTableAccount[];
  /** Called after this action confirms — for state bookkeeping. */
  onConfirmed?: (signature: string) => void | Promise<void>;
}

export interface Duty {
  name: string;
  /** Skip cheaply: feature flag, wrong mode, cadence not due. */
  enabled(ctx: TickCtx): boolean;
  /** Read-only: inspect state and return zero or more actions. */
  plan(ctx: TickCtx): Promise<Action[]>;
  /** A failure here aborts the rest of the tick. */
  critical?: boolean;
  /**
   * Independent cadence, e.g. harvest 24h, reserve 1h. A function when the
   * cadence depends on posture — a duty an operator is actively waiting on
   * should not stay on its idle-state schedule.
   */
  minIntervalSec?: number | ((ctx: TickCtx) => number);
  /** True when this duty mutates chain state (runner refreshes the vault). */
  writes?: boolean;
}

export type SkipReason = "disabled" | "read-only" | "not-due" | "in-flight" | "no-actions";

export interface DutyOutcome {
  duty: string;
  planned: number;
  sent: number;
  skipped: boolean;
  /**
   * Why nothing happened, so that "nothing was due" and "this duty is switched
   * off" do not look the same in the log.
   */
  reason?: SkipReason;
  error?: string;
}

/**
 * Last reason logged per duty, so a steady state is stated once rather than
 * every tick. Fourteen duties on a 300s tick is a line every twenty seconds,
 * which trains people to stop reading the log — the opposite of the goal.
 */
const lastReason = new Map<string, SkipReason | "ran">();

function noteReason(duty: string, reason: SkipReason | "ran", quiet = false): void {
  const prev = lastReason.get(duty);
  if (prev !== reason) {
    lastReason.set(duty, reason);
    // "ran" is recorded but not announced — the action log already says that.
    // It has to be recorded rather than cleared, or a duty that alternates
    // (anything whose minIntervalSec exceeds the tick: harvest, attest_nav)
    // looks new on every idle tick and logs on half of all of them, which is
    // the per-tick noise this dedupe exists to avoid.
    if (reason !== "ran" && !quiet) {
      log.info("duty idle", { duty, reason, was: prev ?? "first-tick" });
    }
  }
  if (reason !== "ran") log.debug("duty skipped", { duty, reason });
}

/**
 * Resolve a signature recorded before a crash or timeout.
 *
 * Returning `false` blocks this duty for the tick. That is the whole
 * idempotency guarantee: we would rather skip a duty than risk a second
 * `lend_idle_usdc` for an amount that already moved.
 */
async function inflightClear(ctx: TickCtx, duty: string): Promise<boolean> {
  const rec = ctx.state.getInflight(duty);
  if (!rec) return true;

  const status = await resolveSignature(ctx.conn, rec.signature, rec.lastValidBlockHeight);
  switch (status) {
    case "landed":
      log.info("in-flight tx landed while we were away", { duty, signature: rec.signature });
      ctx.state.clearInflight(duty);
      ctx.state.noteRun(duty);
      return false; // it already happened this cycle; re-plan next tick
    case "failed":
      log.warn("in-flight tx reverted; re-planning", { duty, signature: rec.signature });
      ctx.state.clearInflight(duty);
      return true;
    case "expired":
      log.info("in-flight tx expired unlanded; re-planning", { duty, signature: rec.signature });
      ctx.state.clearInflight(duty);
      return true;
    case "pending":
      log.warn("in-flight tx still pending — skipping duty to avoid a double-submit", {
        duty,
        signature: rec.signature,
      });
      return false;
  }
}

async function runAction(ctx: TickCtx, duty: Duty, action: Action): Promise<boolean> {
  const { env } = ctx;
  const lookupTables = [
    ...(action.lookupTables ?? []),
    ...(ctx.vaultLookupTable ? [ctx.vaultLookupTable] : []),
  ];

  if (env.mode === "dry-run") {
    log.info(`plan  ${action.label}`, { duty: duty.name, ...action.meta });
    return false;
  }

  if (env.mode === "simulate") {
    try {
      const sim = await simulate(ctx.conn, ctx.keeper, action.ixs, lookupTables);
      log.info(`simulate ok  ${action.label}`, {
        duty: duty.name,
        compute_units: sim.computeUnits,
        ...action.meta,
      });
    } catch (e: any) {
      log.error(`simulate FAILED  ${action.label}`, {
        duty: duty.name,
        error: e?.message,
        logs: e instanceof TerminalTxError ? e.logs.slice(-8) : undefined,
      });
      throw e;
    }
    return false;
  }

  const res = await sendAndConfirm(ctx.conn, ctx.keeper, action.ixs, env, {
    label: action.label,
    lookupTables,
    onSent: (signature, lastValidBlockHeight) => {
      // Recorded and flushed BEFORE confirmation — this is the window a crash
      // would otherwise turn into a double-submit.
      ctx.state.recordInflight({
        duty: duty.name,
        label: action.label,
        signature,
        lastValidBlockHeight,
        sentAt: Math.floor(Date.now() / 1000),
      });
    },
  });

  ctx.state.clearInflight(duty.name);
  auditTx({ duty: duty.name, label: action.label, signature: res.signature, slot: res.slot });
  incr("ksusd_tx_confirmed_total");
  await action.onConfirmed?.(res.signature);
  return true;
}

/** Run one duty end to end. Never throws unless the duty is critical. */
export async function runDuty(ctx: TickCtx, duty: Duty): Promise<DutyOutcome> {
  setDuty(duty.name);
  const outcome: DutyOutcome = { duty: duty.name, planned: 0, sent: 0, skipped: false };

  try {
    const skip = (reason: SkipReason, quiet = false): DutyOutcome => {
      outcome.skipped = true;
      outcome.reason = reason;
      noteReason(duty.name, reason, quiet);
      return outcome;
    };

    if (!duty.enabled(ctx)) return skip("disabled");
    if (duty.writes && ctx.readOnly) {
      // Already stated on its own line; `quiet` stops a second one saying the
      // same thing, for every write duty, on every tick the switch is on.
      log.info("kill switch active — skipping write duty", { duty: duty.name });
      return skip("read-only", true);
    }
    const minInterval =
      typeof duty.minIntervalSec === "function" ? duty.minIntervalSec(ctx) : duty.minIntervalSec;
    if (minInterval && !ctx.state.dueFor(duty.name, minInterval, ctx.nowSec)) {
      return skip("not-due");
    }
    if (duty.writes && !(await inflightClear(ctx, duty.name))) return skip("in-flight");

    const actions = await duty.plan(ctx);
    outcome.planned = actions.length;
    if (actions.length === 0) {
      outcome.reason = "no-actions";
      noteReason(duty.name, "no-actions");
      return outcome;
    }
    noteReason(duty.name, "ran");

    for (const action of actions) {
      if (await runAction(ctx, duty, action)) outcome.sent++;
    }

    ctx.state.noteRun(duty.name, ctx.nowSec);
    if (outcome.sent > 0 && duty.writes) await ctx.refreshVault();
    return outcome;
  } catch (e: any) {
    outcome.error = e?.message ?? String(e);
    incr("ksusd_duty_failures_total");

    // A revert is a bug or a changed precondition — page. A retry exhaustion is
    // usually congestion — warn and try again next tick.
    const terminal = e instanceof TerminalTxError;
    const exhausted = e instanceof RetriesExhaustedError;
    await alert({
      key: `duty-${duty.name}`,
      severity: terminal || duty.critical ? "page" : "warn",
      message: `duty ${duty.name} failed: ${outcome.error}`,
      fields: {
        terminal,
        exhausted,
        code: terminal ? (e as TerminalTxError).code : undefined,
        logs: terminal ? (e as TerminalTxError).logs.slice(-6) : undefined,
      },
    });

    if (duty.critical) throw e;
    return outcome;
  } finally {
    setDuty(undefined);
  }
}

/** Run duties in order. A critical failure aborts the remainder of the tick. */
export async function runTick(ctx: TickCtx, duties: Duty[]): Promise<DutyOutcome[]> {
  const outcomes: DutyOutcome[] = [];
  for (const duty of duties) {
    outcomes.push(await runDuty(ctx, duty));
  }
  gauge("ksusd_duties_run", outcomes.filter((o) => !o.skipped).length);
  return outcomes;
}
