/**
 * Configuration validation: everything decidable from `process.env` alone,
 * decided before a single RPC round-trip.
 *
 * Separate from `env.ts` because `loadEnv` is also called by things with no
 * chain to talk to (the test harness), so it must not care whether an RPC is
 * configured. Whether a config can actually do the job is judged here, and only
 * the entry points that intend to do the job ask.
 *
 * `checkKeeperConfig` does no I/O, so the whole severity matrix is unit
 * testable. Reachability probes belong in `doctor.ts`, which may be slow.
 */
import {
  assertIntervalSafe,
  currentProfile,
  redactUrl,
  resolveConnection,
  type KeeperEnv,
  type ResolvedConnection,
} from "./env.js";
import { profileNames } from "./profiles.js";
import { log } from "./obs.js";

export type Level = "pass" | "warn" | "fail";

export interface Finding {
  level: Level;
  name: string;
  detail: string;
  /** What to actually do about it. Printed under the detail. */
  fix?: string;
}

const ICON: Record<Level, string> = { pass: "✅", warn: "⚠️ ", fail: "❌" };

export function renderFindings(findings: Finding[]): string {
  const lines: string[] = [];
  for (const f of findings) {
    lines.push(`${ICON[f.level]} ${f.name.padEnd(24)} ${f.detail}`);
    if (f.fix) lines.push(`      → ${f.fix}`);
  }
  return lines.join("\n");
}

/**
 * The severity matrix. Everything that would make the keeper run but not work.
 *
 * Severity varies by network, as in `wallet.ts`: on mainnet a missing alert sink means an unmonitored keeper holding real
 * deposits, while on devnet it means nothing at all.
 */
