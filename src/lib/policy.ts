/**
 * Keeper decisions as pure functions. No I/O, no clock, no RPC — every input is
 * an argument. That is what makes the interesting logic unit-testable, and it
 * is where the tests live (`test/unit/`).
 *
 * Nothing here builds or sends a transaction; callers turn a plan into
 * instructions.
 */

export const BPS = 10_000n;
export const PRICE_SCALE = 1_000_000_000n;

// ── Venue capacity ───────────────────────────────────────────────────────────

export interface CapacityInputs {
  /** Venue open interest, USD. */
  openInterestUsd: number;
  /** Daily traded volume, USD. Use a MEDIAN, not a mean — see `capacity()`. */
  dailyVolumeUsd: number;
  /** Share of OI we're willing to be. Default 0.15. */
  oiFraction?: number;
  /** Share of a day's volume a clean exit may take. Default 0.25. */
  volumeFraction?: number;
}

export interface Capacity {
  /** Max short notional the venue can absorb, USD. */
  hedgeUsd: number;
  oiLimbUsd: number;
  volumeLimbUsd: number;
  binds: "oi" | "volume";
}

/**
 * How much short the venue can carry: `min(15% of OI, 25% of daily volume)`.
 *
 * Past some share of the open interest, a short that is always on one side moves
 * the funding it is trying to earn. The volume limit is about getting out: closing
 * into a quarter of a day's trading is clean, and more is not. So
 * `dailyVolumeUsd` must be a typical day, a median rather than a mean.
 */
export function capacity(i: CapacityInputs): Capacity {
  const oiLimbUsd = i.openInterestUsd * (i.oiFraction ?? 0.15);
  const volumeLimbUsd = i.dailyVolumeUsd * (i.volumeFraction ?? 0.25);
  return {
    hedgeUsd: Math.min(oiLimbUsd, volumeLimbUsd),
    oiLimbUsd,
    volumeLimbUsd,
    binds: volumeLimbUsd < oiLimbUsd ? "volume" : "oi",
  };
}

// ── Perp margin health ───────────────────────────────────────────────────────

export interface MarginPlanInputs {
  /** Phoenix `effectiveCollateralQuoteLots`, in USDC base units. */
  effectiveCollateralUsdc: bigint;
  /** Phoenix `maintenanceMarginQuoteLots`, in USDC base units. Liquidation floor. */
  maintenanceMarginUsdc: bigint;
  /** `vault.usdc_margin_posted`. */
  postedMarginUsdc: bigint;
  /** Vault USDC ATA balance — the only source for a top-up. */
  idleUsdc: bigint;
  /** `Vault::liquidity_buffer_target()`; a top-up may never dip into it. */
  bufferTargetUsdc: bigint;
  /** `Vault::effective_nav_usdc()`; the ceiling is half of this. */
  effectiveNavUsdc: bigint;
  /** Capital deployed into the position (spot leg + margin). */
  deployedUsdc: bigint;
  /** `vault.min_margin_bps` — the floor a withdrawal may not breach. */
  minMarginBps: number;
  /** Add when health drops below this. Default 2.5. */
  addBelow?: number;
  /** Restore to this health. Default 4.0. */
  target?: number;
  /** Remove only when health exceeds this. Default 8.0. */
  removeAbove?: number;
  /** Deadband so the keeper doesn't churn on noise. */
  minActionUsdc: bigint;
}

export type MarginAction =
  /** `shortfallUsdc` is set when a top-up was WANTED but could not be funded —
   *  the caller uses it to ask the Kamino planner to unlend the difference. */
  | { kind: "none"; health: number; reason: string; shortfallUsdc?: bigint }
  | { kind: "add"; usdcAmount: bigint; health: number; shortfallUsdc: bigint }
  /** Reported only. The program cannot withdraw margin from a live position; closing returns it. */
  | { kind: "surplus"; usdcAmount: bigint; health: number };

/** margin ceiling: total posted may not exceed half of effective NAV. */
export const MAX_MARGIN_FRACTION_OF_NAV = 2n;

/**
 * Health = effectiveCollateral / maintenanceMargin. Liquidation at 1.0.
 *
 * This is the defence for a structural problem: the book is delta-neutral, but
 * the jitoSOL leg lives in the vault and the margin lives on Phoenix, and
 * Phoenix can only see its own side. On a rally the short's loss eats margin
 * while the offsetting jitoSOL gain sits somewhere Phoenix cannot count — so a
 * position that is economically fine gets liquidated. `emergency_close` will
 * not save it either, because NAV doesn't move in a hedged rally.
 *
 * Returns `none` with a reason rather than throwing on bad/absent input, so a
 * venue-API hiccup degrades to "do nothing and alert" instead of acting blind.
 */
export function planMarginTopUp(i: MarginPlanInputs): MarginAction {
  const addBelow = i.addBelow ?? 2.5;
  const target = i.target ?? 4.0;
  const removeAbove = i.removeAbove ?? 8.0;

  if (i.maintenanceMarginUsdc <= 0n) {
    // No maintenance requirement means no position (or unreadable state).
    return { kind: "none", health: Infinity, reason: "no maintenance requirement" };
  }

  const health = Number(i.effectiveCollateralUsdc) / Number(i.maintenanceMarginUsdc);
  if (!Number.isFinite(health)) {
    return { kind: "none", health: 0, reason: "health not computable" };
  }

  // ── Top up ──
  if (health < addBelow) {
    // Collateral needed to reach `target` health.
    const wanted =
      (i.maintenanceMarginUsdc * BigInt(Math.round(target * 1000))) / 1000n -
      i.effectiveCollateralUsdc;
    const shortfallUsdc = wanted > 0n ? wanted : 0n;

    // Clamp 1: never fund margin out of the withdrawal buffer.
    const spendable =
      i.idleUsdc > i.bufferTargetUsdc ? i.idleUsdc - i.bufferTargetUsdc : 0n;
    // Clamp 2: the on-chain venue-exposure ceiling.
    const ceiling = i.effectiveNavUsdc / MAX_MARGIN_FRACTION_OF_NAV;
    const headroom = ceiling > i.postedMarginUsdc ? ceiling - i.postedMarginUsdc : 0n;

    let amount = shortfallUsdc;
    if (amount > spendable) amount = spendable;
    if (amount > headroom) amount = headroom;

    if (amount < i.minActionUsdc) {
      return {
        kind: "none",
        health,
        reason:
          amount <= 0n
            ? "top-up needed but no headroom (buffer or margin ceiling)"
            : "below the action deadband",
        shortfallUsdc,
      };
    }
    return { kind: "add", usdcAmount: amount, health, shortfallUsdc };
  }

  // ── Surplus margin ──
  // Margin earns nothing, so a defensive top-up costs yield until the position
  // closes. The program cannot take it back off a live position, so this only
  // reports it: whether closing early is worth the round trip is a judgement.
  if (health > removeAbove) {
    const keep = (i.maintenanceMarginUsdc * BigInt(Math.round(target * 1000))) / 1000n;
    const surplus = i.effectiveCollateralUsdc > keep ? i.effectiveCollateralUsdc - keep : 0n;
    if (surplus < i.minActionUsdc) {
      return { kind: "none", health, reason: "surplus below the action deadband" };
    }
    return { kind: "surplus", usdcAmount: surplus, health };
  }

  return { kind: "none", health, reason: "health within band" };
}

