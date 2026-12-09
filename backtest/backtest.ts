#!/usr/bin/env npx tsx
/**
 * The ksUSD backtest, one step per day, on funding measured on Phoenix itself.
 *
 *   npm run backtest
 *   npm run backtest -- --start=2025-11-19 --end=2026-08-31
 *   HYSTERESIS=0 npm run backtest      # any of the DEFAULTS below can be swept
 *
 * Each day the vault is hedged or parked, decided by a 7-day average of funding
 * against a threshold with a band around it, as the keeper does it.
 *
 *   hedged   jitoSOL earns staking and the short earns funding; margin earns nothing
 *   parked   everything is lent on Kamino
 *
 * Either way a slice of the vault stays in raw USDC for instant withdrawals.
 */

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const env = (name: string, fallback: number): number => Number(process.env[name] ?? fallback);

/**
 * Every rate is a fraction per year and every weight a fraction of the vault.
 *
 * The staking, lending and threshold numbers move together: the threshold is the
 * funding rate at which hedging and lending pay the same, so changing a rate
 * without it makes the run incoherent.
 */
export const DEFAULTS = {
  /** jitoSOL's pool APY, after commission and Jito's fee. Solana's network rate is higher, and not what the vault earns. */
  stakeApy: env("STAKE_APY", 0.0494),
  /** Kamino USDC supply rate, 7-day median on 13 Oct 2026, without the incentives the vault does not collect. */
  lendApr: env("LEND_APR", 0.0451),
  /** Funding at which the hedge breaks even with lending. */
  threshold: env("THRESHOLD", 0.0012),
  /** Distance from the threshold, either side, before the vault switches. */
  hysteresis: env("HYSTERESIS", 0.03),
  /** Days in the funding average the switch is decided on. */
  smoothDays: env("SMOOTH_DAYS", 7),
  /** Held back from the hedge for withdrawals. `bufferRaw` of it earns nothing; the rest is lent. */
  buffer: env("BUFFER", 0.1),
  bufferRaw: env("BUFFER_RAW", 0.02),
  /** USDC margin as a share of deployed capital: about 10x on the short. */
  margin: env("MARGIN", 0.091),
  /** Perp fees, opening and closing, spread over the year. */
  perpFees: env("PERP_FEES", 0.001),
  /** One switch, either way: 5 bps taker fee, 10 bps perp slippage, 5 bps swap. */
  switchCost: env("SWITCH_COST", 0.002),
  /** Share of gains taken, above a high-water mark that itself rises at `hurdleApr`. */
  perfFee: env("PERF_FEE", 0.2),
  hurdleApr: env("HURDLE_APR", 0.0451),
  /** The mark stops rising this far above the vault. `MAX_HURDLE_GAP_BPS` in the program. */
  maxHurdleGap: 0.05,
};
export type Params = typeof DEFAULTS;

export interface Day {
  date: string;
  fundingApr: number;
}

/** Phoenix SOL-PERP funding by day. Days with missing hours are left out rather than scaled up. */
export function loadFunding(start: string, end: string): Day[] {
  return readFileSync(new URL("./data/phoenix_funding_daily.csv", import.meta.url), "utf8")
    .split("\n")
    .filter((line) => /^\d{4}-/.test(line))
    .map((line) => line.split(","))
    .filter(([date, , hours]) => Number(hours) >= 24 && date >= start && date <= end)
    .map(([date, apr]) => ({ date, fundingApr: Number(apr) }));
}

export interface Result {
  days: number;
  grossApy: number;
  netApy: number;
  /** What $100 becomes, net. */
  endValue: number;
  maxDrawdown: number;
  hedgedShare: number;
  switches: number;
  worstMonth: { month: string; ret: number };
}

export function runBacktest(days: Day[], p: Params = DEFAULTS): Result {
  const deployed = 1 - p.buffer;
  const basis = deployed * (1 - p.margin);
  const lentBuffer = p.buffer - p.bufferRaw;

  let gross = 1;
  let net = 1;
  let peak = 1;
  let maxDrawdown = 0;
  let highWater = 1;
  let hedged: boolean | undefined;
  let hedgedDays = 0;
  let switches = 0;
  const months = new Map<string, number>();

  days.forEach((day, i) => {
    const window = days.slice(Math.max(0, i - p.smoothDays + 1), i + 1);
    const funding = window.reduce((sum, d) => sum + d.fundingApr, 0) / window.length;
    const want = funding >= p.threshold + (hedged ? -p.hysteresis : p.hysteresis);

    const apr = want
      ? basis * (p.stakeApy + day.fundingApr - p.perpFees) + lentBuffer * p.lendApr
      : (1 - p.bufferRaw) * p.lendApr;
    let ret = apr / 365;
    if (hedged !== undefined && want !== hedged) {
      ret -= p.switchCost;
      switches++;
    }
    hedged = want;
    if (hedged) hedgedDays++;

    gross *= 1 + ret;
    const month = day.date.slice(0, 7);
    months.set(month, (months.get(month) ?? 0) + ret);

    // The fee, as `accrue_perf_fees` takes it: the mark rises first, then the
    // gain above it is charged and the mark moves up to the vault.
    net *= 1 + ret;
    const ceiling = net * (1 + p.maxHurdleGap);
    if (highWater < ceiling) highWater = Math.min(highWater * (1 + p.hurdleApr / 365), ceiling);
    if (net > highWater) {
      net -= (net - highWater) * p.perfFee;
      highWater = net;
    }
    peak = Math.max(peak, net);
    maxDrawdown = Math.min(maxDrawdown, net / peak - 1);
  });

  const annual = (value: number) => value ** (365 / days.length) - 1;
  const [month, ret] = [...months].reduce((worst, m) => (m[1] < worst[1] ? m : worst));
  return {
    days: days.length,
    grossApy: annual(gross),
    netApy: annual(net),
    endValue: net * 100,
    maxDrawdown,
    hedgedShare: hedgedDays / days.length,
    switches,
    worstMonth: { month, ret },
  };
}

/** Every complete month Phoenix had quoted a SOL perp when the result was published. */
export const PUBLISHED = { start: "2025-11-19", end: "2026-09-30" };

function main(): void {
  const arg = (name: string, fallback: string) =>
    process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;
  const days = loadFunding(arg("start", PUBLISHED.start), arg("end", PUBLISHED.end));
  const r = runBacktest(days);
  const pct = (x: number, digits = 2) => `${(x * 100).toFixed(digits)}%`;

  console.log(`ksUSD on Phoenix funding, ${days[0].date} to ${days[days.length - 1].date} (${r.days} days)\n`);
  console.log(`  net APY        ${pct(r.netApy)}   (${pct(r.grossApy)} before fees)`);
  console.log(`  lending        ${pct(DEFAULTS.lendApr)}   holding USDC in Kamino instead`);
  console.log(`  $100 becomes   $${r.endValue.toFixed(2)}`);
  console.log(`  max drawdown   ${pct(r.maxDrawdown, 3)}`);
  console.log(`  hedged         ${pct(r.hedgedShare, 1)} of days, ${r.switches} switches`);
  console.log(`  worst month    ${r.worstMonth.month}, ${pct(r.worstMonth.ret)}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
