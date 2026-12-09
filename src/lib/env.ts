/**
 * The keeper's environment, parsed once and loudly.
 *
 * A bad value throws. Parsing with a bare `Number()` would turn a typo into NaN,
 * and `sleep(NaN)` is a loop with no delay.
 *
 * `.env.example` is generated from `ENV_DOCS` below with `npm run env:docs`, and a
 * test fails when the two differ.
 */

// Load `.env` before anything reads `process.env`.
//
// This import is load-bearing and easy to mistake for boilerplate. `tsx` does
// NOT read `.env` on its own and no npm script preloads it, so without this an
// operator who follows `.env.example`'s "copy to .env and fill in" gets a keeper
// that silently ignores every value and runs on defaults — including the RPC
// endpoint and the interval. dotenv never overrides a var already set in the
// shell, so real environment config still wins, and it no-ops when `.env` is
// absent.
import "dotenv/config";

import { applyProfile, profileNames, PROFILES } from "./profiles.js";

export type RunMode = "live" | "dry-run" | "simulate";

/** Set by `loadEnv` so the startup banner can name the posture in force. */
let activeProfile: string | undefined;

export function currentProfile(): string | undefined {
  return activeProfile;
}

export interface KeeperEnv {
  // ── Connection ──
  /**
   * Declared network and RPC. Optional here because the test harness calls
   * `loadEnv` with no chain to talk to. Resolving them, and refusing to guess, is
   * `resolveConnection`'s job.
   */
  network: string | undefined;
  rpcUrl: string | undefined;

  // ── Execution mode ──
  /** live = send; dry-run = plan only; simulate = build + simulate, never send. */
  mode: RunMode;
  /** Seconds between ticks. 0 with runOnce is the one-shot path. */
  intervalSec: number;
  runOnce: boolean;

  // ── Wallet / safety ──
  walletPath: string | undefined;
  /**
   * The keeper keypair as a value rather than a file: a JSON byte array or
   * base58 secret key. For container platforms with no persistent disk to hold
   * a keypair file. Takes precedence over `walletPath`, and never touches disk.
   */
  walletSecret: string | undefined;
  allowDefaultWallet: boolean;
  minSol: number;
  /**
   * Keep the canonical Pyth accounts fresh (`update_price_feed`, permissionless).
   * On by default: without it the sponsored jitoSOL/USD mark sits hours past
   * every bound and Normal mode cannot run. Turn off only when something else
   * is cranking the feeds.
   */
  pythRefresh: boolean;
  killFile: string;
  /**
   * Read-only kill switch as an env var, for platforms with no durable
   * filesystem to touch a kill file on. Either this or the kill file stops
   * every write duty; the env var is the one that survives a redeploy.
   */
  readOnly: boolean;
  stateFile: string;

  // ── Transaction submission ──
  txAttempts: number;
  cuPriceMin: number;
  cuPriceMax: number;
  cuLimitMargin: number;
  confirmTimeoutMs: number;

  // ── Kamino / lending policy ──
  lendMinUsdc: bigint;
  unlendOvershootBps: number;
  idleDeadbandUsdc: bigint;
  drainLending: boolean;

  // ── Harvest policy ──
  harvestMinUsdc: bigint;
  harvestMinBps: number;
  harvestMaxIntervalSec: number;

  // ── Withdrawal queue ──
  queueMaxPerTick: number;
  queueSlaSec: number;

  // ── Funding / threshold model ──
  marginFraction: number;
  perpFees: number;
  riskBuffer: number;
  hysteresisBps: number;
  lendApyOverride: number | undefined;
  stakeApyOverride: number | undefined;
  fundingTimeoutMs: number;