/**
 * Adverse price move (as a fraction) that would take the position to
 * liquidation. Reported for alerting — "5% away" is far more legible on a page
 * than a health ratio.
 */
export function distanceToLiquidation(args: {
  effectiveCollateralUsdc: bigint;
  maintenanceMarginUsdc: bigint;
  notionalUsdc: bigint;
}): number {
  if (args.notionalUsdc <= 0n) return Infinity;
  const cushion = args.effectiveCollateralUsdc - args.maintenanceMarginUsdc;
  if (cushion <= 0n) return 0;
  return Number(cushion) / Number(args.notionalUsdc);
}

// ── Regime threshold ─────────────────────────────────────────────────────────

export interface ThresholdInputs {
  /** USDC lending APY as a fraction, e.g. 0.04. */
  lendApy: number;
  /** jitoSOL staking APY as a fraction, e.g. 0.07. */
  stakeApy: number;
  /** Margin as a fraction of notional (~0.091 for 10x). */
  marginFraction: number;
  /** Amortized round-trip perp fee, fraction of notional. */
  perpFees: number;
  /** Switch cost + jitoSOL depeg premium, fraction. */
  riskBuffer: number;
  /** `vault.funding_threshold_normal_bps` — the on-chain safety floor. */
  onchainFloorBps: number;
}

/**
 * Operational open-threshold in bps, floored at the on-chain gate.
 *
 * STANDARD (jitoSOL long + SOL short) beats PARKED (USDC in Kamino) when
 *   (STAKE + funding − fees)·(1−m) >= LEND
 *   => funding >= LEND/(1−m) − STAKE + fees        (the carry break-even)
 *
 * The operational threshold adds a risk/switch buffer on top, then floors at
 * the on-chain gate so the keeper can never be looser than the program.
 */
export function computeDynamicThresholdBps(i: ThresholdInputs): number {
  const breakeven = i.lendApy / (1 - i.marginFraction) - i.stakeApy + i.perpFees;
  const dyn = Math.round((breakeven + i.riskBuffer) * 10_000);
  return Math.max(i.onchainFloorBps, dyn);
}

// ── Staking rate from stake-pool drift ───────────────────────────────────────

/**
 * Minimum window before a drift reading is usable.
 *
 * The jitoSOL/SOL exchange rate is a cumulative index that only moves at epoch
 * boundaries (~2 days on Solana), not continuously. Sampling faster than that
 * reads either zero drift or one epoch's entire step, and annualising a single
 * step gives nonsense. Three days spans at least one boundary; the EWMA in
 * `KeeperState.noteStakeRatio` smooths the rest.
 */
export const STAKE_SAMPLE_MIN_SEC = 3 * 86_400;

/** Above this, treat the derived rate as a bad read rather than folding it in. */
export const STAKE_APY_SANITY_MAX = 0.5;

/**
 * Annualised staking rate implied by two samples of the stake-pool index.
 *
 * Returns `undefined` rather than a number whenever the reading cannot be
 * trusted, because the caller's fallback (the configured default) is safer than
 * a fabricated rate. This matters in one direction especially: understating the
 * staking rate raises the open-threshold and parks the vault, which costs a
 * little yield, while overstating it holds a hedge that no longer pays for
 * itself. Silence is the conservative answer.
 *
 * A strictly-flat index is one of the untrusted cases. A live pool always
 * accrues across three days, so zero drift means the source is not live — on
 * devnet `getJitosolSolRatio` returns a constant 1.0, and folding that in as a
 * 0% staking rate would park the vault permanently for a mock.
 */
export function stakeApyFromDrift(a: {
  prevRatio: number;
  prevAt: number;
  ratio: number;
  at: number;
}): number | undefined {
  const dt = a.at - a.prevAt;
  if (!(dt >= STAKE_SAMPLE_MIN_SEC)) return undefined;
  if (!Number.isFinite(a.ratio) || !Number.isFinite(a.prevRatio)) return undefined;
  if (a.prevRatio <= 0 || a.ratio <= 0) return undefined;
  // The index only ever rises. Flat means a dead source; a fall means a bad
  // read or a slashing event. Neither is a rate.
  if (a.ratio <= a.prevRatio) return undefined;

  const apy = Math.pow(a.ratio / a.prevRatio, 31_536_000 / dt) - 1;
  if (!Number.isFinite(apy) || apy <= 0 || apy > STAKE_APY_SANITY_MAX) return undefined;
  return apy;
}

export type Regime = "STANDARD" | "PARKED";

/**
 * Hysteresis band around the threshold.
 *
 * Enter STANDARD only when funding is clearly above (dyn + band); once short,
 * hold until it drops clearly below (dyn − band). The band covers the
 * round-trip switch cost, so the vault doesn't churn when funding chops around
 * the line — the single biggest yield leak at realistic near-zero funding.
 */
export function desiredRegime(args: {
  emaBps: number;
  thresholdBps: number;
  hysteresisBps: number;
  currentMode: "Idle" | "Normal" | "WindDown" | "Unknown";
}): Regime {
  const enter = args.thresholdBps + args.hysteresisBps;
  const exit = args.thresholdBps - args.hysteresisBps;
  const want = args.currentMode === "Normal" ? args.emaBps >= exit : args.emaBps >= enter;
  return want ? "STANDARD" : "PARKED";
}

// ── Harvest ──────────────────────────────────────────────────────────────────

export interface HarvestInputs {
  /** Live cToken value minus on-chain cost basis. */
  unrecognizedUsdc: bigint;
  /** Effective NAV, for the bps floor. */
  effectiveNavUsdc: bigint;
  minUsdc: bigint;
  minBps: number;
  maxIntervalSec: number;
  lastHarvestAt: number | undefined;
  nowSec: number;
}

