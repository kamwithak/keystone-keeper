/**
 * The rates the hedge decision depends on: perp funding, USDC lending and jitoSOL
 * staking. Each comes from a live source with a timeout, and says which.
 */

import { Connection } from "@solana/web3.js";
import { log } from "./obs.js";
import type { KeeperEnv } from "./env.js";
import type { KeeperState } from "./state.js";

/** settle.rs: FUNDING_APR_SANITY_BPS — outside this the program reverts. */
export const FUNDING_APR_SANITY_BPS = 50_000;
/** Cross-venue disagreement above this = one source is wrong; don't average. */
export const FUNDING_DISAGREEMENT_BPS = 1_000;

async function fetchJson<T>(url: string, timeoutMs: number): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export interface FundingSample {
  source: string;
  /** Annualized bps a short receives. Positive = longs pay shorts. */
  aprBps: number;
}

/**
 * Binance SOLUSDT. Reads the real funding interval from `premiumIndex`
 * rather than assuming 8h — Binance moved several pairs to 4h, and assuming
 * 8h would understate the APR by 2x.
 */
async function binanceFunding(timeoutMs: number): Promise<FundingSample> {
  const rows = await fetchJson<Array<{ fundingRate: string; fundingTime: number }>>(
    "https://fapi.binance.com/fapi/v1/fundingRate?symbol=SOLUSDT&limit=2",
    timeoutMs,
  );
  if (!Array.isArray(rows) || rows.length === 0) throw new Error("empty funding history");

  const last = rows[rows.length - 1];
  const rate = parseFloat(last.fundingRate);
  if (!Number.isFinite(rate)) throw new Error(`unparseable fundingRate "${last.fundingRate}"`);

  let intervalHours = 8;
  if (rows.length >= 2) {
    const dtH = (rows[1].fundingTime - rows[0].fundingTime) / 3_600_000;
    if (dtH >= 0.5 && dtH <= 24) intervalHours = dtH;
  }
  const periodsPerYear = (24 / intervalHours) * 365;
  return { source: "binance", aprBps: Math.round(rate * periodsPerYear * 10_000) };
}

/**
 * OKX SOL-USDT-SWAP, a second source so that one feed cannot steer the vault.
 *
 * Uses `settFundingRate`, the rate that was paid. OKX's `fundingRate` is a forecast
 * of the next one, while Binance reports settled rates, so comparing those two
 * looks like a large disagreement that is not there.
 */