export function checkKeeperConfig(env: KeeperEnv, conn: ResolvedConnection): Finding[] {
  const out: Finding[] = [];
  const add = (level: Level, name: string, detail: string, fix?: string) =>
    out.push({ level, name, detail, fix });
  const mainnet = conn.network === "mainnet";

  add("pass", "network", `${conn.network} (from ${conn.source})`);
  add("pass", "rpc", redactUrl(conn.rpcUrl));
  add("pass", "profile", currentProfile() ?? `none — consider KEEPER_PROFILE (${profileNames().join(", ")})`);

  // A public endpoint cannot carry a keeper that submits versioned transactions
  // every tick; it will start 429ing exactly when a tick matters.
  if (/api\.mainnet-beta\.solana\.com/.test(conn.rpcUrl)) {
    add(
      mainnet ? "fail" : "warn",
      "rpc endpoint",
      "the public mainnet endpoint is rate-limited",
      "use a dedicated provider (Helius, QuickNode, Triton) in SOLANA_RPC_URL",
    );
  }

  try {
    new URL(conn.rpcUrl);
  } catch {
    add("fail", "rpc endpoint", `SOLANA_RPC_URL is not a URL: "${conn.rpcUrl}"`);
  }

  if (env.network === undefined && conn.source === "SOLANA_RPC_URL") {
    add(
      "warn",
      "network source",
      "inferred from the RPC url rather than declared",
      "set SOLANA_NETWORK to say it outright — an endpoint can serve either cluster",
    );
  }

  // Wallet. The chain-state half (does it equal vault.authorized_keeper?) stays
  // in wallet.ts, which needs an RPC; this is only "is one configured at all".
  if (env.walletPath === undefined && env.walletSecret === undefined) {
    add(
      env.allowDefaultWallet ? "warn" : mainnet ? "fail" : "warn",
      "keeper wallet",
      "neither KEEPER_WALLET_PATH nor KEEPER_WALLET_SECRET is set",
      "set KEEPER_WALLET_SECRET on a container platform, KEEPER_WALLET_PATH on a box with a disk",
    );
  }

  try {
    assertIntervalSafe(env, conn.network);
  } catch (e: any) {
    add("fail", "KEEPER_INTERVAL", e.message.split("\n")[0], "keep it at or under 900 on mainnet");
  }

  // Not a failure, since standing the hedge down is the right move in a venue
  // incident. But it is a deviation from the mainnet profile, and nobody should
  // find out from noticing that the vault has been parked for a week.
  if (!env.perp) {
    add(
      "warn",
      "KEEPER_PERP",
      "perp leg DISABLED — the vault cannot enter Normal mode, so it earns the lending rate only",
      // Only mainnet has a profile that arms the hedge, so only there is "off"
      // evidence of an override. Saying so anywhere else sends an operator
      // hunting for something that does not exist — the devnet profile sets 0
      // on purpose.
      mainnet
        ? "the mainnet profile sets 1, so something in the environment is overriding it. Unset KEEPER_PERP to restore the hedge"
        : "expected off here — only the mainnet profile arms the hedge",
    );
  }

  if (env.perp && env.mode === "live" && mainnet && !env.autoMargin) {
    add(
      "warn",
      "KEEPER_AUTO_MARGIN",
      "perp is armed but the keeper will not post margin itself",
      "you must be reachable within minutes of a margin alert, or set KEEPER_AUTO_MARGIN=1",
    );
  }

  if (env.mode === "live" && env.readOnly) {
    add(
      "warn",
      "KEEPER_READ_ONLY",
      "mode is live but the read-only kill switch is on — no write duty will run",
    );
  }

  // Oracle freshness. Not reachability (that is the doctor's job) — just whether
  // anything is configured to keep the sponsored jitoSOL mark inside its bounds.
  if (!env.pythRefresh) {
    add(
      mainnet ? "fail" : "warn",
      "KEEPER_PYTH_REFRESH",
      "oracle refresh is off; the sponsored jitoSOL mark ages past its bound within hours",
      "leave it on unless something else is demonstrably cranking the feeds",
    );
  }

  // Pyth's own Hermes now refuses anonymous requests, so the refresh fails
  // every tick and the depeg guard disarms once the jitoSOL mark ages out.
  const hermes = process.env.PYTH_HERMES_URL ?? "https://hermes.pyth.network";
  if (env.pythRefresh && /hermes\.pyth\.network|pyth\.dourolabs\.app/.test(hermes) && !process.env.PYTH_HERMES_ACCESS_TOKEN) {
    add(
      mainnet ? "fail" : "warn",
      "PYTH_HERMES_ACCESS_TOKEN",
      "Pyth's Hermes answers 401 without a token — the oracle refresh will fail every tick",
      "set PYTH_HERMES_ACCESS_TOKEN, or point PYTH_HERMES_URL at a keyed provider",
    );
  }

  // Measured on the fork: on some Jupiter routes the hedge open is 1656 bytes
  // without the vault's table, over the 1644 limit, so the hedge simply never
  // opens. Mainnet with the hedge armed needs it.
  if (env.perp && !process.env.VAULT_LOOKUP_TABLE) {
    add(
      mainnet ? "fail" : "warn",
      "VAULT_LOOKUP_TABLE",
      "no vault lookup table — the one-transaction hedge open does not fit on every Jupiter route",
      "create it: npm run lookup-table, then set the address it prints",
    );
  }

  // Alerting. A keeper nobody is watching is the failure mode that turns a
  // recoverable incident into a discovered-on-Monday one.
  const sinks = [
    env.discordWebhook && "discord",
    env.telegramBotToken && "telegram",
    env.pagerdutyRoutingKey && "pagerduty",
  ].filter(Boolean) as string[];
  if (sinks.length === 0) {
    add(
      mainnet ? "fail" : "warn",
      "alerting",
      "no alert sink configured — alerts go to the console only",
      "set ALERT_PAGERDUTY_ROUTING_KEY (paging) or ALERT_DISCORD_WEBHOOK",
    );
  } else {
    add("pass", "alerting", sinks.join(", "));
  }

  // Half-configured Telegram reports as a healthy sink and delivers nothing.
  const tg = [env.telegramBotToken, env.telegramChatId];
  if (tg.some(Boolean) && !tg.every(Boolean)) {
    add(
      "fail",
      "alerting",
      "Telegram is half configured — it will silently deliver nothing",
      "ALERT_TELEGRAM_BOT_TOKEN and ALERT_TELEGRAM_CHAT_ID are both required",
    );
  }

  if (mainnet && env.heartbeatUrl === undefined) {
    add(
      "warn",
      "KEEPER_HEARTBEAT_URL",
      "no dead-man's switch — a keeper that dies quietly stays dead",
    );
  }

  // Backtest overrides that silently rewrite the regime decision.
  for (const [name, v] of [
    ["LEND_APY", env.lendApyOverride],
    ["STAKE_APY", env.stakeApyOverride],
  ] as const) {
    if (v !== undefined) {
      add(
        mainnet ? "fail" : "warn",
        name,
        `measured rate overridden with ${v} — this changes which mode the vault picks`,
        "unset it and let the keeper read the live rate",
      );
    }
  }

  return out;
}

/** Refuse to continue on any `fail`. */
export function assertKeeperConfig(env: KeeperEnv): void {
  const conn = resolveConnection(env);
  const findings = checkKeeperConfig(env, conn);
  const failed = findings.filter((f) => f.level === "fail");
  if (failed.length > 0) {
    throw new Error(
      `keeper configuration is not runnable — ${failed.length} problem${failed.length > 1 ? "s" : ""}:\n` +
        renderFindings(findings.filter((f) => f.level !== "pass")) +
        "\n\nRun `npm run check` after fixing.",
    );
  }

  // Warnings must reach the log on a HEALTHY boot too — the KEEPER_PERP notice
  // exists precisely so you do not learn the perp leg is off by noticing the
  // vault has been Parked for a week.
  for (const f of findings) {
    if (f.level === "warn") log.warn(`config: ${f.name}`, { detail: f.detail, fix: f.fix });
  }
}