/**
 * Should we crystallize Kamino interest into NAV?
 *
 * Background: `settle` values the lent position at COST BASIS, and a partial
 * unlend is NAV-neutral (`basis_burn = min(received, basis)`), so interest only
 * reaches the share price on a FULL unlend. Without this the share price is
 * flat for the whole time the vault is parked.
 *
 * The bps floor doubles as the bound on the share-price step: harvesting at
 * 1bp of NAV means the discontinuity is at most ~1bp.
 */
export function harvestDue(i: HarvestInputs): boolean {
  if (i.unrecognizedUsdc <= 0n) return false;

  const bpsFloor = (i.effectiveNavUsdc * BigInt(Math.round(i.minBps))) / BPS;
  const floor = bpsFloor > i.minUsdc ? bpsFloor : i.minUsdc;
  if (i.unrecognizedUsdc >= floor) return true;

  // Time-based backstop: a small position still compounds, and a stale harvest
  // means a stale share price.
  if (i.lastHarvestAt === undefined) return false;
  return i.nowSec - i.lastHarvestAt >= i.maxIntervalSec;
}

// ── Idle balancing (lend / unlend / queue funding) ───────────────────────────

export interface IdlePlanInputs {
  /** Vault USDC ATA balance. */
  idleUsdc: bigint;
  /** `Vault::liquidity_buffer_target()` — mirrored, not recomputed here. */
  bufferTargetUsdc: bigint;
  /** Sum of what `process_withdrawal` will pay for pending requests. */
  queueNeedUsdc: bigint;
  /**
   * USDC a margin top-up wants but cannot reach.
   *
   * Same reasoning as `queueNeedUsdc`: margin is funded from idle, and this
   * planner drives idle down to the instant tranche every tick, so without the
   * need arriving here the defensive top-up could never be funded at any vault
   * size — the money is all in cTokens and nothing was asking for it back.
   */
  marginNeedUsdc: bigint;
  /**
   * Float kept liquid so an admin `collect_fees` never needs an emergency
   * unlend (that instruction requires idle >= pending_perf_fees).
   */
  opsFloatUsdc: bigint;
  /** Live redemption value of lent cTokens. */
  lentValueUsdc: bigint;
  lentCollateral: bigint;
  minLendUsdc: bigint;
  deadbandUsdc: bigint;
  /**
   * Redeem everything and lend nothing, ignoring every target. The operator
   * path into wind-down: `init_wind_down` refuses while anything is lent, and
   * both unlend instructions are keeper-only, so the keeper is the only thing
   * that can clear the way.
   */
  drain?: boolean;
}

export type IdleAction =
  | { kind: "none"; desiredIdleUsdc: bigint }
  | { kind: "lend"; usdcAmount: bigint; desiredIdleUsdc: bigint }
  | {
      kind: "unlend";
      /** Requested USDC; the caller converts to cTokens via the exchange rate. */
      wantUsdc: bigint;
      /** True when we should just redeem everything (also crystallizes interest). */
      full: boolean;
      desiredIdleUsdc: bigint;
      /** Set when even a full redemption cannot cover the target. */
      shortfallUsdc: bigint;
    };

/**
 * One target, one action. Folding the withdrawal queue into `desiredIdle`
 * rather than special-casing "unlend to cover" means a single planner owns all
 * Kamino movement and the two can never fight each other.
 */
export function planIdle(i: IdlePlanInputs): IdleAction {
  if (i.drain) {
    const desiredIdle = i.idleUsdc + i.lentValueUsdc;
    if (i.lentCollateral === 0n) return { kind: "none", desiredIdleUsdc: desiredIdle };
    return {
      kind: "unlend",
      wantUsdc: i.lentValueUsdc,
      full: true,
      desiredIdleUsdc: desiredIdle,
      shortfallUsdc: 0n,
    };
  }

  const desiredIdle =
    i.bufferTargetUsdc + i.queueNeedUsdc + i.marginNeedUsdc + i.opsFloatUsdc;

  if (i.idleUsdc + i.deadbandUsdc < desiredIdle) {
    const shortfall = desiredIdle - i.idleUsdc;
    // Redeeming most of the position? Take all of it — simpler, and it
    // recognizes the accrued interest as a side effect.
    const nearlyAll = i.lentValueUsdc > 0n && shortfall * 100n >= i.lentValueUsdc * 95n;
    const full = nearlyAll || shortfall >= i.lentValueUsdc;
    return {
      kind: "unlend",
      wantUsdc: shortfall < i.lentValueUsdc ? shortfall : i.lentValueUsdc,
      full,
      desiredIdleUsdc: desiredIdle,
      shortfallUsdc: shortfall > i.lentValueUsdc ? shortfall - i.lentValueUsdc : 0n,
    };
  }

  const surplus = i.idleUsdc > desiredIdle ? i.idleUsdc - desiredIdle : 0n;
  if (surplus >= i.minLendUsdc && surplus > i.deadbandUsdc) {
    return { kind: "lend", usdcAmount: surplus, desiredIdleUsdc: desiredIdle };
  }
  return { kind: "none", desiredIdleUsdc: desiredIdle };
}

// ── Queue ────────────────────────────────────────────────────────────────────

/**
 * What `process_withdrawal` will pay: `min(usdc_owed, shares × price / 1e9)`.
 * `usdc_owed` is an upper bound fixed at request time; a NAV fall haircuts it.
 */
export function payableUsdc(req: { usdcOwed: bigint; sharesBurned: bigint }, price1e9: bigint): bigint {
  const claim = (req.sharesBurned * price1e9) / PRICE_SCALE;
  return claim < req.usdcOwed ? claim : req.usdcOwed;
}

export interface QueuePlanItem<T> {
  request: T;
  payableUsdc: bigint;
}

/**
 * Which requests we can actually pay this tick, in strict FIFO order.
 *
 * Stops at the first unaffordable request — FIFO means we cannot skip it, and
 * `process_withdrawal` would revert with `InsufficientLiquidityBuffer` anyway.
 * Bounded per tick so a long queue can't starve the settle heartbeat and blow
 * the 30-minute NAV-staleness SLO.
 */
