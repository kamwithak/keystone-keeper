/**
 * Phoenix accounts, market data and the vault's position there.
 *
 * Every Phoenix order takes a variable-length list of "arena" accounts. Phoenix's
 * REST snapshot returns them along with every other address, so the keeper can
 * build its instructions with plain web3.js. The list changes only when Phoenix
 * adds capacity, so it is cached.
 */

import { Connection, PublicKey } from "@solana/web3.js";
import { log } from "./obs.js";
import { capacity, type Capacity } from "./policy.js";

const API = process.env.PHOENIX_API ?? "https://perp-api.phoenix.trade";
const TTL_MS = 30 * 60 * 1000;

/** Shared REST helper — one timeout policy for every Phoenix call. */
export async function phoenixGet<T>(path: string, timeoutMs = 15_000): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`${API}${path}`, { signal: ctl.signal });
    if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

/** Everything a Phoenix CPI needs, resolved. */
export interface PhoenixConfig {
  program: string;
  emberProgram: string;
  logAuthority: string;
  globalConfig: string;
  canonicalMint: string;
  globalVault: string;
  perpAssetMap: string;
  withdrawQueue: string;
  /** Derived: PDA [b"state"] / [b"vault"] under the Ember program. */
  emberState: string;
  emberVault: string;
  /** Derived: PDA [b"spline", market]. */
  splineCollection: string;
  market: string;
  /** `global_trader_index[] ++ active_trader_buffer[]`, in CPI order. */
  arenaAccounts: PublicKey[];
  /** SOL-PERP market metadata, from the same snapshot. See `MarketMeta`. */
  meta: MarketMeta;
}

/** What the keeper needs to size a trade, from the same snapshot. */
export interface MarketMeta {
  /** Phoenix asset id. SOL is 0; also mirrored on vault state as `phoenixPerpAssetId`. */
  assetId: number;
  /**
   * Lot granularity as a power of ten: one base lot is `10^-baseLotsDecimals`
   * SOL. Measured 2 for SOL-PERP, so one lot is 0.01 SOL. `hedgeLotsForSpot`
   * needs this and there is no safe default — BTC is 4, and reading the wrong
   * market's value mis-sizes the hedge by orders of magnitude.
   */
  baseLotsDecimals: number;
  /** Venue mark, USD. Informational — NAV marks off Pyth, never off this. */
  markPrice: number;
  /** Venue-wide OI ceiling in base lots. */
  openInterestCapBaseLots: bigint;
}

interface SnapshotMarket {
  symbol?: string;
  assetId?: number;
  baseLotsDecimals?: number;
  markPrice?: number;
  openInterestCapBaseLots?: number | string;
}

interface Snapshot {
  markets?: SnapshotMarket[];
  exchange?: {
    programId?: string;
    globalConfig?: string;
    canonicalMint?: string;
    globalVault?: string;
    perpAssetMap?: string;
    withdrawQueue?: string;
    globalTraderIndex?: string[];
    activeTraderBuffer?: string[];
  };
}

const EMBER_PROGRAM = "EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy";
const LOG_AUTHORITY = "GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS";
const SOL_PERP_MARKET = "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2";
const SOL_SYMBOL = "SOL";

let cache: { at: number; value: PhoenixConfig } | undefined;

/**
 * The program pins these same PDAs in `phoenix_cpi::require_pinned_ancillary`,
 * so a mismatch here is rejected on-chain rather than silently mis-executing.
 */
function derive(emberProgram: PublicKey, market: PublicKey, canonicalMint: PublicKey) {
  // The Phoenix program id is the first seed, not only the deriving program.
  // Leaving it out for "vault" yields a real but unrelated token account, so the
  // mistake looks like a valid address. The program derives the same two in
  // `phoenix_cpi::{ember_state_pda, ember_vault_pda}` and rejects anything else.
  const phoenix = new PublicKey(SOL_PERP_PROGRAM);
  const [emberState] = PublicKey.findProgramAddressSync(
    [phoenix.toBuffer(), Buffer.from("state")],
    emberProgram,
  );
  const [emberVault] = PublicKey.findProgramAddressSync(
    [phoenix.toBuffer(), Buffer.from("vault")],
    emberProgram,
  );
  const [spline] = PublicKey.findProgramAddressSync(
    [Buffer.from("spline"), market.toBuffer()],
    phoenix,
  );
  return { emberState, emberVault, spline, canonicalMint };
}