  // ── Hedge ──
  /**
   * Arms every duty that can move money into or out of a perp position. The
   * `mainnet` profile sets it; the bare code default is off so that a keeper
   * run without a profile — a fork, a devnet box, someone's laptop — cannot
   * start trading by accident. Setting it to 0 on a mainnet box is the
   * surgical brake for a venue incident: the perp duties stand down while
   * `settle` keeps NAV fresh, so users can still deposit and withdraw. Off
   * means "observe and log the signal", which is a real mode: `regimeDuty`
   * still evaluates and reports what it would have done.
   */
  perp: boolean;
  /** Let the keeper post/withdraw Phoenix margin on its own. */
  autoMargin: boolean;
  /** Deadband on margin moves, so it doesn't churn on noise. */
  marginMinActionUsdc: bigint;
  /** Don't open a position for less than this. */
  perpMinDeployUsdc: bigint;
  /** Slippage tolerance requested on the Jupiter spot leg. */
  perpSlippageBps: number;
  /** Cap deployment at the venue's measured capacity. Off = deploy unbounded. */
  perpRespectVenueCap: boolean;
  /** Bps of the spendable balance left unused, so a race cannot revert the open. */
  perpHeadroomBps: number;
  /** Floor on how often `attest_nav` re-posts, so it doesn't burn fees. */
  navAttestMinIntervalSec: number;
  /**
   * How far the venue's REST view may disagree with the on-chain trader read
   * before the keeper refuses to attest. Cross-check only — NAV is composed
   * from chain state.
   */
  navCrossCheckToleranceBps: number;

  // ── Observability ──
  logJson: boolean;
  heartbeatFile: string | undefined;
  heartbeatUrl: string | undefined;
  alertCooldownSec: number;
  discordWebhook: string | undefined;
  telegramBotToken: string | undefined;
  telegramChatId: string | undefined;
  pagerdutyRoutingKey: string | undefined;
}

// ── Typed primitive parsers. Each throws with the variable name on bad input. ──

function raw(name: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v.trim() === "" ? undefined : v.trim();
}

function bool(name: string, dflt = false): boolean {
  const v = raw(name);
  if (v === undefined) return dflt;
  if (["1", "true", "yes", "on"].includes(v.toLowerCase())) return true;
  if (["0", "false", "no", "off"].includes(v.toLowerCase())) return false;
  throw new Error(`${name}: expected a boolean (1/0/true/false), got "${v}"`);
}