export function planQueueDrain<T extends { usdcOwed: bigint; sharesBurned: bigint }>(args: {
  requests: T[];
  idleUsdc: bigint;
  price1e9: bigint;
  maxPerTick: number;
}): { drain: Array<QueuePlanItem<T>>; blockedBy?: QueuePlanItem<T>; remainingIdle: bigint } {
  const drain: Array<QueuePlanItem<T>> = [];
  let idle = args.idleUsdc;

  for (const request of args.requests.slice(0, args.maxPerTick)) {
    const pay = payableUsdc(request, args.price1e9);
    if (pay > idle) return { drain, blockedBy: { request, payableUsdc: pay }, remainingIdle: idle };
    idle -= pay;
    drain.push({ request, payableUsdc: pay });
  }
  return { drain, remainingIdle: idle };
}

/** Total the queue needs, for `planIdle`. Uses every pending request. */
export function queueNeedUsdc<T extends { usdcOwed: bigint; sharesBurned: bigint }>(
  requests: T[],
  price1e9: bigint,
): bigint {
  return requests.reduce((sum, r) => sum + payableUsdc(r, price1e9), 0n);
}


// ── Normal-mode NAV composition ──────────────────────────────────────────────
//
// While Parked, `settle` computes NAV entirely on-chain and stamps
// `last_nav_attest_ts` with it. The moment a position opens that stops:
// settle.rs takes the `position active; cached_nav unchanged` branch and
// deliberately does NOT stamp the timestamp, because marking a NAV fresh while
// the position-side value is unknown would let users transact at a stale mark.
//
// So in Normal mode `attest_nav` is the ONLY writer of both NAV and that
// timestamp, and the whole 30-minute user-facing SLO transfers to it. The
// functions below are how the keeper computes the number it posts.

/** What NAV is made of while a position is open. All USDC figures are 6dp. */
export interface NavComponents {
  /** Vault USDC ATA balance. */
  idleUsdc: bigint;
  /** `vault.usdc_lent_kamino` — cost basis, matching what settle uses. */
  lentIdleUsdc: bigint;
  /** Vault jitoSOL ATA balance, native 1e9. */
  jitosolNative: bigint;
  /** Pyth jitoSOL/USD scaled 1e8, as `oracle::read_jitosol_usd_1e8` returns it. */
  jitosolUsd1e8: bigint;
  /**
   * Phoenix trader equity: settled quote collateral PLUS unrealized PnL on the
   * open short. Signed — a short under water carries less than was posted.
   */
  perpEquityUsdc: bigint;
}

/**
 * jitoSOL balance × oracle, in USDC base units.
 *
 * Mirrors attest_nav.rs exactly: `native × usd_1e8 / 1e11`. The divisor is
 * `1e9 (native) × 1e8 (price) / 1e6 (usdc)` — keep it in lockstep with the Rust,
 * because this is the term the on-chain sanity band is computed from.
 */
export function jitosolValueUsdc(native: bigint, usd1e8: bigint): bigint {
  if (native <= 0n || usd1e8 <= 0n) return 0n;
  return (native * usd1e8) / 100_000_000_000n;
}

export interface ComposedNav {
  navUsdc: bigint;
  jitosolUsdc: bigint;
  /** The on-chain upper bound in attest_nav.rs, for a pre-send guard. */
  oracleCeilingUsdc: bigint;
  /** The on-chain lower bound's components (margin excluded, as in the Rust). */
  oracleFloorComponentsUsdc: bigint;
}

/**
 * Total NAV while a position is open, plus the two oracle bounds the program
 * will check it against.
 *
 * The parked terms are identical to settle.rs's Idle branch; Normal adds the
 * jitoSOL spot leg and the Phoenix equity. Note the ceiling uses
 * `postedMarginUsdc × 2` rather than the equity — that is the program's own
 * envelope (`margin_envelope`), and it is deliberately generous because the
 * program cannot see uPnL.
 */
export function composeNormalNav(c: NavComponents, postedMarginUsdc: bigint): ComposedNav {
  const jitosolUsdc = jitosolValueUsdc(c.jitosolNative, c.jitosolUsd1e8);
  const parked = c.idleUsdc + c.lentIdleUsdc;
  const total = parked + jitosolUsdc + c.perpEquityUsdc;

  const oracleFloorComponentsUsdc = parked + jitosolUsdc;
  const oracleCeilingUsdc = oracleFloorComponentsUsdc + postedMarginUsdc * 2n;

  return {
    navUsdc: total < 0n ? 0n : total,
    jitosolUsdc,
    oracleCeilingUsdc,
    oracleFloorComponentsUsdc,
  };
}

/** attest_nav.rs: `NAV_ATTEST_SANITY_BAND_BPS`. */
export const NAV_ATTEST_SANITY_BAND_BPS = 5_000n;

export interface NavAttestGuardInputs {
  proposedNavUsdc: bigint;
  /** `vault.cached_nav_usdc`. */
  prevNavUsdc: bigint;
  /** `now - vault.last_nav_attest_ts`. */
  elapsedSec: number;
  maxNavChangeBpsPerHour: number;
  oracleCeilingUsdc: bigint;
  oracleFloorComponentsUsdc: bigint;
}

export type NavAttestVerdict =
  /** Send this value. `clamped` means the per-hour cap bit. */
  | { kind: "post"; navUsdc: bigint; clamped: boolean; requestedUsdc: bigint }
  /** Do not send — the program would revert, or there is nothing to say. */
  | { kind: "skip"; reason: string }
  /** The composed NAV is outside the oracle band: something is wrong upstream. */
  | { kind: "refuse"; reason: string; navUsdc: bigint };

/**
 * Decide what to post, mirroring every check in `attest_nav.rs` so the keeper
 * never spends a transaction learning that the program disagrees.
 *
 * The per-hour cap is CLAMPED rather than treated as a failure. That choice
 * matters: if the honest NAV moved further than the cap allows, refusing to
 * attest would freeze `last_nav_attest_ts`, and 30 minutes later every user
 * path reverts `NavStale` — the vault goes quiet in exactly the mode that
 * carries perp risk. Posting the capped value keeps NAV live and converges on
 * the true figure over subsequent ticks; the caller alerts on `clamped`.
 *
 * The oracle band is NOT clamped. Landing outside it means the composition is
 * wrong (a bad oracle read, a mis-scaled Phoenix figure) rather than merely
 * fast-moving, and attesting a number we don't believe is worse than going
 * stale — the 2h `NavAttesterStalled` auto-pause is the backstop for that.
 */