const SOL_PERP_PROGRAM = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";

export async function loadPhoenixConfig(force = false): Promise<PhoenixConfig> {
  if (cache && !force && Date.now() - cache.at < TTL_MS) return cache.value;

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15_000);
  let snap: Snapshot;
  try {
    const res = await fetch(`${API}/v1/view/exchange/snapshot`, { signal: ctl.signal });
    if (!res.ok) throw new Error(`snapshot HTTP ${res.status}`);
    snap = (await res.json()) as Snapshot;
  } finally {
    clearTimeout(timer);
  }

  const ex = snap.exchange;
  if (!ex?.globalConfig || !ex.canonicalMint) {
    throw new Error("Phoenix snapshot missing required keys");
  }
  // A missing address has to stop us here. Let through, it would surface mid-tick
  // as an "Invalid public key" from whichever duty needed it.
  const { globalVault, perpAssetMap, withdrawQueue } = ex;
  if (!globalVault || !perpAssetMap || !withdrawQueue) {
    const missing = [
      !globalVault && "globalVault",
      !perpAssetMap && "perpAssetMap",
      !withdrawQueue && "withdrawQueue",
    ].filter(Boolean);
    throw new Error(
      `Phoenix snapshot is missing ${missing.join(", ")} — refusing to build a CPI without it`,
    );
  }
  const arenas = [...(ex.globalTraderIndex ?? []), ...(ex.activeTraderBuffer ?? [])];
  if (arenas.length === 0) {
    throw new Error("Phoenix snapshot returned no arena accounts — refusing to build a CPI");
  }

  const emberProgram = new PublicKey(EMBER_PROGRAM);
  const market = new PublicKey(SOL_PERP_MARKET);
  const d = derive(emberProgram, market, new PublicKey(ex.canonicalMint));

  // Market metadata. Deliberately NOT defaulted: `baseLotsDecimals` sets the
  // size of every hedge we place, so a missing field must stop the keeper, not
  // silently fall back to a constant that happens to be right today.
  const m = (snap.markets ?? []).find((x) => x.symbol === SOL_SYMBOL);
  if (!m || m.assetId === undefined || m.baseLotsDecimals === undefined) {
    throw new Error(
      `Phoenix snapshot has no usable ${SOL_SYMBOL} market entry (assetId / baseLotsDecimals) — ` +
        "refusing to size a hedge without it",
    );
  }
  const meta: MarketMeta = {
    assetId: m.assetId,
    baseLotsDecimals: m.baseLotsDecimals,
    markPrice: m.markPrice ?? 0,
    openInterestCapBaseLots: BigInt(m.openInterestCapBaseLots ?? 0),
  };

  const value: PhoenixConfig = {
    program: ex.programId ?? SOL_PERP_PROGRAM,
    emberProgram: EMBER_PROGRAM,
    logAuthority: LOG_AUTHORITY,
    globalConfig: ex.globalConfig,
    canonicalMint: ex.canonicalMint,
    globalVault,
    perpAssetMap,
    withdrawQueue,
    emberState: d.emberState.toBase58(),
    emberVault: d.emberVault.toBase58(),
    splineCollection: d.spline.toBase58(),
    market: market.toBase58(),
    arenaAccounts: arenas.map((a) => new PublicKey(a)),
    meta,
  };

  log.debug("phoenix config loaded", {
    arenas: value.arenaAccounts.length,
    global_config: value.globalConfig,
    asset_id: meta.assetId,
    base_lots_decimals: meta.baseLotsDecimals,
  });
  cache = { at: Date.now(), value };
  return value;
}

// ── Venue capacity ───────────────────────────────────────────────────────────

export type VolumeBasis = "median" | "p25" | "mean";

export interface VenueCapacity extends Capacity {
  markPrice: number;
  openInterestSol: number;
  openInterestUsd: number;
  dailyVolumeUsd: number;
  /** Full distribution so a volume spike is visible, not silently averaged in. */
  volumeStats: Array<{ days: number; mean: number; median: number; p25: number }>;
  measuredAt: string;
}