function num(name: string, dflt: number, opts: { min?: number; max?: number } = {}): number {
  const v = raw(name);
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name}: expected a number, got "${v}"`);
  if (opts.min !== undefined && n < opts.min) throw new Error(`${name}: must be >= ${opts.min}, got ${n}`);
  if (opts.max !== undefined && n > opts.max) throw new Error(`${name}: must be <= ${opts.max}, got ${n}`);
  return n;
}

function int(name: string, dflt: number, opts: { min?: number; max?: number } = {}): number {
  const n = num(name, dflt, opts);
  if (!Number.isInteger(n)) throw new Error(`${name}: expected an integer, got ${n}`);
  return n;
}

/** Whole USDC (e.g. "50" or "12.5") → 6-decimal base units. */
function usdc(name: string, dfltWhole: number): bigint {
  const n = num(name, dfltWhole, { min: 0 });
  return BigInt(Math.round(n * 1e6));
}

function optNum(name: string, opts: { min?: number; max?: number } = {}): number | undefined {
  return raw(name) === undefined ? undefined : num(name, 0, opts);
}

/** Execution mode. One variable with three values, so the pair cannot conflict. */
function parseMode(): RunMode {
  const v = raw("KEEPER_MODE")?.toLowerCase() ?? "live";
  if (v === "live" || v === "dry-run" || v === "simulate") return v;
  throw new Error(`KEEPER_MODE: expected live | dry-run | simulate, got "${v}"`);
}

let cached: KeeperEnv | undefined;

export function loadEnv(force = false): KeeperEnv {
  if (cached && !force) return cached;

  activeProfile = applyProfile();

  const intervalSec = int("KEEPER_INTERVAL", 300, { min: 0, max: 86_400 });
  const runOnce = intervalSec === 0;

  // Built into a local and only cached once every cross-field check has passed.
  // Assigning to `cached` first meant a throwing config was still memoized, so
  // the next non-forced loadEnv() handed back the invalid object without error.
  const env: KeeperEnv = {
    network: raw("SOLANA_NETWORK"),
    rpcUrl: raw("SOLANA_RPC_URL"),

    mode: parseMode(),
    intervalSec,
    runOnce,

    walletPath: raw("KEEPER_WALLET_PATH"),
    walletSecret: raw("KEEPER_WALLET_SECRET"),
    allowDefaultWallet: bool("KEEPER_ALLOW_DEFAULT_WALLET", false),
    minSol: num("KEEPER_MIN_SOL", 0.5, { min: 0 }),
    pythRefresh: bool("KEEPER_PYTH_REFRESH", true),
    killFile: raw("KEEPER_KILL_FILE") ?? ".keeper-kill",
    readOnly: bool("KEEPER_READ_ONLY", false),
    stateFile: raw("KEEPER_STATE_FILE") ?? ".keeper-state.json",

    txAttempts: int("KEEPER_TX_ATTEMPTS", 4, { min: 1, max: 10 }),
    cuPriceMin: int("KEEPER_CU_PRICE_MIN", 1_000, { min: 0 }),
    cuPriceMax: int("KEEPER_CU_PRICE_MAX", 1_000_000, { min: 0 }),
    cuLimitMargin: num("KEEPER_CU_LIMIT_MARGIN", 1.25, { min: 1, max: 3 }),
    confirmTimeoutMs: int("KEEPER_CONFIRM_TIMEOUT_MS", 90_000, { min: 5_000 }),

    lendMinUsdc: usdc("LEND_MIN_USDC", 50),
    unlendOvershootBps: int("UNLEND_OVERSHOOT_BPS", 50, { min: 0, max: 1_000 }),
    idleDeadbandUsdc: usdc("IDLE_DEADBAND_USDC", 5),
    drainLending: bool("KEEPER_DRAIN_LENDING", false),

    harvestMinUsdc: usdc("HARVEST_MIN_USDC", 5),
    harvestMinBps: num("HARVEST_MIN_BPS", 1, { min: 0, max: 1_000 }),
    harvestMaxIntervalSec: int("HARVEST_MAX_INTERVAL_SEC", 86_400, { min: 60 }),

    queueMaxPerTick: int("QUEUE_MAX_PER_TICK", 8, { min: 1, max: 64 }),
    queueSlaSec: int("QUEUE_SLA_SECONDS", 3_600, { min: 60 }),

    marginFraction: num("MARGIN_FRACTION", 0.091, { min: 0, max: 0.99 }),
    perpFees: num("PERP_FEES", 0.001, { min: 0, max: 1 }),
    riskBuffer: num("RISK_BUFFER", 0.013, { min: 0, max: 1 }),
    hysteresisBps: int("HYSTERESIS_BPS", 300, { min: 0, max: 10_000 }),
    lendApyOverride: optNum("LEND_APY", { min: 0, max: 10 }),
    stakeApyOverride: optNum("STAKE_APY", { min: 0, max: 10 }),
    fundingTimeoutMs: int("FUNDING_TIMEOUT_MS", 8_000, { min: 1_000 }),

    perp: bool("KEEPER_PERP", false),
    autoMargin: bool("KEEPER_AUTO_MARGIN", true),
    marginMinActionUsdc: usdc("MARGIN_MIN_ACTION_USDC", 100),
    perpMinDeployUsdc: usdc("PERP_MIN_DEPLOY_USDC", 1_000),
    perpSlippageBps: int("PERP_SLIPPAGE_BPS", 50, { min: 1, max: 1_000 }),
    perpRespectVenueCap: bool("PERP_RESPECT_VENUE_CAP", true),
    perpHeadroomBps: int("PERP_HEADROOM_BPS", 50, { min: 0, max: 2_000 }),
    navAttestMinIntervalSec: int("NAV_ATTEST_MIN_INTERVAL_SEC", 300, { min: 0, max: 1_500 }),
    navCrossCheckToleranceBps: int("NAV_CROSS_CHECK_TOLERANCE_BPS", 500, { min: 0, max: 10_000 }),

    logJson: bool("KEEPER_LOG_JSON", true),
    heartbeatFile: raw("KEEPER_HEARTBEAT_FILE"),
    heartbeatUrl: raw("KEEPER_HEARTBEAT_URL"),
    alertCooldownSec: int("ALERT_COOLDOWN_SECONDS", 1_800, { min: 0 }),
    discordWebhook: raw("ALERT_DISCORD_WEBHOOK"),
    telegramBotToken: raw("ALERT_TELEGRAM_BOT_TOKEN"),
    telegramChatId: raw("ALERT_TELEGRAM_CHAT_ID"),
    pagerdutyRoutingKey: raw("ALERT_PAGERDUTY_ROUTING_KEY"),
  };

  if (env.cuPriceMin > env.cuPriceMax) {
    throw new Error("KEEPER_CU_PRICE_MIN must be <= KEEPER_CU_PRICE_MAX");
  }

  cached = env;
  return env;
}

/**
 * Mainnet-only interval guard.
 *
 * `deposit`, `request_withdrawal` and `withdraw_instant` all revert with
 * `NavStale` once `last_nav_attest_ts` is older than 30 min, and while Parked
 * only `settle` refreshes it. A slow tick therefore takes user deposits and
 * withdrawals offline — so the cadence needs real margin for a failed tick.
 */
export function assertIntervalSafe(env: KeeperEnv, network: string): void {
  if (network !== "mainnet" || env.runOnce) return;
  if (env.intervalSec > 900) {
    throw new Error(
      `KEEPER_INTERVAL=${env.intervalSec}s is unsafe on mainnet.\n` +
        "  deposits/withdrawals revert with NavStale once NAV is >30 min old, and only\n" +
        "  `settle` refreshes it while Parked. Use <=900s (300s recommended), or set\n" +
        "  KEEPER_INTERVAL=0 if you are driving the cadence from cron.",
    );
  }
}

/** Redacted one-line summary for the startup banner. Never prints secrets. */
export function describeEnv(env: KeeperEnv): Record<string, unknown> {
  const sinks = [
    env.discordWebhook && "discord",
    env.telegramBotToken && "telegram",
    env.pagerdutyRoutingKey && "pagerduty",
  ].filter(Boolean);
  return {
    profile: activeProfile ?? "none",
    mode: env.mode,
    interval_sec: env.runOnce ? "run-once" : env.intervalSec,
    perp: env.perp,
    lend_min_usdc: Number(env.lendMinUsdc) / 1e6,
    harvest_min_bps: env.harvestMinBps,
    queue_max_per_tick: env.queueMaxPerTick,
    alert_sinks: sinks.length ? sinks.join(",") : "console-only",
    state_file: env.stateFile,
  };
}

export type ResolvedConnection = {
  network: "mainnet" | "devnet";
  rpcUrl: string;
  /** Which variable decided the network — the banner prints it. */
  source: "SOLANA_NETWORK" | "SOLANA_RPC_URL";
};

/**
 * Decide the network and RPC, or refuse.
 *
 * There is no default. Phoenix, Kamino and Jupiter do not exist on devnet, so a
 * keeper that guessed wrong would fail every duty for a misleading reason.
 *
 * A provider's hostname is not evidence either, since they all serve devnet too.
 * Set `SOLANA_NETWORK` when the URL does not name its cluster.
 */
export function resolveConnection(env: KeeperEnv = loadEnv()): ResolvedConnection {
  const url = env.rpcUrl;

  let network: "mainnet" | "devnet" | undefined;
  let source: ResolvedConnection["source"] = "SOLANA_NETWORK";

  const declared = env.network?.toLowerCase();
  if (declared !== undefined) {
    if (declared === "mainnet" || declared === "mainnet-beta") network = "mainnet";
    else if (declared === "devnet") network = "devnet";
    else throw new Error(`SOLANA_NETWORK: expected mainnet | devnet, got "${env.network}"`);
  } else if (url !== undefined) {
    source = "SOLANA_RPC_URL";
    if (url.includes("devnet")) network = "devnet";
    else if (url.includes("mainnet")) network = "mainnet";
  }

  if (network === undefined) {
    const local = url !== undefined && /localhost|127\.0\.0\.1/.test(url);
    throw new Error(
      "cannot determine which network to run against.\n" +
        (url === undefined
          ? "  SOLANA_RPC_URL is empty and SOLANA_NETWORK is unset."
          : `  SOLANA_NETWORK is unset and SOLANA_RPC_URL ("${redactUrl(url)}") does not name a cluster.`) +
        "\n" +
        (local
          ? "  A local validator could be either. The fork clones mainnet state, so if this\n" +
            "  is fork/start.sh, you want SOLANA_NETWORK=mainnet."
          : `  Set SOLANA_NETWORK=mainnet|devnet, or use KEEPER_PROFILE (${profileNames().join(", ")}).`),
    );
  }

  if (url === undefined) {
    if (network === "mainnet") {
      throw new Error(
        "SOLANA_RPC_URL is required on mainnet.\n" +
          "  The public endpoint rate-limits a keeper that submits versioned transactions\n" +
          "  every tick. Use a dedicated provider (Helius, QuickNode, Triton).",
      );
    }
    return { network, rpcUrl: "https://api.devnet.solana.com", source };
  }

  return { network, rpcUrl: url, source };
}

/** Strip anything after the host — paid endpoints carry the API key in the path. */
export function redactUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "unparseable";
  }
}

// ── Documentation source of truth (drives .env.example) ──────────────────────

export const ENV_DOCS: Array<{
  section: string;
  /** Tuning knobs with a sane default. Rendered commented out — visible, but
   *  not something a new operator has to form an opinion about. */
  advanced?: boolean;
  vars: Array<[string, string, string]>;
}> = [
  {
    section: "Connection & identity",
    vars: [
      ["KEEPER_PROFILE", "", `Named posture: ${profileNames().join(" | ")}. Fills anything you leave blank; your own values always win. See src/lib/profiles.ts.`],
      ["SOLANA_RPC_URL", "", "RPC endpoint. REQUIRED on mainnet — the public endpoint rate-limits a keeper."],
      ["SOLANA_NETWORK", "", '"mainnet" | "devnet". Read from the RPC url only if it names a cluster; the keeper refuses to start rather than guess.'],
      ["KEEPER_WALLET_PATH", "", "Keeper hot keypair file. MUST equal vault.authorized_keeper and MUST NOT be the admin key."],
      ["KEEPER_WALLET_SECRET", "", "The keypair by value (solana-keygen JSON array, or base58) instead of a file. Wins over KEEPER_WALLET_PATH and never touches disk — this is how the key arrives on Railway."],
      ["KEEPER_ALLOW_DEFAULT_WALLET", "0", "Escape hatch to permit the solana-cli default wallet on mainnet. Leave off."],
      ["KEEPER_MIN_SOL", "0.5", "Refuse to start below this SOL balance."],
      ["KEEPER_PYTH_REFRESH", "1", "Keep the canonical Pyth accounts fresh (permissionless update_price_feed). Off and the sponsored jitoSOL mark ages past every bound within hours, and Normal mode stops."],
    ],
  },
  {
    section: "Execution mode",
    vars: [
      ["KEEPER_MODE", "live", "live | dry-run | simulate. dry-run plans and logs but sends nothing; simulate also builds and simulates each tx (reports CU)."],
      ["KEEPER_INTERVAL", "300", "Seconds between ticks. Must be <=900 on mainnet (NAV staleness SLO). 0 = a single tick then exit, for cron-driven cadence."],
      ["KEEPER_KILL_FILE", ".keeper-kill", "If this file exists the keeper skips all write duties and only observes."],
      ["KEEPER_READ_ONLY", "0", "Same kill switch as an env var — skip all write duties, keep observing and alerting. Use this on Railway: a kill file on an ephemeral disk vanishes on redeploy."],
      ["KEEPER_STATE_FILE", ".keeper-state.json", "Durable state: in-flight tx tracking, harvest timing, alert dedupe."],
    ],
  },
  {
    section: "Transaction submission",
    advanced: true,
    vars: [
      ["KEEPER_TX_ATTEMPTS", "4", "Send attempts before giving up on a retryable failure."],
      ["KEEPER_CU_PRICE_MIN", "1000", "Priority fee floor (micro-lamports per CU)."],
      ["KEEPER_CU_PRICE_MAX", "1000000", "Priority fee ceiling (micro-lamports per CU)."],
      ["KEEPER_CU_LIMIT_MARGIN", "1.25", "Multiplier on simulated CU when setting the compute-unit limit."],
      ["KEEPER_CONFIRM_TIMEOUT_MS", "90000", "Per-attempt confirmation timeout."],
    ],
  },
  {
    section: "Lending & harvest policy",
    advanced: true,
    vars: [
      ["LEND_MIN_USDC", "50", "Don't bother lending less than this."],
      ["IDLE_DEADBAND_USDC", "5", "Deadband around target idle — stops lend/unlend oscillation."],
      ["UNLEND_OVERSHOOT_BPS", "50", "Unlend slightly more than needed so rounding never leaves a shortfall."],
      ["KEEPER_DRAIN_LENDING", "0", "Redeem the whole Kamino position and lend nothing. The step before init_wind_down, which refuses while anything is lent."],
      ["HARVEST_MIN_USDC", "5", "Harvest floor in absolute USDC of unrecognized interest."],
      ["HARVEST_MIN_BPS", "1", "Harvest floor as bps of NAV. Also bounds the share-price step."],
      ["HARVEST_MAX_INTERVAL_SEC", "86400", "Harvest at least this often regardless of size."],
    ],
  },
  {
    section: "Withdrawal queue",
    advanced: true,
    vars: [
      ["QUEUE_MAX_PER_TICK", "8", "Cap on requests drained per tick so a big queue can't starve `settle`."],
      ["QUEUE_SLA_SECONDS", "3600", "Page when the head request is older than this."],
    ],
  },
  {
    section: "Funding / threshold model",
    advanced: true,
    vars: [
      ["MARGIN_FRACTION", "0.091", "Margin as a fraction of notional (~10x)."],
      ["PERP_FEES", "0.001", "Amortized round-trip perp fee."],
      ["RISK_BUFFER", "0.013", "Switch cost + jitoSOL depeg premium."],
      ["HYSTERESIS_BPS", "300", "Band around the threshold that kills near-zero-funding whipsaw."],
      ["LEND_APY", "", "Override the measured USDC lending APY (fraction, e.g. 0.04)."],
      ["STAKE_APY", "", "Override the measured jitoSOL staking APY (fraction, e.g. 0.07)."],
      ["FUNDING_TIMEOUT_MS", "8000", "Per-source timeout on funding-rate fetches."],
    ],
  },
  {
    section: "Hedge (off unless KEEPER_PERP=1; the mainnet profile sets it)",
    vars: [
      ["KEEPER_PERP", "0", "Arms every duty that can move money into or out of a perp position. Set by KEEPER_PROFILE=mainnet; the bare default is off so a keeper run without a profile cannot trade by accident. Setting it to 0 on a mainnet box stands the hedge down without stopping settle — the surgical brake for a venue incident."],
      ["KEEPER_AUTO_MARGIN", "1", "Let the keeper post/withdraw Phoenix margin itself. Off = alert only, which means you must be reachable within minutes."],
      ["PERP_MIN_DEPLOY_USDC", "1000", "Don't open a position for less than this. It sizes the seed deposit: spendable is ~0.9x NAV, so 1000 here needs ~$1,112 of NAV before the hedge can ever open, and ~$2,000 for 80% headroom."],
      ["PERP_RESPECT_VENUE_CAP", "1", "Cap deployment at min(15% OI, 25% median daily volume). Leave on."],
      ["NAV_ATTEST_MIN_INTERVAL_SEC", "300", "Floor on attest_nav cadence. Must stay well under the 30-min NavStale bound."],
    ],
  },
  {
    section: "Perp sizing (advanced)",
    advanced: true,
    vars: [
      ["MARGIN_MIN_ACTION_USDC", "100", "Deadband on margin moves."],
      ["PERP_SLIPPAGE_BPS", "50", "Slippage requested on the Jupiter spot leg. The program applies its own oracle floor on top."],
      ["PERP_HEADROOM_BPS", "50", "Bps of spendable idle left unused. Stops a deposit landing mid-plan from reverting the open with LendingBreachesBuffer."],
      ["NAV_CROSS_CHECK_TOLERANCE_BPS", "500", "How far Phoenix's REST view may disagree with the on-chain trader read before the keeper refuses to attest."],
    ],
  },
  {
    section: "Observability",
    vars: [
      ["KEEPER_LOG_JSON", "1", "Structured single-line JSON logs (set 0 for human-readable)."],
      ["KEEPER_HEARTBEAT_FILE", "", "Touched after every successful tick."],
      ["KEEPER_HEARTBEAT_URL", "", "Pinged after every successful tick (dead-man's switch)."],
      ["ALERT_COOLDOWN_SECONDS", "1800", "Per-key alert dedupe window."],
      ["ALERT_DISCORD_WEBHOOK", "", "Discord webhook URL."],
      ["ALERT_TELEGRAM_BOT_TOKEN", "", "Telegram bot token."],
      ["ALERT_TELEGRAM_CHAT_ID", "", "Telegram chat id."],
      ["ALERT_PAGERDUTY_ROUTING_KEY", "", "PagerDuty Events v2 routing key (page-severity only)."],
    ],
  },
  {
    // These are read directly by the modules named below rather than through
    // `loadEnv`, so they get no validation — but they are live, they change
    // where the keeper sends its traffic, and leaving them out of
    // `.env.example` meant an operator could not discover them at all.
    section: "Endpoints & logging (read outside the schema)",
    vars: [
      ["KEEPER_LOG_LEVEL", "info", "debug | info | warn | error."],
      ["KEEPER_AUDIT_FILE", "", "Append every sent tx to this file."],
      ["KEEPER_EVENT_FILE", "", "Append warns, errors, restarts and tick summaries to this file, for a record that outlives the host's log retention."],
      ["PHOENIX_API", "https://perp-api.phoenix.trade", "Phoenix REST base."],
      ["PYTH_HERMES_URL", "https://hermes.pyth.network", "Hermes price-update source."],
      ["VAULT_LOOKUP_TABLE", "", "The vault's address lookup table, from `npm run lookup-table`. Required on mainnet with the hedge armed: without it the hedge open overflows the transaction size limit on some Jupiter routes."],
      ["PYTH_HERMES_ACCESS_TOKEN", "", "Bearer token for Hermes. Pyth's own endpoint answers 401 without one, the oracle refresh fails, and the depeg guard disarms."],
      ["JUPITER_API", "https://lite-api.jup.ag/swap/v1", "Jupiter swap API."],
    ],
  },
];

/** Render `.env.example`. Run: `npx tsx src/lib/env.ts --docs`. */
export function renderEnvExample(): string {
  const out: string[] = [
    "# ksUSD keeper configuration.",
    "# Generated from src/lib/env.ts — run `npm run env:docs` to refresh.",
    "# Copy to .env (gitignored) and fill in. Blank default = unset/optional.",
    "#",
    "# Sections marked (advanced) are shipped COMMENTED OUT. Their defaults are",
    "# correct for every deployment we have; uncomment one only when you have a",
    "# reason to disagree with it. Setting KEEPER_PROFILE fills most of the rest,",
    "# which leaves the RPC, the wallet and one alert sink as the real work.",
    "",
  ];
  // Anything a profile sets ships COMMENTED OUT, or the profile can never
  // deliver it: `applyProfile` fills only blank keys, so a copied .env carrying
  // a stale `PERP_MIN_DEPLOY_USDC` silently beats the profile's, and the hedge
  // never opens on the first deposit. Exactly the silent failure this file
  // exists to prevent.
  const profileOwned = new Set(Object.values(PROFILES).flatMap((p) => Object.keys(p)));

  for (const { section, advanced, vars } of ENV_DOCS) {
    out.push(`# ── ${section} ${"─".repeat(Math.max(0, 68 - section.length))}`);
    for (const [name, dflt, doc] of vars) {
      out.push(`# ${doc}`);
      if (profileOwned.has(name)) out.push(`# (set by KEEPER_PROFILE — uncomment only to override)`);
      out.push(`${advanced || profileOwned.has(name) ? "# " : ""}${name}=${dflt}`);
      out.push("");
    }
  }
  return out.join("\n");
}

if (process.argv[1]?.endsWith("env.ts") && process.argv.includes("--docs")) {
  process.stdout.write(renderEnvExample());
}