export function planNavAttest(i: NavAttestGuardInputs): NavAttestVerdict {
  const proposed = i.proposedNavUsdc;
  if (proposed < 0n) return { kind: "refuse", reason: "composed NAV is negative", navUsdc: proposed };

  // attest_nav.rs forbids ANY change when no time has passed (same-slot
  // re-attestation would otherwise let a keeper bounce NAV uncapped).
  if (i.elapsedSec <= 0 && i.prevNavUsdc > 0n && proposed !== i.prevNavUsdc) {
    return { kind: "skip", reason: "same-slot re-attestation: the program forbids any change" };
  }

  // Oracle band, both sides. Same arithmetic as the Rust.
  const band = (i.oracleCeilingUsdc * NAV_ATTEST_SANITY_BAND_BPS) / BPS;
  const upper = i.oracleCeilingUsdc + band;
  const floorBand = (i.oracleFloorComponentsUsdc * NAV_ATTEST_SANITY_BAND_BPS) / BPS;
  const lower = i.oracleFloorComponentsUsdc - floorBand;

  if (proposed > upper) {
    return { kind: "refuse", reason: `NAV ${proposed} exceeds the oracle ceiling ${upper}`, navUsdc: proposed };
  }
  if (proposed < lower) {
    return { kind: "refuse", reason: `NAV ${proposed} is below the oracle floor ${lower}`, navUsdc: proposed };
  }

  // Per-hour relative cap. Bootstrap (prev == 0) is uncapped, as in the Rust.
  if (i.prevNavUsdc === 0n) {
    return { kind: "post", navUsdc: proposed, clamped: false, requestedUsdc: proposed };
  }

  const maxBpsWindow = (BigInt(i.maxNavChangeBpsPerHour) * BigInt(Math.max(0, i.elapsedSec))) / 3_600n;
  const maxDelta = (i.prevNavUsdc * maxBpsWindow) / BPS;
  const delta = proposed >= i.prevNavUsdc ? proposed - i.prevNavUsdc : i.prevNavUsdc - proposed;

  if (delta <= maxDelta) {
    return { kind: "post", navUsdc: proposed, clamped: false, requestedUsdc: proposed };
  }
  const capped = proposed >= i.prevNavUsdc ? i.prevNavUsdc + maxDelta : i.prevNavUsdc - maxDelta;
  if (capped === i.prevNavUsdc) {
    // The window is too short to permit any movement at all. Posting the
    // unchanged value is still worth doing — it refreshes the timestamp, which
    // is the half of this instruction that keeps users transacting.
    return { kind: "post", navUsdc: i.prevNavUsdc, clamped: true, requestedUsdc: proposed };
  }
  return { kind: "post", navUsdc: capped, clamped: true, requestedUsdc: proposed };
}

// ── Hedge sizing ─────────────────────────────────────────────────────────────

/**
 * Base lots needed to hedge a jitoSOL balance.
 *
 * jitoSOL is worth more than one SOL and the gap widens every epoch, so the
 * exposure is `jitoSOL × redemption rate`. Hedging one for one would leave about a
 * quarter of it open. SOL then converts to lots at the market's `baseLotsDecimals`:
 * 2 for SOL-PERP, so a lot is 0.01 SOL. Rounds to the nearest lot.
 */
export function hedgeLotsForSpot(args: {
  /** Vault jitoSOL balance, native 1e9. */
  jitosolNative: bigint;
  /** jitoSOL/SOL redemption rate scaled 1e9 (the Jito stake-pool ratio). */
  jitosolPerSol1e9: bigint;
  /** Phoenix market `baseLotsDecimals`. */
  baseLotsDecimals: number;
}): bigint {
  if (args.jitosolNative <= 0n || args.jitosolPerSol1e9 <= 0n) return 0n;
  const solNative = (args.jitosolNative * args.jitosolPerSol1e9) / PRICE_SCALE; // 1e9 SOL
  const lotsPerSol = 10n ** BigInt(args.baseLotsDecimals);
  // round-to-nearest on the division by 1e9
  return (solNative * lotsPerSol + PRICE_SCALE / 2n) / PRICE_SCALE;
}

export interface DeployPlanInputs {
  /**
   * `Vault::spendable_idle_usdc(idle)` — NOT the raw ATA balance, and not
   * `idle - liquidity_buffer_target` either. `open_position.rs:190` gates on
   * exactly this two-limb rule, so anything else here either under-deploys or
   * reverts `LendingBreachesBuffer`. Use `spendableIdleFor` from `lib/vault.ts`.
   */
  spendableIdleUsdc: bigint;
  /** Target margin as a fraction of deployed capital (KEEPER `MARGIN_FRACTION`). */
  marginFraction: number;
  /** `vault.min_margin_bps` — the on-chain floor open_position enforces. */
  minMarginBps: number;
  /** Don't open for less than this. */
  minDeployUsdc: bigint;
  /**
   * Basis points of the spendable amount to leave unused.
   *
   * Deploying to the exact last base unit of the buffer is a race we lose:
   * `spendableIdleUsdc` is computed from a vault view read at plan time, and
   * `open_position` re-computes it from the ATA balance at EXECUTION time. Any
   * deposit, withdrawal or fee accrual in between moves the boundary and the
   * transaction reverts `LendingBreachesBuffer` — observed on a fork simulating
   * a deployment sized to the exact limit. The cost of the headroom is a few
   * bps of idle capital; the cost of not having it is a duty that fails
   * intermittently and pages.
   */
  headroomBps?: number;
  /** Venue capacity limb, USD, from `capacity()`. Undefined = unmeasured. */
  venueHedgeUsd?: number;
}

export type DeployPlan =
  | { kind: "none"; reason: string }
  | { kind: "open"; amountUsdc: bigint; marginUsdc: bigint; swapUsdc: bigint };

/**
 * Split idle USDC into the two legs of an opening: `margin` goes to Phoenix and
 * `swap` buys jitoSOL.
 *
 * The margin share is the larger of the configured fraction and the vault's own
 * floor, rounded up, because the program rejects anything short of the floor.
 *
 * The liquidity buffer is already out of the number by the time it gets here, in
 * `spendableIdleUsdc`.
 */