async function okxFunding(timeoutMs: number): Promise<FundingSample> {
  const body = await fetchJson<{
    data?: Array<{
      fundingRate: string;
      settFundingRate?: string;
      fundingTime: string;
      nextFundingTime: string;
      prevFundingTime?: string;
    }>;
  }>("https://www.okx.com/api/v5/public/funding-rate?instId=SOL-USDT-SWAP", timeoutMs);

  const row = body.data?.[0];
  if (!row) throw new Error("empty funding response");

  const raw = row.settFundingRate ?? row.fundingRate;
  const rate = parseFloat(raw);
  if (!Number.isFinite(rate)) throw new Error(`unparseable settFundingRate "${raw}"`);

  // Interval from the settlement cadence, not from now -> next.
  let intervalHours = 8;
  const dtH =
    row.prevFundingTime !== undefined
      ? (Number(row.fundingTime) - Number(row.prevFundingTime)) / 3_600_000
      : (Number(row.nextFundingTime) - Number(row.fundingTime)) / 3_600_000;
  if (Number.isFinite(dtH) && dtH >= 0.5 && dtH <= 24) intervalHours = dtH;

  const periodsPerYear = (24 / intervalHours) * 365;
  return { source: "okx", aprBps: Math.round(rate * periodsPerYear * 10_000) };
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

export interface FundingReading {
  aprBps: number;
  samples: FundingSample[];
  /** True when only one source answered — the value is unconfirmed. */
  degraded: boolean;
}

/**
 * Median funding across sources, held inside the band `settle` accepts.
 *
 * This value moves the vault's funding average, which decides whether it hedges,
 * so it takes two sources and drops an outlier.
 */
export async function readFunding(env: KeeperEnv): Promise<FundingReading> {
  const settled = await Promise.allSettled([
    binanceFunding(env.fundingTimeoutMs),
    okxFunding(env.fundingTimeoutMs),
  ]);

  const samples: FundingSample[] = [];
  for (const r of settled) {
    if (r.status === "fulfilled") samples.push(r.value);
    else log.warn("funding source failed", { error: String(r.reason?.message ?? r.reason) });
  }
  if (samples.length === 0) throw new Error("all funding sources failed");

  const picked = selectFunding(samples);
  if (picked.degraded && samples.length === 2) {
    log.warn("funding sources disagree materially, using binance", {
      samples: samples.map((s) => `${s.source}=${s.aprBps}`),
    });
  }
  return { aprBps: clampFunding(picked.aprBps), samples, degraded: picked.degraded };
}

/**
 * Pure selection across samples — the part worth unit-testing.
 *
 * With two sources a "median" IS the midpoint, so a wide disagreement silently
 * produces a number NEITHER venue reported, and that number feeds the on-chain
 * EMA gating `open_position`. So past `FUNDING_DISAGREEMENT_BPS` we stop
 * averaging and fall back to the deeper book (Binance), flagged degraded.
 */
export function selectFunding(samples: FundingSample[]): { aprBps: number; degraded: boolean } {
  if (samples.length === 0) throw new Error("no funding samples");
  if (samples.length === 1) return { aprBps: samples[0].aprBps, degraded: true };

  const spread = Math.max(...samples.map((s) => s.aprBps)) - Math.min(...samples.map((s) => s.aprBps));
  if (spread > FUNDING_DISAGREEMENT_BPS) {
    const b = samples.find((s) => s.source === "binance") ?? samples[0];
    return { aprBps: b.aprBps, degraded: true };
  }
  return { aprBps: median(samples.map((s) => s.aprBps)), degraded: false };
}

function clampFunding(bps: number): number {
  if (Math.abs(bps) >= FUNDING_APR_SANITY_BPS) {
    const clamped = Math.sign(bps) * (FUNDING_APR_SANITY_BPS - 1);
    log.warn("funding outside the on-chain sanity band, clamping", { raw: bps, clamped });
    return clamped;
  }
  return bps;
}

// ── Yield inputs ─────────────────────────────────────────────────────────────

export interface YieldReading {
  lendApy: number;
  stakeApy: number;
  lendSource: string;
  stakeSource: string;
}

/**
 * USDC lending APY.
 *
 * Preference order, best first:
 *   1. env override (operator knows something we don't)
 *   2. REALIZED — measured from our own harvests. This is the truest possible
 *      input: what the vault actually earned, net of everything.
 *   3. Kamino's public reserve metrics
 *   4. a conservative constant
 */
export async function readLendApy(env: KeeperEnv, state: KeeperState | undefined, reserve: string): Promise<{ apy: number; source: string }> {
  if (env.lendApyOverride !== undefined) return { apy: env.lendApyOverride, source: "env" };

  const realized = state?.data.realizedLendApy;
  if (realized !== undefined && realized > 0) return { apy: realized, source: "realized" };

  try {
    // The endpoint returns `{ reserve, history: [{ timestamp, metrics }] }`.
    //
    // A seven-day median, because this reserve's rate spikes with utilisation and a
    // mean follows the spikes.
    const body = await fetchJson<{
      history?: Array<{ timestamp: string; metrics?: { supplyInterestAPY?: string } }>;
    }>(
      `https://api.kamino.finance/kamino-market/7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF/reserves/${reserve}/metrics/history` +
        `?env=mainnet-beta&start=${new Date(Date.now() - 7 * 864e5).toISOString()}&end=${new Date().toISOString()}`,
      env.fundingTimeoutMs,
    );

    const series = (body.history ?? [])
      .map((r) => parseFloat(r.metrics?.supplyInterestAPY ?? ""))
      .filter((n) => Number.isFinite(n) && n >= 0 && n < 1);

    if (series.length > 0) {
      const sorted = [...series].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      const apy = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
      return { apy, source: "kamino-api" };
    }
    log.warn("kamino metrics returned no usable supplyInterestAPY rows");
  } catch (e: any) {
    log.debug("kamino metrics unavailable", { error: e?.message });
  }

  // Last resort. Deliberately conservative: under-stating the parked yield makes
  // the threshold rule slightly MORE willing to run the basis, which is the safe
  // direction for a number we could not measure.
  return { apy: 0.035, source: "default" };
}

/** jitoSOL staking APY, from how the stake pool's redemption rate has grown. */
async function readStakeApy(
  env: KeeperEnv,
  conn: Connection,
  state: KeeperState | undefined,
): Promise<{ apy: number; source: string }> {
  if (env.stakeApyOverride !== undefined) return { apy: env.stakeApyOverride, source: "env" };

  try {
    const { getJitosolSolRatio } = await import("./stake-pool.js");
    const ratio = await getJitosolSolRatio(conn);
    // The pool ratio is a cumulative index, not a rate, so the reading is fed
    // to the keeper's own baseline and the APY comes from the drift between
    // samples. `noteStakeRatio` returns undefined until a full window has
    // closed (see STAKE_SAMPLE_MIN_SEC) — roughly the keeper's first three days
    // — and on devnet, where the ratio is a constant mock, it never resolves.
    const realized = state?.noteStakeRatio(ratio);
    if (realized !== undefined) return { apy: realized, source: "drift" };
  } catch (e: any) {
    log.debug("jito stake pool read failed", { error: e?.message });
  }

  // jitoSOL's published pool APY, until enough samples exist to measure it. It is
  // the pool's rate, not Solana's higher network rate, which the vault does not
  // receive: overstating staking would hold a hedge that does not pay.
  return { apy: 0.0494, source: "default" };
}

export async function readYields(
  env: KeeperEnv,
  conn: Connection,
  state: KeeperState | undefined,
  kaminoReserve: string,
): Promise<YieldReading> {
  const [lend, stake] = await Promise.all([
    readLendApy(env, state, kaminoReserve),
    readStakeApy(env, conn, state),
  ]);
  return {
    lendApy: lend.apy,
    stakeApy: stake.apy,
    lendSource: lend.source,
    stakeSource: stake.source,
  };
}