const quantile = (xs: number[], p: number): number => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) * p)];
};
const mean = (xs: number[]): number =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;

/**
 * Measure what Phoenix can absorb: the smaller of 15% of open interest and 25% of
 * a typical day's volume.
 *
 * Typical means the median. Volume is spiky enough that the mean can be more than
 * twice it, and the volume limit exists so that the position can be closed on an
 * ordinary day.
 */
export async function measureVenueCapacity(opts: {
  symbol?: string;
  basis?: VolumeBasis;
  windowDays?: number;
} = {}): Promise<VenueCapacity> {
  const symbol = opts.symbol ?? "SOL";
  const basis = opts.basis ?? "median";
  const windowDays = opts.windowDays ?? 30;

  const [statsRes, candles] = await Promise.all([
    phoenixGet<{ stats: Array<{ open_interest: number; mark_price: number; timestamp: string }> }>(
      `/v1/market/${symbol}/stats`,
    ),
    phoenixGet<Array<{ volumeQuote: number }>>(`/v1/candles/${symbol}?timeframe=1d`),
  ]);

  const now = statsRes.stats?.[statsRes.stats.length - 1];
  if (!now) throw new Error(`no stats for ${symbol}`);
  const withVol = candles.filter((c) => c.volumeQuote > 0);
  if (!withVol.length) throw new Error(`no volume history for ${symbol}`);

  const win = (n: number) => withVol.slice(-n).map((c) => c.volumeQuote);
  const pick = (xs: number[]) =>
    basis === "mean" ? mean(xs) : basis === "p25" ? quantile(xs, 0.25) : quantile(xs, 0.5);

  const openInterestUsd = now.open_interest * now.mark_price;
  const dailyVolumeUsd = pick(win(windowDays));

  return {
    ...capacity({ openInterestUsd, dailyVolumeUsd }),
    markPrice: now.mark_price,
    openInterestSol: now.open_interest,
    openInterestUsd,
    dailyVolumeUsd,
    volumeStats: [7, 14, 30, 60, 90]
      .filter((n) => withVol.length >= Math.min(n, 7))
      .map((n) => ({ days: n, mean: mean(win(n)), median: quantile(win(n), 0.5), p25: quantile(win(n), 0.25) })),
    measuredAt: now.timestamp,
  };
}

// ── The trader account, read on-chain ────────────────────────────────────────
//
// Phoenix's REST view can only see a trader that exists on MAINNET, so it can
// tell us nothing about a fork trader — which would leave the NAV path that
// gates every user deposit and withdrawal shipping without ever having been
// executed. Everything below is therefore read straight off the account, and
// REST is demoted to a cross-check.
//
// Offsets mirror `phoenix_cpi.rs:493-495` and are pinned by
// `trader_layout_tests` (Rust) and `test/unit/trader-layout.test.ts` (here).

/** `TRADER_QUOTE_COLLATERAL_OFFSET` — account-level settled collateral, i64, USDC 6dp. */
export const TRADER_QUOTE_COLLATERAL_OFFSET = 88;
/** `capacity`, u64 — how many posmap entries the account was sized for. */
export const TRADER_CAPACITY_OFFSET = 232;
/** `TRADER_POSMAP_ENTRIES_OFFSET`. 240 + 128 x 40 = 5360 lands exactly on a real account. */
export const TRADER_POSMAP_ENTRIES_OFFSET = 240;
/** `TRADER_POSMAP_STRIDE`. */
export const TRADER_POSMAP_STRIDE = 40;

/**
 * Byte offsets within one 40-byte position entry.
 *
 * `quoteEntry` is not documented; it was worked out on a fork by opening shorts of
 * two different sizes and comparing the account. It scales with size, so it is the
 * position's notional in USDC base units rather than its entry price, and marking
 * each fill with it reproduces the slippage that fill paid. The captured accounts
 * are in `test/fixtures`.
 */
