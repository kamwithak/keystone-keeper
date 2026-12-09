#!/usr/bin/env npx tsx
/**
 * Refresh `data/phoenix_funding_daily.csv` from Phoenix's public API.
 *
 *   npm run backtest:fetch
 *
 * `fundingRatePercentage` is a percentage per interval, and the interval is an
 * hour. `fundingPeriodSeconds` is only how often it settles, so it does not come
 * into it. Times are in milliseconds; given seconds, the API returns an empty
 * list without an error.
 *
 *   daily rate = mean(fundingRatePercentage / 100) × intervals per year
 *
 * Positive means longs pay shorts, which is the vault being paid.
 */

import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "data");
const OUT = path.join(DATA_DIR, "phoenix_funding_daily.csv");

const API = process.env.PHOENIX_API || "https://perp-api.phoenix.trade";
const SYMBOL = process.env.PHOENIX_SYMBOL ?? "SOL";
const SECONDS_PER_YEAR = 31_536_000;
const MAX_LIMIT = 10_000;
const MAX_RANGE_DAYS = 365;

async function getJson<T>(url: string, timeoutMs = 120_000): Promise<T> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(t);
  }
}

/** Read the accrual cadence off the venue rather than assuming hourly. */
async function fundingCadence(): Promise<{ interval: number; period: number; capPct: number }> {
  const ex = await getJson<{
    markets: Array<{
      symbol: string;
      fundingIntervalSeconds: number;
      fundingPeriodSeconds: number;
      maxFundingRatePerIntervalPercentage: number;
    }>;
  }>(`${API}/v1/view/exchange`);
  const m = ex.markets.find((x) => x.symbol === SYMBOL);
  if (!m) throw new Error(`no ${SYMBOL} market in /v1/view/exchange`);
  return {
    interval: m.fundingIntervalSeconds,
    period: m.fundingPeriodSeconds,
    capPct: m.maxFundingRatePerIntervalPercentage,
  };
}

interface Day {
  date: string;
  apr: number;
  n: number;
}

/** Walk backwards in <=1y windows until the market's first print. */
async function fetchAll(): Promise<Array<{ ts: number; rate: number }>> {
  const seen = new Map<number, number>();
  let end = Math.floor(Date.now() / 1000);
  for (let page = 0; page < 20; page++) {
    const start = end - MAX_RANGE_DAYS * 86_400;
    const res = await getJson<{ rates: Array<{ timestamp: number | string; fundingRatePercentage: string }> }>(
      `${API}/v1/funding/${SYMBOL}/rates?startTime=${start * 1000}&endTime=${end * 1000}&limit=${MAX_LIMIT}`,
    );
    if (!res.rates?.length) break;
    let oldest = end;
    for (const r of res.rates) {
      const ts = typeof r.timestamp === "string" ? Math.floor(Date.parse(r.timestamp) / 1000) : r.timestamp;
      const rate = parseFloat(r.fundingRatePercentage) / 100; // percent -> fraction, per interval
      if (!Number.isFinite(ts) || !Number.isFinite(rate)) continue;
      seen.set(ts, rate);
      if (ts < oldest) oldest = ts;
    }
    console.log(`  page ${page + 1}: ${res.rates.length} prints, oldest ${new Date(oldest * 1000).toISOString()}`);
    // A page that came back short of the limit reached the start of history.
    if (res.rates.length < MAX_LIMIT) break;
    end = oldest - 1;
  }
  return [...seen.entries()].map(([ts, rate]) => ({ ts, rate })).sort((a, b) => a.ts - b.ts);
}

function readExisting(): Map<string, Day> {
  const rows = new Map<string, Day>();
  if (!fs.existsSync(OUT)) return rows;
  for (const line of fs.readFileSync(OUT, "utf8").split("\n")) {
    if (!line.trim() || line.startsWith("#") || line.startsWith("date,")) continue;
    const [date, apr, n] = line.split(",");
    const day = { date, apr: parseFloat(apr), n: parseInt(n, 10) };
    if (date && Number.isFinite(day.apr)) rows.set(date, day);
  }
  return rows;
}

async function main(): Promise<void> {
  fs.mkdirSync(DATA_DIR, { recursive: true });

  const { interval, period, capPct } = await fundingCadence();
  const periodsPerYear = SECONDS_PER_YEAR / interval;
  console.log(`${SYMBOL}: accrues every ${interval}s, settles every ${period}s -> annualize x${periodsPerYear}`);

  const pts = await fetchAll();
  if (!pts.length) throw new Error("no funding prints returned — check that startTime is in MILLISECONDS");

  const maxPct = Math.max(...pts.map((p) => Math.abs(p.rate) * 100));
  console.log(`  ${pts.length} prints, largest |rate| ${maxPct.toFixed(4)}% vs the ${capPct.toFixed(4)}% per-interval cap`);
  if (maxPct > capPct) throw new Error(`a print exceeds the venue's own per-interval cap — the unit reading is wrong`);

  const byDate = new Map<string, number[]>();
  for (const p of pts) {
    const date = new Date(p.ts * 1000).toISOString().slice(0, 10);
    (byDate.get(date) ?? byDate.set(date, []).get(date)!).push(p.rate);
  }

  const merged = readExisting();
  for (const [date, rates] of byDate) {
    const prev = merged.get(date);
    if (prev && rates.length < prev.n) continue; // keep the fuller sample
    merged.set(date, { date, apr: (rates.reduce((a, b) => a + b, 0) / rates.length) * periodsPerYear, n: rates.length });
  }

  const days = [...merged.values()].sort((a, b) => a.date.localeCompare(b.date));
  const header = [
    `# Phoenix ${SYMBOL} perp daily funding APR, read from the venue. No proxy, no scale factor.`,
    `# apr = mean(fundingRatePercentage/100 on that UTC day) x ${periodsPerYear}. The print is the rate`,
    `# APPLIED PER ${interval}s INTERVAL; the ${period}s period is the settlement cadence, not a second`,
    `# normalization. See fetch-funding.ts.`,
    `# Positive = longs pay shorts.`,
    `# Source: ${API}/v1/funding/${SYMBOL}/rates (startTime/endTime in MILLISECONDS).`,
    "date,apr,n_records",
  ].join("\n");
  fs.writeFileSync(OUT, `${header}\n${days.map((d) => `${d.date},${d.apr.toFixed(6)},${d.n}`).join("\n")}\n`);

  const full = days.filter((d) => d.n >= 24);
  const mean = (xs: Day[]) => xs.reduce((a, b) => a + b.apr, 0) / (xs.length || 1);
  const sorted = [...full].sort((a, b) => a.apr - b.apr);
  console.log(`\nwrote ${days.length} days -> ${path.relative(process.cwd(), OUT)}`);
  console.log(`  range         ${days[0].date} .. ${days[days.length - 1].date}`);
  console.log(`  mean APR      ${(mean(days) * 100).toFixed(2)}%   (complete days: ${(mean(full) * 100).toFixed(2)}%, n=${full.length})`);
  console.log(`  median day    ${(sorted[Math.floor(sorted.length / 2)].apr * 100).toFixed(2)}%`);
  console.log(`  positive days ${((days.filter((d) => d.apr > 0).length / days.length) * 100).toFixed(1)}%`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