export function planDeploy(i: DeployPlanInputs): DeployPlan {
  const deployable = i.spendableIdleUsdc;
  if (deployable < i.minDeployUsdc) {
    return { kind: "none", reason: `spendable ${deployable} below the ${i.minDeployUsdc} floor` };
  }

  // Back off the boundary before anything else — see `headroomBps`.
  const headroomBps = BigInt(i.headroomBps ?? 50);
  let amountUsdc = deployable - (deployable * headroomBps) / BPS;
  if (amountUsdc < i.minDeployUsdc) {
    return { kind: "none", reason: `spendable ${deployable} leaves too little after headroom` };
  }
  if (i.venueHedgeUsd !== undefined) {
    const capUsdc = BigInt(Math.max(0, Math.floor(i.venueHedgeUsd * 1e6)));
    if (capUsdc === 0n) return { kind: "none", reason: "venue capacity measured at zero" };
    if (amountUsdc > capUsdc) amountUsdc = capUsdc;
  }

  const fracBps = BigInt(Math.ceil(i.marginFraction * 10_000));
  const marginBps = fracBps > BigInt(i.minMarginBps) ? fracBps : BigInt(i.minMarginBps);
  if (marginBps >= BPS) return { kind: "none", reason: "margin fraction leaves nothing for the spot leg" };

  // Round UP so the on-chain `margin >= amount * min_margin_bps / 1e4` never
  // fails by one base unit.
  const marginUsdc = (amountUsdc * marginBps + BPS - 1n) / BPS;
  const swapUsdc = amountUsdc - marginUsdc;
  if (swapUsdc <= 0n) return { kind: "none", reason: "no capital left for the spot leg after margin" };

  return { kind: "open", amountUsdc, marginUsdc, swapUsdc };
}

// ── Delta maths — mirrors of `state/vault.rs` ────────────────────────────────
//
// Bit-for-bit counterparts of the Rust, and property-tested against reference
// transliterations in `test/unit/delta.test.ts`. The keeper must reach the
// same target the program does, or it will build a rebalance the program then
// rejects — burning a transaction to learn something it could have computed.
//
// Note the unit: LOT LAMPORTS, not `baseLotsDecimals`. The program stores
// `perp_base_lot_lamports` because a field name ending `_1e9` breaks Anchor's
// IDL camelCase, and the two representations must not drift apart here.

/** Rust: `jitosol_to_sol_1e9`. jitoSOL is not SOL — it accrues against it. */
export function jitosolToSol1e9(jitosolNative: bigint, rr1e9: bigint): bigint {
  if (jitosolNative <= 0n || rr1e9 <= 0n) return 0n;
  return (jitosolNative * rr1e9) / PRICE_SCALE;
}

/** Rust: `hedge_target_lots`. Rounds to nearest — half a lot is untradeable. */
export function hedgeTargetLots(sol1e9: bigint, baseLotLamports: bigint): bigint {
  if (baseLotLamports <= 0n || sol1e9 <= 0n) return 0n;
  return (sol1e9 + baseLotLamports / 2n) / baseLotLamports;
}

/** Rust: `lots_to_usdc`. Same 1e11 divisor `attest_nav` uses for the spot leg. */
export function lotsToUsdc(lots: bigint, baseLotLamports: bigint, solPrice1e8: bigint): bigint {
  if (lots <= 0n) return 0n;
  return (lots * baseLotLamports * solPrice1e8) / 100_000_000_000n;
}

/** Rust: `delta_bps`. Zero NAV reports no delta rather than dividing by it. */
export function deltaBps(deltaUsdc: bigint, effectiveNavUsdc: bigint): bigint {
  if (effectiveNavUsdc <= 0n) return 0n;
  return (deltaUsdc * BPS) / effectiveNavUsdc;
}

/**
 * Rust: `max_lots_for_collateral`. The largest short the posted collateral can
 * carry — a different quantity from the hedge target, which is a function of the
 * spot leg. `rebalance_hedge` computes the target and clamps it by this.
 */
export function maxLotsForCollateral(args: {
  quoteCollateralUsdc: bigint;
  minMarginBps: number;
  baseLotLamports: bigint;
  solPrice1e8: bigint;
}): bigint {
  if (args.minMarginBps === 0) return 2n ** 64n - 1n;
  if (args.quoteCollateralUsdc <= 0n || args.baseLotLamports <= 0n || args.solPrice1e8 <= 0n) return 0n;
  const supportedNotional = (args.quoteCollateralUsdc * BPS) / BigInt(args.minMarginBps);
  const perLot = args.baseLotLamports * args.solPrice1e8;
  return (supportedNotional * 100_000_000_000n) / perLot;
}

export interface RebalancePlanInputs {
  /** Vault jitoSOL ATA balance, native 1e9. */
  jitosolNative: bigint;
  /** Stake-pool redemption rate, 1e9 scale. */
  jitosolPerSol1e9: bigint;
  /** Signed position from the VENUE. Negative is short. */
  currentBaseLots: bigint;
  baseLotLamports: bigint;
  solPrice1e8: bigint;
  effectiveNavUsdc: bigint;
  /** `vault.delta_band_bps`. 0 disables rebalancing. */
  deltaBandBps: number;
  /** `vault.max_rebalance_clip_lots`. 0 = unclipped. */
  maxClipLots: bigint;
  /** `vault.max_position_base_lots`. 0 = uncapped. */
  maxPositionBaseLots: bigint;
  /** Settled collateral at the venue. Bounds how large a short can be carried. */
  quoteCollateralUsdc: bigint;
  /** `vault.min_margin_bps`. 0 disables the collateral bound. */
  minMarginBps: number;
}

export type RebalancePlan =
  | { kind: "none"; reason: string; observedBps: bigint; targetLots: bigint }
  | {
      kind: "rebalance";
      targetLots: bigint;
      currentLots: bigint;
      /** Lots the order will move, after clipping. */
      orderLots: bigint;
      increase: boolean;
      observedBps: bigint;
      clipped: boolean;
      /** True when posted collateral, not the clip, limited the increase. */
      collateralCapped: boolean;
    };

/**
 * Decide whether to rebalance, and by how much.
 *
 * Mirrors `rebalance_hedge`'s own gates so the keeper never sends a transaction
 * the program will reject. It does NOT supply the size to the program — the
 * program recomputes everything — but it must agree, or the keeper would call
 * pointlessly (or fail to call when it should).
 */