export const POSMAP = {
  /** u64 — Phoenix asset id this entry belongs to. */
  assetId: 0,
  /** i64 — signed position size in base lots. Negative is short. */
  baseLots: 8,
  /** i64 — signed quote balance of the position, USDC 6dp. Positive for a short. */
  quoteEntry: 16,
  /** Cumulative funding index snapshotted at entry. Unused: funding settles into collateral. */
  fundingSnapshot: 24,
} as const;

export interface TraderPosition {
  /** Signed base lots. Negative is short, 0 means no position for this asset. */
  baseLots: bigint;
  /** Signed quote balance of the position, USDC 6dp. */
  quoteEntryUsdc: bigint;
  /** Account-level settled collateral, USDC 6dp. Includes realized funding and fees. */
  quoteCollateralUsdc: bigint;
}

/** Decode a trader account's position for one asset. Pure, so a fixture can pin it. */
export function decodeTraderPosition(data: Buffer, assetId: number): TraderPosition {
  const quoteCollateralUsdc =
    data.length >= TRADER_QUOTE_COLLATERAL_OFFSET + 8
      ? data.readBigInt64LE(TRADER_QUOTE_COLLATERAL_OFFSET)
      : 0n;

  const empty = { baseLots: 0n, quoteEntryUsdc: 0n, quoteCollateralUsdc };
  if (data.length < TRADER_POSMAP_ENTRIES_OFFSET + TRADER_POSMAP_STRIDE) return empty;

  const capacity = data.readBigUInt64LE(TRADER_CAPACITY_OFFSET);
  for (let i = 0n; i < capacity; i++) {
    const base = TRADER_POSMAP_ENTRIES_OFFSET + Number(i) * TRADER_POSMAP_STRIDE;
    if (base + TRADER_POSMAP_STRIDE > data.length) break;
    if (data.readBigUInt64LE(base + POSMAP.assetId) !== BigInt(assetId)) continue;
    return {
      baseLots: data.readBigInt64LE(base + POSMAP.baseLots),
      quoteEntryUsdc: data.readBigInt64LE(base + POSMAP.quoteEntry),
      quoteCollateralUsdc,
    };
  }
  return empty;
}

/**
 * Mark a position to market, in USDC base units.
 *
 * `baseLots x lotSize x price`, signed — negative for a short, because closing
 * it costs that much to buy back. Deriving lots→SOL from `baseLotsDecimals`
 * rather than a constant is the whole reason `MarketMeta` exists.
 */
export function positionValueUsdc(
  baseLots: bigint,
  solPrice1e8: bigint,
  baseLotsDecimals: number,
): bigint {
  // lots x (1e8 price) / (10^decimals lots-per-SOL x 100) -> USDC 6dp
  const divisor = 10n ** BigInt(baseLotsDecimals) * 100n;
  return (baseLots * solPrice1e8) / divisor;
}

/**
 * Total equity the vault holds at the venue: settled collateral, plus the open
 * position's quote balance, plus what that position is currently worth.
 *
 * At the fill price the last two cancel and equity is just collateral, which is
 * the invariant the fork test asserts. Afterwards they diverge by exactly the
 * unrealized PnL — and for a delta-hedged book that divergence is the mirror
 * image of the jitoSOL spot leg's, which is why NAV stays flat through a move.
 */
export function perpEquityUsdc(
  pos: TraderPosition,
  solPrice1e8: bigint,
  baseLotsDecimals: number,
): bigint {
  return (
    pos.quoteCollateralUsdc +
    pos.quoteEntryUsdc +
    positionValueUsdc(pos.baseLots, solPrice1e8, baseLotsDecimals)
  );
}

/** Derive the vault's Phoenix trader PDA. Mirrors `phoenix_cpi::trader_pda`. */
export function traderPda(vault: PublicKey, phoenixProgram: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("trader"), vault.toBuffer(), Buffer.from([0, 0])],
    phoenixProgram,
  )[0];
}

/** Read and decode the trader account. Returns null when it does not exist yet. */
export async function readTraderPosition(
  conn: Connection,
  trader: PublicKey,
  assetId: number,
): Promise<TraderPosition | null> {
  const info = await conn.getAccountInfo(trader, "confirmed");
  if (!info) return null;
  return decodeTraderPosition(info.data, assetId);
}
