/**
 * Alerts, sent to whichever sinks are configured.
 *
 * Never throws: an alerting outage must not take down what it is watching. Each
 * alert has a key and a cooldown, because a stuck condition recurs every tick and
 * a channel that pages 288 times a day gets muted.
 */

import type { KeeperEnv } from "./env.js";
import { log, incr } from "./obs.js";
import type { KeeperState } from "./state.js";

export type Severity = "info" | "warn" | "page";

export interface Alert {
  /** Stable dedupe identity, e.g. "nav-stale". NOT the message text. */
  key: string;
  severity: Severity;
  message: string;
  fields?: Record<string, unknown>;
}

let env: KeeperEnv;
let state: KeeperState | undefined;

export function configureAlerts(e: KeeperEnv, s?: KeeperState): void {
  env = e;
  state = s;
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/** True when this (key, severity) is still inside its cooldown. */
function suppressed(key: string, severity: Severity): boolean {
  if (!state) return false;
  const dedupeKey = `${key}:${severity}`;
  const last = state.data.alertsSentAt[dedupeKey];
  if (last === undefined) return false;
  return nowSec() - last < env.alertCooldownSec;
}

function markSent(key: string, severity: Severity): void {
  if (!state) return;
  state.data.alertsSentAt[`${key}:${severity}`] = nowSec();
  state.markDirty();
}

async function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<void> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8_000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
    if (!res.ok) log.warn("alert sink rejected", { status: res.status });
  } finally {
    clearTimeout(t);
  }
}

const ICON: Record<Severity, string> = { info: "•", warn: "⚠️", page: "🚨" };

async function deliver(a: Alert): Promise<void> {
  const text = `${ICON[a.severity]} [ksUSD keeper] ${a.message}` +
    (a.fields && Object.keys(a.fields).length ? `\n\`\`\`${JSON.stringify(a.fields, null, 2)}\`\`\`` : "");

  const jobs: Array<Promise<void>> = [];
  if (env.discordWebhook) jobs.push(post(env.discordWebhook, { content: text.slice(0, 1900) }));
  if (env.telegramBotToken && env.telegramChatId) {
    jobs.push(
      post(`https://api.telegram.org/bot${env.telegramBotToken}/sendMessage`, {
        chat_id: env.telegramChatId,
        text: text.slice(0, 4000),
      }),
    );
  }
  // PagerDuty is reserved for page severity — warns should not wake anyone.
  if (env.pagerdutyRoutingKey && a.severity === "page") {
    jobs.push(
      post("https://events.pagerduty.com/v2/enqueue", {
        routing_key: env.pagerdutyRoutingKey,
        event_action: "trigger",
        dedup_key: a.key,
        payload: {
          summary: a.message,
          severity: "critical",
          source: "ksusd-keeper",
          custom_details: a.fields ?? {},
        },
      }),
    );
  }

  const results = await Promise.allSettled(jobs);
  for (const r of results) {
    if (r.status === "rejected") log.warn("alert delivery failed", { error: String(r.reason) });
  }
}

/** Raise an alert. Always logs; delivers to sinks unless deduped. Never throws. */
export async function alert(a: Alert): Promise<void> {
  const logFn = a.severity === "page" ? log.error : a.severity === "warn" ? log.warn : log.info;
  logFn(a.message, { alert: a.key, severity: a.severity, ...a.fields });
  incr("ksusd_alerts_total");

  if (suppressed(a.key, a.severity)) {
    log.debug("alert suppressed by cooldown", { alert: a.key });
    return;
  }
  markSent(a.key, a.severity);

  try {
    await deliver(a);
  } catch (e: any) {
    log.warn("alert delivery threw", { error: e?.message });
  }
}

/**
 * Clear a previously-raised alert: resets the cooldown so a recurrence pages
 * immediately, and resolves the PagerDuty incident.
 */
export async function resolveAlert(key: string, message?: string): Promise<void> {
  if (state) {
    let changed = false;
    for (const sev of ["info", "warn", "page"] as Severity[]) {
      if (state.data.alertsSentAt[`${key}:${sev}`] !== undefined) {
        delete state.data.alertsSentAt[`${key}:${sev}`];
        changed = true;
      }
    }
    if (!changed) return; // never fired — nothing to resolve
    state.markDirty();
  }
  log.info(message ?? `resolved: ${key}`, { alert: key, severity: "resolve" });

  if (env?.pagerdutyRoutingKey) {
    try {
      await post("https://events.pagerduty.com/v2/enqueue", {
        routing_key: env.pagerdutyRoutingKey,
        event_action: "resolve",
        dedup_key: key,
      });
    } catch (e: any) {
      log.warn("alert resolve failed", { error: e?.message });
    }
  }
}
