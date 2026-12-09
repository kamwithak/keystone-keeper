/**
 * What the keeper remembers between restarts.
 *
 * The important part is `inflight`. A transaction can time out and still land, and
 * a keeper that planned again from a slightly old read would send it twice. So the
 * signature is recorded before it is sent, and a duty with an unresolved signature
 * is not planned again. That is what makes `kill -9` in mid-send safe.
 *
 * Writes go to a temporary file that is then renamed, so a crash cannot leave half
 * a file behind.
 */

import { existsSync, readFileSync, renameSync, writeFileSync, unlinkSync } from "fs";
import { stakeApyFromDrift } from "./policy.js";
import { log } from "./obs.js";

export interface InflightRecord {
  duty: string;
  label: string;
  signature: string;
  lastValidBlockHeight: number;
  sentAt: number;
}

export interface StateData {
  version: 1;
  /** Unresolved sends, keyed by duty. At most one per duty. */
  inflight: Record<string, InflightRecord>;
  /** Unix seconds of the last successful run, keyed by duty. */
  lastRunAt: Record<string, number>;
  /** Unix seconds of the last alert per "key:severity". */
  alertsSentAt: Record<string, number>;
  /** Last completed harvest, for cadence + realized-APY measurement. */
  lastHarvest?: {
    at: number;
    principalUsdc: string;
    interestUsdc: string;
    /** Seconds the principal had been lent — the denominator for realized APY. */
    heldSec: number;
  };
  /** Rolling realized USDC lending APY (fraction), measured from harvests. */
  realizedLendApy?: number;
  /**
   * Baseline jitoSOL/SOL index sample. The stake-pool ratio is cumulative, so a
   * single reading says nothing about the rate — only its drift over time does,
   * which is why the baseline has to survive across ticks.
   */
  stakeSample?: { at: number; ratio: number };
  /** Rolling realized jitoSOL staking APY (fraction), from stake-pool drift. */
  realizedStakeApy?: number;
  /** Last observed share price, to detect drops between ticks. */
  lastSharePrice1e9?: string;
  /** Consecutive tick failures — drives the "keeper is wedged" page. */
  consecutiveTickFailures: number;
  /**
   * Unix seconds of the last add-to-position the regime duty declined. While
   * recent, `kamino-idle` stops holding idle for an add: a decline that repeats
   * every tick (venue capacity or the size cap used up) would otherwise leave
   * new deposits unlent, earning nothing.
   */
  addDeclinedAt?: number;
}

function emptyState(): StateData {
  return {
    version: 1,
    inflight: {},
    lastRunAt: {},
    alertsSentAt: {},
    consecutiveTickFailures: 0,
  };
}

export class KeeperState {
  readonly path: string;
  data: StateData;
  private dirty = false;

  private constructor(path: string, data: StateData) {
    this.path = path;
    this.data = data;
  }