export function planRebalance(i: RebalancePlanInputs): RebalancePlan {
  const targetLots = hedgeTargetLots(
    jitosolToSol1e9(i.jitosolNative, i.jitosolPerSol1e9),
    i.baseLotLamports,
  );
  if (i.deltaBandBps <= 0 || i.baseLotLamports <= 0n) {
    return { kind: "none", reason: "rebalancing disabled", observedBps: 0n, targetLots };
  }
  // A positive reading means the book is long the perp too — not a state the
  // resize path should try to trade out of, and the program rejects it.
  if (i.currentBaseLots > 0n) {
    return { kind: "none", reason: "venue position is long, not short", observedBps: 0n, targetLots };
  }
  const currentLots = -i.currentBaseLots;

  const increase = targetLots >= currentLots;
  const gapLots = increase ? targetLots - currentLots : currentLots - targetLots;
  const observedBps = deltaBps(
    lotsToUsdc(gapLots, i.baseLotLamports, i.solPrice1e8),
    i.effectiveNavUsdc,
  );
  if (observedBps < BigInt(i.deltaBandBps)) {
    return { kind: "none", reason: `delta ${observedBps}bps inside the ${i.deltaBandBps}bps band`, observedBps, targetLots };
  }

  let orderLots = i.maxClipLots > 0n && gapLots > i.maxClipLots ? i.maxClipLots : gapLots;
  const clipped = orderLots < gapLots;
  if (orderLots <= 0n) {
    return { kind: "none", reason: "nothing to trade after clipping", observedBps, targetLots };
  }

  // The cap binds on the RESULTING total, never the increment — the program
  // enforces it that way so a keeper cannot step past it one clip at a time.
  if (increase && i.maxPositionBaseLots > 0n) {
    const resulting = currentLots + orderLots;
    if (resulting > i.maxPositionBaseLots) {
      const room = i.maxPositionBaseLots > currentLots ? i.maxPositionBaseLots - currentLots : 0n;
      if (room === 0n) {
        return {
          kind: "none",
          reason: `already at the ${i.maxPositionBaseLots}-lot position cap`,
          observedBps,
          targetLots,
        };
      }
      orderLots = room;
    }
  }

  // The collateral bound. Growing the short raises the maintenance requirement
  // while collateral stays put, so an unbounded correction can walk the book
  // toward a liquidation while "fixing" delta. Clamp rather than refuse: a
  // partial correction is still an improvement, and the flag tells the operator
  // the position needs margin rather than another call.
  let collateralCapped = false;
  if (increase) {
    const supported = maxLotsForCollateral({
      quoteCollateralUsdc: i.quoteCollateralUsdc,
      minMarginBps: i.minMarginBps,
      baseLotLamports: i.baseLotLamports,
      solPrice1e8: i.solPrice1e8,
    });
    if (currentLots + orderLots > supported) {
      const room = supported > currentLots ? supported - currentLots : 0n;
      if (room === 0n) {
        return {
          kind: "none",
          reason: `collateral carries only ${supported} lots; the position already holds ${currentLots}`,
          observedBps,
          targetLots,
        };
      }
      orderLots = room;
      collateralCapped = true;
    }
  }

  return { kind: "rebalance", targetLots, currentLots, orderLots, increase, observedBps, clipped, collateralCapped };
}

// ── The margin waterfall ─────────────────────────────────────────────────────

export interface MarginSourceInputs {
  /** USDC the top-up needs. */
  neededUsdc: bigint;
  /** `spendable_idle_usdc(idle)` — what may leave the vault without breaching the buffer. */
  spendableIdleUsdc: bigint;
  /** `vault.usdc_lent_kamino` — recallable, but costs an unlend first. */
  lentUsdc: bigint;
  /** Current signed venue position; sizing a de-lever needs it. */
  currentBaseLots: bigint;
}

export type MarginSource =
  | { kind: "idle"; usdcAmount: bigint }
  | { kind: "unlend"; usdcAmount: bigint }
  /** De-lever: buy back `lots` and sell the matching spot slice. */
  | { kind: "delever"; lots: bigint; fractionBps: bigint }
  | { kind: "none"; reason: string };

/**
 * Where the next dollar of margin comes from.
 *
 * The order is not arbitrary — it is cheapest-and-least-invasive first:
 *
 *   1. **Idle USDC.** Free. Touches nothing but the buffer arithmetic.
 *   2. **Unlend from Kamino.** Costs a CPI and forgoes lending yield, but the
 *      position is untouched.
 *   3. **De-lever.** Last, because it permanently shrinks the strategy and
 *      realises slippage on both legs.
 *
 * Reaching step 3 is the case worth understanding. Margin runs short in a RALLY,
 * because that is when the short loses — so the naive fix, selling jitoSOL, would
 * shrink the long leg while the short stays whole and leave the vault net short
 * into a rising market. `reduce_position` moves both legs together, which is why
 * it is the only acceptable third step.
 */
export function planMarginSource(i: MarginSourceInputs): MarginSource {
  if (i.neededUsdc <= 0n) return { kind: "none", reason: "nothing needed" };

  if (i.spendableIdleUsdc >= i.neededUsdc) {
    return { kind: "idle", usdcAmount: i.neededUsdc };
  }
  const shortfall = i.neededUsdc - i.spendableIdleUsdc;
  if (i.lentUsdc >= shortfall) {
    // Recall the shortfall only; the idle slice is spent directly afterwards.
    return { kind: "unlend", usdcAmount: shortfall };
  }
  if (i.currentBaseLots >= 0n) {
    return { kind: "none", reason: "no position to de-lever and no liquid USDC left" };
  }

  // Still short after draining both liquid sources. Size the de-lever by the
  // fraction of the position whose freed margin covers what is left.
  const currentLots = -i.currentBaseLots;
  const remaining = shortfall - i.lentUsdc;
  const fractionBps = (remaining * BPS) / (i.neededUsdc > 0n ? i.neededUsdc : 1n);
  const lots = (currentLots * fractionBps + BPS - 1n) / BPS; // round up
  if (lots === 0n) return { kind: "none", reason: "de-lever rounds to zero lots" };
  return { kind: "delever", lots: lots > currentLots ? currentLots : lots, fractionBps };
}

// ── Rebalance clip sizing ────────────────────────────────────────────────────

export interface ClipInputs {
  /** Typical day's traded volume, USD. Use the MEDIAN — see `capacity()`. */
  dailyVolumeUsd: number;
  /** Venue mark, USD per SOL. */
  markPrice: number;
  /** `vault.perp_base_lot_lamports` — lamports of SOL per base lot. */
  baseLotLamports: bigint;
  /**
   * Share of a day's volume one rebalance order may take. Default 1%.
   *
   * Much tighter than the 25% the position cap allows, and deliberately so:
   * that limb governs a full unwind, which is a planned exit the vault can
   * spread out. A rebalance is a single market order landing now, and it is
   * paid for in slippage rather than in time.
   */
  orderFraction?: number;
}

