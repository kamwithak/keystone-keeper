/**
 * Named sets of defaults, chosen with `KEEPER_PROFILE`.
 *
 *     shell  >  .env  >  profile  >  code default
 *
 * A profile fills only what is unset or blank, so anything set by hand wins.
 * Profiles are code rather than `.env.mainnet` files so that they are committed and
 * type-checked. They never carry secrets; see `SECRET_KEYS`.
 */

/**
 * Never allowed in a committed profile. Paid RPC endpoints carry their API key
 * in the URL, which is why `SOLANA_RPC_URL` is on the list and why every
 * profile declares `SOLANA_NETWORK` instead of letting the network be inferred
 * from an endpoint nobody can commit.
 */
export const SECRET_KEYS: readonly string[] = [
  "SOLANA_RPC_URL",
  "KEEPER_WALLET_SECRET",
  "KEEPER_WALLET_PATH",
  "KEEPER_HEARTBEAT_URL",
  "ALERT_DISCORD_WEBHOOK",
  "ALERT_TELEGRAM_BOT_TOKEN",
  "ALERT_TELEGRAM_CHAT_ID",
  "ALERT_PAGERDUTY_ROUTING_KEY",
  "PYTH_HERMES_ACCESS_TOKEN",
];

/**
 * Mainnet, with the hedge armed.
 *
 * Armed is not open: a position also needs Phoenix's permission to post margin,
 * funding above the threshold, and enough in the vault to be worth deploying.
 *
 * `PERP_MIN_DEPLOY_USDC` is the smallest position worth opening. About 90% of the
 * vault can be deployed, so 1000 needs roughly $1,112 in it.
 *
 * `HARVEST_MIN_USDC` is 1 rather than the stock 5 because a hedged vault lends only
 * its buffer, and on a small vault that would take most of a year to earn $5.
 */
const MAINNET: Record<string, string> = {
  SOLANA_NETWORK: "mainnet",

  KEEPER_MODE: "live",
  KEEPER_INTERVAL: "300",
  KEEPER_MIN_SOL: "0.5",
  KEEPER_LOG_JSON: "1",

  KEEPER_PERP: "1",
  KEEPER_AUTO_MARGIN: "1",
  PERP_RESPECT_VENUE_CAP: "1",
  PERP_MIN_DEPLOY_USDC: "1000",
  NAV_ATTEST_MIN_INTERVAL_SEC: "300",

  KEEPER_TX_ATTEMPTS: "4",
  KEEPER_CU_PRICE_MIN: "1000",
  KEEPER_CU_PRICE_MAX: "1000000",
  KEEPER_CU_LIMIT_MARGIN: "1.25",
  KEEPER_CONFIRM_TIMEOUT_MS: "90000",

  LEND_MIN_USDC: "50",
  HARVEST_MIN_USDC: "1",
  HARVEST_MIN_BPS: "1",
  HARVEST_MAX_INTERVAL_SEC: "86400",

  QUEUE_MAX_PER_TICK: "8",
  QUEUE_SLA_SECONDS: "3600",

  HYSTERESIS_BPS: "300",
  FUNDING_TIMEOUT_MS: "8000",
};

export const PROFILES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  /** The one mainnet posture: everything running, hedge armed. */
  mainnet: MAINNET,

  /** Devnet integration work — planning only, human-readable logs. */
  devnet: {
    SOLANA_NETWORK: "devnet",
    KEEPER_MODE: "dry-run",
    KEEPER_INTERVAL: "300",
    KEEPER_PERP: "0",
    KEEPER_LOG_JSON: "0",
  },
};

export function profileNames(): string[] {
  return Object.keys(PROFILES);
}

/**
 * Apply `KEEPER_PROFILE` to `process.env`, filling only what is unset or blank.
 * Returns the profile's name, for the startup log.
 */
export function applyProfile(): string | undefined {
  const nameRaw = process.env.KEEPER_PROFILE;
  const name = nameRaw === undefined || nameRaw.trim() === "" ? undefined : nameRaw.trim();
  if (name === undefined) return undefined;

  const profile = PROFILES[name];
  if (profile === undefined) {
    throw new Error(
      `KEEPER_PROFILE="${name}" is not a known profile. Valid names: ${profileNames().join(", ")}`,
    );
  }

  const leaked = Object.keys(profile).filter((k) => SECRET_KEYS.includes(k));
  if (leaked.length > 0) {
    throw new Error(
      `profile "${name}" sets ${leaked.join(", ")}, which may never live in a committed file`,
    );
  }

  for (const [k, v] of Object.entries(profile)) {
    const current = process.env[k];
    if (current === undefined || current.trim() === "") process.env[k] = v;
  }
  return name;
}