  static load(path: string): KeeperState {
    if (!existsSync(path)) return new KeeperState(path, emptyState());
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as StateData;
      if (parsed.version !== 1) throw new Error(`unsupported state version ${parsed.version}`);
      // Tolerate older files missing newer fields.
      return new KeeperState(path, { ...emptyState(), ...parsed });
    } catch (e: any) {
      // A corrupt state file must not wedge the keeper, but losing in-flight
      // tracking is a real (small) double-submit risk — so say so loudly.
      log.error("state file unreadable, starting fresh — in-flight tracking lost for this restart", {
        path,
        error: e?.message,
      });
      return new KeeperState(path, emptyState());
    }
  }

  markDirty(): void {
    this.dirty = true;
  }

  /** Atomic write. Call after every state mutation that must survive a crash. */
  flush(force = false): void {
    if (!this.dirty && !force) return;
    const tmp = `${this.path}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(this.data, null, 2) + "\n");
      renameSync(tmp, this.path);
      this.dirty = false;
    } catch (e: any) {
      log.error("state flush failed", { path: this.path, error: e?.message });
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {
        /* best effort */
      }
    }
  }

  // ── In-flight tracking ──

  getInflight(duty: string): InflightRecord | undefined {
    return this.data.inflight[duty];
  }

  /** Record a send BEFORE awaiting confirmation, and flush immediately. */
  recordInflight(rec: InflightRecord): void {
    this.data.inflight[rec.duty] = rec;
    this.dirty = true;
    this.flush();
  }

  clearInflight(duty: string): void {
    if (this.data.inflight[duty] === undefined) return;
    delete this.data.inflight[duty];
    this.dirty = true;
    this.flush();
  }

  // ── Duty cadence ──

  lastRun(duty: string): number | undefined {
    return this.data.lastRunAt[duty];
  }

  noteRun(duty: string, at = Math.floor(Date.now() / 1000)): void {
    this.data.lastRunAt[duty] = at;
    this.dirty = true;
  }

  forgetRun(duty: string): void {
    delete this.data.lastRunAt[duty];
    this.dirty = true;
  }

  /** True when `minIntervalSec` has elapsed since this duty last ran. */
  dueFor(duty: string, minIntervalSec: number, now = Math.floor(Date.now() / 1000)): boolean {
    const last = this.lastRun(duty);
    return last === undefined || now - last >= minIntervalSec;
  }

  // ── Harvest bookkeeping ──

  /**
   * Record a completed harvest and fold it into the rolling realized APY.
   * This is the truest available input to the lend-vs-park threshold: it is
   * what the vault actually earned, not a published headline rate.
   */
  noteHarvest(principalUsdc: bigint, interestUsdc: bigint, heldSec: number): void {
    const at = Math.floor(Date.now() / 1000);
    this.data.lastHarvest = {
      at,
      principalUsdc: principalUsdc.toString(),
      interestUsdc: interestUsdc.toString(),
      heldSec,
    };
    if (principalUsdc > 0n && heldSec > 60) {
      const apy = (Number(interestUsdc) / Number(principalUsdc)) * (31_536_000 / heldSec);
      if (Number.isFinite(apy) && apy >= 0 && apy < 10) {
        // EWMA — one harvest shouldn't swing the threshold rule.
        const prev = this.data.realizedLendApy;
        this.data.realizedLendApy = prev === undefined ? apy : prev * 0.7 + apy * 0.3;
      }
    }
    this.dirty = true;
  }

  /**
   * Fold a jitoSOL/SOL index observation into the realized staking APY and
   * return the rate currently in use, if there is one.
   *
   * The counterpart to `noteHarvest`: the threshold compares lending with
   * staking, so it needs a live reading of both.
   *
   * Re-baselines only when a window actually closes, so drift accumulates
   * across ticks instead of being reset by every observation.
   */
  noteStakeRatio(ratio: number, nowSec = Math.floor(Date.now() / 1000)): number | undefined {
    if (!Number.isFinite(ratio) || ratio <= 0) return this.data.realizedStakeApy;

    const prev = this.data.stakeSample;
    if (!prev) {
      this.data.stakeSample = { at: nowSec, ratio };
      this.dirty = true;
      return this.data.realizedStakeApy;
    }

    const apy = stakeApyFromDrift({ prevRatio: prev.ratio, prevAt: prev.at, ratio, at: nowSec });
    if (apy !== undefined) {
      // EWMA — one epoch's step shouldn't swing the threshold, same as harvests.
      const cur = this.data.realizedStakeApy;
      this.data.realizedStakeApy = cur === undefined ? apy : cur * 0.7 + apy * 0.3;
      this.data.stakeSample = { at: nowSec, ratio };
      this.dirty = true;
    }
    return this.data.realizedStakeApy;
  }

  noteAddDeclined(nowSec: number): void {
    this.data.addDeclinedAt = nowSec;
    this.dirty = true;
  }

  /** True within `windowSec` of the last declined add. */
  addDeclinedRecently(nowSec: number, windowSec = 3_600): boolean {
    const at = this.data.addDeclinedAt;
    return at !== undefined && nowSec - at < windowSec;
  }

  lastHarvestAt(): number | undefined {
    return this.data.lastHarvest?.at;
  }

  // ── Tick health ──

  noteTickOk(): void {
    if (this.data.consecutiveTickFailures !== 0) {
      this.data.consecutiveTickFailures = 0;
      this.dirty = true;
    }
  }

  noteTickFailed(): number {
    this.data.consecutiveTickFailures += 1;
    this.dirty = true;
    return this.data.consecutiveTickFailures;
  }
}