/**
 * Recommended `max_rebalance_clip_lots`, from measured book depth.
 *
 * The keeper cannot set this — `update_params` is admin-gated — so this exists
 * to be read by an operator and by the keeper's own warning, not to be applied
 * automatically.
 */
export function recommendedClipLots(i: ClipInputs): bigint {
  if (i.markPrice <= 0 || i.baseLotLamports <= 0n || i.dailyVolumeUsd <= 0) return 0n;
  const orderUsd = i.dailyVolumeUsd * (i.orderFraction ?? 0.01);
  const lotUsd = (Number(i.baseLotLamports) / 1e9) * i.markPrice;
  if (lotUsd <= 0) return 0n;
  return BigInt(Math.max(1, Math.floor(orderUsd / lotUsd)));
}

// ── Guards ───────────────────────────────────────────────────────────────────

/**
 * Which safety guards are switched on for a deployed vault.
 *
 * Several of them use 0 to mean "off", and `initialize` leaves them there, because
 * the right value has to be measured. Read back, a 0 does not say whether anyone
 * chose it, so this does.
 *
 * `min_margin_bps` matters most: at 0, `open_position` checks no leverage and
 * `rebalance_hedge` can grow a short its collateral cannot carry.
 */
export interface SafetyBoundsState {
  /** vault.admin — cold. */
  admin: string;
  /** vault.authorized_keeper — hot, lives in the keeper's environment. */
  authorizedKeeper: string;
  minMarginBps: number;
  hardMarginFloorBps: number;
  deltaBandBps: number;
  perpBaseLotLamports: bigint;
  maxRebalanceClipLots: bigint;
  maxPositionBaseLots: bigint;
  mintWindowSeconds: number;
  mintLimitPerWindowUsdc: bigint;
  depositCapUsdc: bigint;
}

export interface SafetyFinding {
  level: "fail" | "warn" | "pass";
  guard: string;
  detail: string;
}

export function auditSafetyBounds(s: SafetyBoundsState): SafetyFinding[] {
  const out: SafetyFinding[] = [];

  // The keeper key lives in the keeper's environment and the admin key is meant to
  // stay offline. If they are the same key, whoever reaches the keeper's host can
  // rewrite parameters, repoint the oracles or wind the vault down.
  out.push(
    s.admin === s.authorizedKeeper
      ? {
          level: "fail",
          guard: "key separation",
          detail:
            "authorized_keeper IS the admin. The keeper key lives hot in the " +
            "keeper's environment, so this hands vault admin to anything that " +
            "reaches that container. Point authorized_keeper at another key with update_params",
        }
      : { level: "pass", guard: "key separation", detail: "admin and keeper are different keys" },
  );

  // Rebalancing needs BOTH a band and a lot size; the program requires both to
  // be non-zero and otherwise reverts `RebalanceDisabled`. So a live band with
  // no lot size is not "rebalancing with a gap", it is rebalancing off.
  const rebalancingArmed = s.deltaBandBps > 0 && s.perpBaseLotLamports > 0n;

  if (s.minMarginBps === 0) {
    out.push({
      level: "fail",
      guard: "leverage floor",
      detail:
        "min_margin_bps = 0 disables BOTH halves of the leverage defence: open_position " +
        "skips its margin-ratio check, and the collateral clamp on rebalance_hedge returns " +
        "unbounded, so the vault can grow a short its own margin cannot carry",
    });
  } else {
    const maxLev = (10_000 - s.minMarginBps) / s.minMarginBps;
    out.push({
      level: "pass",
      guard: "leverage floor",
      detail: `min_margin_bps ${s.minMarginBps} — caps effective leverage at ${maxLev.toFixed(1)}x, and bounds the rebalance clamp`,
    });
  }

  if (rebalancingArmed && (s.maxRebalanceClipLots === 0n || s.maxPositionBaseLots === 0n)) {
    const unset = [
      s.maxRebalanceClipLots === 0n ? "max_rebalance_clip_lots" : null,
      s.maxPositionBaseLots === 0n ? "max_position_base_lots" : null,
    ].filter(Boolean).join(" and ");
    out.push({
      level: "fail",
      guard: "rebalance bounds",
      detail:
        `band ${s.deltaBandBps}bp is LIVE but ${unset} still 0 (= unbounded). ` +
        "the program bounds the price of a fill, but only the clip bounds how much one order may take",
    });
  } else if (!rebalancingArmed) {
    const why = s.deltaBandBps === 0 ? "delta_band_bps = 0" : "perp_base_lot_lamports = 0";
    out.push({
      level: "warn",
      guard: "rebalance bounds",
      detail:
        `rebalancing is OFF (${why}), so the hedge never resizes. jitoSOL gains on SOL at ` +
        "the staking rate, so delta drifts ~1.35bp/day unbounded. Correct only for a parked-only vault",
    });
  } else {
    out.push({
      level: "pass",
      guard: "rebalance bounds",
      detail: `band ${s.deltaBandBps}bp · clip ${s.maxRebalanceClipLots} lots · position cap ${s.maxPositionBaseLots} lots`,
    });
  }

  out.push(
    s.hardMarginFloorBps === 0
      ? {
          level: "warn",
          guard: "margin backstop",
          detail:
            "hard_margin_floor_bps = 0 — the permissionless de-lever never arms, so margin " +
            "defence depends entirely on the keeper being alive. Below the floor anyone could " +
            "otherwise shrink the position (to Margin only) without waiting for us",
        }
      : {
          level: "pass",
          guard: "margin backstop",
          detail: `hard_margin_floor_bps ${s.hardMarginFloorBps} — anyone may de-lever below this`,
        },
  );

  const mintLimited = s.mintWindowSeconds > 0 && s.mintLimitPerWindowUsdc > 0n;
  out.push(
    mintLimited
      ? {
          level: "pass",
          guard: "mint rate limit",
          detail: `${s.mintLimitPerWindowUsdc / 1_000_000n} USDC per ${s.mintWindowSeconds}s`,
        }
      : {
          level: s.depositCapUsdc > 0n ? "warn" : "fail",
          guard: "mint rate limit",
          detail:
            "no per-window mint limit" +
            (s.depositCapUsdc > 0n
              ? ` — deposit_cap_usdc (${s.depositCapUsdc / 1_000_000n} USDC) still bounds total size, but nothing bounds the RATE`
              : ", and deposit_cap_usdc is 0 too — nothing bounds deposits at all"),
        },
  );
  return out;
}
