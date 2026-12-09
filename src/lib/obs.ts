/**
 * Structured logging, metrics and the heartbeat.
 *
 * Logs are single-line JSON by default, with errors on stderr and transaction
 * signatures in full.
 */

import { appendFileSync, writeFileSync } from "fs";
import type { KeeperEnv } from "./env.js";

export type Level = "debug" | "info" | "warn" | "error";

const LEVEL_RANK: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

let json = true;
let tickId = 0;
let duty: string | undefined;
let minLevel: Level = "info";

export function configureLogging(env: Pick<KeeperEnv, "logJson">): void {
  json = env.logJson;
  minLevel = (process.env.KEEPER_LOG_LEVEL as Level) ?? "info";
  if (!LEVEL_RANK[minLevel]) minLevel = "info";
}

/** Tag every subsequent line with the tick number — one tick's lines correlate. */
export function beginTick(n: number): void {
  tickId = n;
  duty = undefined;
}

export function setDuty(name: string | undefined): void {
  duty = name;
}

/**
 * Lifecycle lines worth keeping beyond the platform's log retention. With every
 * warn and error, they are enough to reconstruct a month unattended: each
 * restart, each tick's outcome, each failure — about 5 MB over 30 days.
 */
const PERSISTED = new Set([
  "keeper starting",
  "keeper stopped",
  "keeper failed to start",
  "tick complete",
  "tick failed",
]);

function persist(level: Level, msg: string, line: string): void {
  const file = process.env.KEEPER_EVENT_FILE;
  if (!file) return;
  if (LEVEL_RANK[level] < LEVEL_RANK.warn && !PERSISTED.has(msg) && !msg.startsWith("SIG")) return;
  try {
    appendFileSync(file, line + "\n");
  } catch {
    // Never let the durable copy take the keeper down; stdout still has it.
  }
}

function emit(level: Level, msg: string, fields: Record<string, unknown> = {}): void {
  if (LEVEL_RANK[level] < LEVEL_RANK[minLevel]) return;
  const ts = new Date().toISOString();
  const stream = level === "error" || level === "warn" ? process.stderr : process.stdout;
  const line = JSON.stringify({ ts, level, tick: tickId, duty, msg, ...fields });
  persist(level, msg, line);

  if (json) {
    stream.write(line + "\n");
    return;
  }
  const tag = duty ? ` [${duty}]` : "";
  const extra = Object.keys(fields).length
    ? " " +
      Object.entries(fields)
        .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
        .join(" ")
    : "";
  stream.write(`${ts} ${level.toUpperCase().padEnd(5)}${tag} ${msg}${extra}\n`);
}

export const log = {
  debug: (m: string, f?: Record<string, unknown>) => emit("debug", m, f),
  info: (m: string, f?: Record<string, unknown>) => emit("info", m, f),
  warn: (m: string, f?: Record<string, unknown>) => emit("warn", m, f),
  error: (m: string, f?: Record<string, unknown>) => emit("error", m, f),
};

/** USDC base units → human string, for log fields. */
export function fmtUsdc(x: bigint | number): string {
  const n = typeof x === "bigint" ? x : BigInt(Math.round(x));
  const neg = n < 0n;
  const a = neg ? -n : n;
  return `${neg ? "-" : ""}${(a / 1_000_000n).toLocaleString()}.${(a % 1_000_000n).toString().padStart(6, "0")}`;
}

// ── Metrics ──────────────────────────────────────────────────────────────────

const gauges = new Map<string, number>();
const counters = new Map<string, number>();

export function gauge(name: string, value: number): void {
  gauges.set(name, value);
}

export function incr(name: string, by = 1): void {
  counters.set(name, (counters.get(name) ?? 0) + by);
}

export function snapshotMetrics(): Record<string, number> {
  return { ...Object.fromEntries(gauges), ...Object.fromEntries(counters) };
}

/** Prometheus text exposition — served by the optional metrics endpoint. */

// ── Liveness ─────────────────────────────────────────────────────────────────

/**
 * Signal that a tick completed. Both sinks are best-effort — a heartbeat
 * failure must never take down the keeper, since the keeper being up is the
 * whole point of the heartbeat.
 */
export async function heartbeat(env: KeeperEnv, fields: Record<string, unknown> = {}): Promise<void> {
  if (env.heartbeatFile) {
    try {
      writeFileSync(env.heartbeatFile, JSON.stringify({ ts: Date.now(), ...fields }) + "\n");
    } catch (e: any) {
      log.warn("heartbeat file write failed", { error: e?.message });
    }
  }
  if (env.heartbeatUrl) {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 5_000);
      await fetch(env.heartbeatUrl, { method: "POST", signal: ctl.signal }).finally(() => clearTimeout(t));
    } catch (e: any) {
      log.warn("heartbeat ping failed", { error: e?.message });
    }
  }
}

/** Append-only audit line for every transaction the keeper lands. */
export function auditTx(record: {
  duty: string;
  label: string;
  signature: string;
  slot?: number;
}): void {
  log.info("tx confirmed", record);
  const file = process.env.KEEPER_AUDIT_FILE;
  if (!file) return;
  try {
    appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...record }) + "\n");
  } catch (e: any) {
    log.warn("audit append failed", { error: e?.message });
  }
}
