/**
 * The vault account, decoded, with the figures the program derives from it.
 *
 * Each derived figure has a counterpart in the program's `state/vault.rs` and must
 * match it exactly; `test/unit/vault-math.test.ts` checks that over 20,000 random
 * states. Arithmetic is bigint, and `sat()` is Rust's `saturating_sub`.
 */

import { PublicKey } from "@solana/web3.js";
import type { Program } from "@coral-xyz/anchor";
import { BPS, PRICE_SCALE } from "./policy.js";

/** deposit.rs / request_withdrawal.rs / withdraw_instant.rs: MAX_NAV_STALENESS_SECONDS. */
export const MAX_NAV_STALENESS_SECONDS = 30 * 60;
/** withdraw_instant.rs: the tighter bound applied while paused. */
export const MAX_NAV_STALENESS_SECONDS_PAUSED = 5 * 60;

export type PositionMode = "Idle" | "Normal" | "WindDown" | "Unknown";

/** Saturating subtract — Rust `u64::saturating_sub`. */
function sat(a: bigint, b: bigint): bigint {
  const d = a - b;
  return d < 0n ? 0n : d;
}

function bi(x: any): bigint {
  if (x === undefined || x === null) return 0n;
  if (typeof x === "bigint") return x;
  return BigInt(x.toString());
}

export function modeName(m: any): PositionMode {
  if (m?.idle !== undefined) return "Idle";
  if (m?.normal !== undefined) return "Normal";
  if (m?.windDown !== undefined || m?.wind_down !== undefined) return "WindDown";
  return "Unknown";
}

/** Raw + derived vault state. Field names mirror the Rust, camelCased. */
export interface VaultView {
  address: PublicKey;
  raw: any;

  // identity / pinned accounts (always read from state, never re-derived)
  admin: PublicKey;
  authorizedKeeper: PublicKey;
  usdcMint: PublicKey;
  jitosolMint: PublicKey;
  ksusdMint: PublicKey;
  vaultLendCollateralAta: PublicKey;
  kaminoLendReserve: PublicKey;
  solOracle: PublicKey;
  jitosolOracle: PublicKey;
  jitoStakePool: PublicKey;

  // flags
  paused: boolean;
  mode: PositionMode;
  kaminoLendingInitialized: boolean;
  phoenixInitialized: boolean;
  oraclesInitialized: boolean;

  // balances / accounting
  totalShares: bigint;
  cachedNavUsdc: bigint;
  queuePendingUsdc: bigint;
  pendingPerfFeesUsdc: bigint;
  usdcLentKamino: bigint;
  usdcMarginPosted: bigint;
  /** Signed Phoenix base-lot position. Negative is short. */
  positionBaseAmount: bigint;
  depositCapUsdc: bigint;

  // queue
  queueNextId: bigint;
  queueProcessedThrough: bigint;

  // params
  liquidityBufferBps: bigint;
  instantBufferBps: bigint;
  perfFeeBps: bigint;
  minDwellSeconds: number;
  fundingThresholdNormalBps: number;
  fundingMaxStalenessSeconds: number;
  maxNavChangeBpsPerHour: number;
  consecutiveDdSettlesRequired: number;
  consecutiveDdSettlesObserved: number;
  lstDepegBps: number;
  emergencyCloseDdBps: number;
  maxPositionBaseLots: bigint;
  /** Size of one Phoenix base lot, in lamports. SOL-PERP = 10_000_000. */
  perpBaseLotLamports: bigint;
  /** Rebalance trigger, bps of effective NAV. 0 disables. */
  deltaBandBps: number;
  /** Per-call rebalance order ceiling, base lots. 0 = unclipped. */
  maxRebalanceClipLots: bigint;
  /** Collateral/notional floor below which `reduce_position` is permissionless. */
  hardMarginFloorBps: number;
  lastRebalanceTs: number;
  /** Leverage floor: margin >= usdc_amount * bps / 1e4 in open_position. 0 = off. */
  minMarginBps: number;
  /** `max_swap_slippage_bps` — the swap floor, fill-price bound and hedge-size band. */
  maxSwapSlippageBps: number;
  hurdleAprBps: number;
  /** The Phoenix trader's authority — the vault PDA itself. */
  phoenixTraderAuthority: PublicKey;

  // timestamps / signal
  lastSettleTs: number;
  lastNavAttestTs: number;
  lastModeChangeTs: number;
  fundingSmoothLastTs: number;
  fundingAprSmoothedBps: number;
  hwmSharePrice1e9: bigint;
  peakSharePrice1e9: bigint;

  // ── derived (mirrors of vault.rs) ──
  grossEffectiveNavUsdc: bigint;
  effectiveNavUsdc: bigint;
  sharePrice1e9: bigint;
  grossSharePrice1e9: bigint;
  liquidityBufferTarget: bigint;
  /** Raw-USDC floor. Lending may draw idle to here, not to the full buffer. */
  instantBufferTarget: bigint;
  pendingQueueCount: bigint;
  navAgeSeconds: number;
  navStale: boolean;
}

/** Rust: `Vault::gross_effective_nav_usdc`. */
export function grossEffectiveNav(cachedNav: bigint, queuePending: bigint): bigint {
  return sat(cachedNav, queuePending);
}

/** Rust: `Vault::effective_nav_usdc`. */
export function effectiveNav(
  cachedNav: bigint,
  queuePending: bigint,
  pendingPerfFees: bigint,
): bigint {
  return sat(grossEffectiveNav(cachedNav, queuePending), pendingPerfFees);
}

/** Rust: `Vault::share_price_1e9` / `gross_share_price_1e9` (same shape). */
export function sharePrice1e9(nav: bigint, totalShares: bigint): bigint {
  if (totalShares === 0n) return PRICE_SCALE;
  const scaled = nav * PRICE_SCALE;
  const perShare = scaled / (totalShares > 1n ? totalShares : 1n);
  const MAX_U64 = (1n << 64n) - 1n;
  return perShare > MAX_U64 ? MAX_U64 : perShare;
}

/** Rust: `Vault::liquidity_buffer_target`. */
export function liquidityBufferTarget(effNav: bigint, bufferBps: bigint): bigint {
  const MAX_U64 = (1n << 64n) - 1n;
  const t = (effNav * bufferBps) / BPS;
  return t > MAX_U64 ? MAX_U64 : t;
}

/**
 * Rust: `Vault::instant_buffer_target`.
 *
 * A setting of 0 means there is no separate instant tranche, and the program then
 * reads it as the whole liquidity buffer, not as zero.
 */
export function instantBufferTarget(
  effNav: bigint,
  instantBps: bigint,
  liquidityBps: bigint,
): bigint {
  return liquidityBufferTarget(effNav, instantBps === 0n ? liquidityBps : instantBps);
}

/**
 * Rust: `Vault::spendable_idle_usdc`. How much idle USDC may leave the vault.
 *
 * Two limbs, and the second is the subtle one. `by_instant` is the raw-USDC
 * floor that funds instant withdrawals. `by_total` counts LENT USDC toward the
 * wider liquidity buffer, so parking the non-instant tranche in Kamino does not
 * starve deployment — without it, lending and deploying would fight each other
 * for the same dollars. The binding constraint is whichever is tighter.
 *
 * `open_position` enforces exactly this (`open_position.rs:190`), so a keeper
 * that uses the simpler `idle - liquidity_buffer_target` under-deploys, and one
 * that uses `idle - instant_buffer_target` alone gets `LendingBreachesBuffer`.
 */
export function spendableIdleUsdc(args: {
  idleUsdc: bigint;
  instantBufferTarget: bigint;
  liquidityBufferTarget: bigint;
  usdcLentKamino: bigint;
}): bigint {
  const byInstant = sat(args.idleUsdc, args.instantBufferTarget);
  const totalBuffer = args.idleUsdc + args.usdcLentKamino;
  const byTotalRaw = sat(totalBuffer, args.liquidityBufferTarget);
  const byTotal = byTotalRaw < args.idleUsdc ? byTotalRaw : args.idleUsdc;
  return byInstant < byTotal ? byInstant : byTotal;
}

/** `spendableIdleUsdc` bound to a vault view, given the live ATA balance. */
export function spendableIdleFor(v: VaultView, idleUsdc: bigint): bigint {
  return spendableIdleUsdc({
    idleUsdc,
    instantBufferTarget: v.instantBufferTarget,
    liquidityBufferTarget: v.liquidityBufferTarget,
    usdcLentKamino: v.usdcLentKamino,
  });
}

export function deriveVaultPda(programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0];
}

export function deriveWithdrawalRequestPda(
  programId: PublicKey,
  vault: PublicKey,
  requestId: bigint,
): PublicKey {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(requestId);
  return PublicKey.findProgramAddressSync(
    [Buffer.from("withdrawal_request"), vault.toBuffer(), buf],
    programId,
  )[0];
}

/** Build the derived view from a decoded vault account. */
export function toView(address: PublicKey, v: any, nowSec = Math.floor(Date.now() / 1000)): VaultView {
  const cachedNavUsdc = bi(v.cachedNavUsdc);
  const queuePendingUsdc = bi(v.queuePendingUsdc);
  const pendingPerfFeesUsdc = bi(v.pendingPerfFeesUsdc);
  const totalShares = bi(v.totalShares);
  const liquidityBufferBps = BigInt(v.liquidityBufferBps ?? 0);
  const instantBufferBps = BigInt(v.instantBufferBps ?? 0);

  const gross = grossEffectiveNav(cachedNavUsdc, queuePendingUsdc);
  const eff = effectiveNav(cachedNavUsdc, queuePendingUsdc, pendingPerfFeesUsdc);
  const lastNavAttestTs = Number(bi(v.lastNavAttestTs));
  const navAgeSeconds = nowSec - lastNavAttestTs;
  const paused = Boolean(v.paused);

  return {
    address,
    raw: v,

    admin: v.admin,
    authorizedKeeper: v.authorizedKeeper,
    usdcMint: v.usdcMint,
    jitosolMint: v.jitosolMint,
    ksusdMint: v.ksusdMint,
    vaultLendCollateralAta: v.vaultLendCollateralAta,
    kaminoLendReserve: v.kaminoLendReserve,
    solOracle: v.solOracle,
    jitosolOracle: v.jitosolOracle,
    jitoStakePool: v.jitoStakePool,

    paused,
    mode: modeName(v.positionMode),
    kaminoLendingInitialized: Boolean(v.kaminoLendingInitialized),
    phoenixInitialized: Boolean(v.phoenixInitialized),
    oraclesInitialized: Boolean(v.oraclesInitialized),

    totalShares,
    cachedNavUsdc,
    queuePendingUsdc,
    pendingPerfFeesUsdc,
    usdcLentKamino: bi(v.usdcLentKamino),
    usdcMarginPosted: bi(v.usdcMarginPosted),
    positionBaseAmount: bi(v.positionBaseAmount),
    depositCapUsdc: bi(v.depositCapUsdc),

    queueNextId: bi(v.queueNextId),
    queueProcessedThrough: bi(v.queueProcessedThrough),

    liquidityBufferBps,
    instantBufferBps,
    perfFeeBps: BigInt(v.perfFeeBps ?? 0),
    minDwellSeconds: Number(v.minDwellSeconds ?? 0),
    fundingThresholdNormalBps: Number(v.fundingThresholdNormalBps ?? 0),
    fundingMaxStalenessSeconds: Number(v.fundingMaxStalenessSeconds ?? 0),
    maxNavChangeBpsPerHour: Number(v.maxNavChangeBpsPerHour ?? 0),
    consecutiveDdSettlesRequired: Number(v.consecutiveDdSettlesRequired ?? 0),
    consecutiveDdSettlesObserved: Number(v.consecutiveDdSettlesObserved ?? 0),
    lstDepegBps: Number(v.lstDepegBps ?? 0),
    emergencyCloseDdBps: Number(v.emergencyCloseDdBps ?? 0),
    maxPositionBaseLots: bi(v.maxPositionBaseLots),
    perpBaseLotLamports: bi(v.perpBaseLotLamports),
    deltaBandBps: Number(v.deltaBandBps ?? 0),
    maxRebalanceClipLots: bi(v.maxRebalanceClipLots),
    hardMarginFloorBps: Number(v.hardMarginFloorBps ?? 0),
    lastRebalanceTs: Number(bi(v.lastRebalanceTs)),
    minMarginBps: Number(v.minMarginBps ?? 0),
    maxSwapSlippageBps: Number(v.maxSwapSlippageBps ?? 0),
    hurdleAprBps: Number(v.hurdleAprBps ?? 0),
    phoenixTraderAuthority: address,

    lastSettleTs: Number(bi(v.lastSettleTs)),
    lastNavAttestTs,
    lastModeChangeTs: Number(bi(v.lastModeChangeTs)),
    fundingSmoothLastTs: Number(bi(v.fundingSmoothLastTs)),
    fundingAprSmoothedBps: Number(v.fundingAprSmoothedBps ?? 0),
    hwmSharePrice1e9: bi(v.hwmSharePrice1e9),
    peakSharePrice1e9: bi(v.peakSharePrice1e9),

    grossEffectiveNavUsdc: gross,
    effectiveNavUsdc: eff,
    sharePrice1e9: sharePrice1e9(eff, totalShares),
    grossSharePrice1e9: sharePrice1e9(gross, totalShares),
    liquidityBufferTarget: liquidityBufferTarget(eff, liquidityBufferBps),
    instantBufferTarget: instantBufferTarget(eff, instantBufferBps, liquidityBufferBps),
    pendingQueueCount: sat(bi(v.queueNextId), bi(v.queueProcessedThrough)),
    navAgeSeconds,
    navStale:
      navAgeSeconds > (paused ? MAX_NAV_STALENESS_SECONDS_PAUSED : MAX_NAV_STALENESS_SECONDS),
  };
}

export async function fetchVaultView(
  program: Program,
  programId: PublicKey,
  nowSec?: number,
): Promise<VaultView> {
  const pda = deriveVaultPda(programId);
  const v = await (program.account as any).vault.fetchNullable(pda);
  if (!v) {
    // The most likely first-run failure. Say which of the two it is rather
    // than surfacing a bare "account does not exist".
    const programAccount = await program.provider.connection.getAccountInfo(programId);
    throw new Error(
      programAccount
        ? `vault ${pda.toBase58()} is not initialized for program ${programId.toBase58()}`
        : `program ${programId.toBase58()} is not deployed on this cluster.\n` +
          "  Deploy it, or point SOLANA_RPC_URL / SOLANA_NETWORK at the cluster where it lives.",
    );
  }
  return toView(pda, v, nowSec);
}

export interface WithdrawalRequestView {
  requestId: bigint;
  address: PublicKey;
  user: PublicKey;
  /** Pinned by `process_withdrawal.rs` — must NOT be re-derived as an ATA. */
  userUsdcAccount: PublicKey;
  usdcOwed: bigint;
  sharesBurned: bigint;
  requestedTs: number;
}

/**
 * Read pending requests, oldest first. The next one to pay is
 * `queue_processed_through` itself.
 */
export async function fetchPendingRequests(
  program: Program,
  programId: PublicKey,
  v: VaultView,
  limit: number,
): Promise<WithdrawalRequestView[]> {
  const out: WithdrawalRequestView[] = [];
  for (let id = v.queueProcessedThrough; id < v.queueNextId && out.length < limit; id++) {
    const address = deriveWithdrawalRequestPda(programId, v.address, id);
    const req = await (program.account as any).withdrawalRequest.fetchNullable(address);
    if (!req) break; // a gap means the head is closed; stop rather than skip ahead
    out.push({
      requestId: id,
      address,
      user: req.user,
      userUsdcAccount: req.userUsdcAccount,
      usdcOwed: bi(req.usdcOwed),
      sharesBurned: bi(req.sharesBurned),
      requestedTs: Number(bi(req.requestedTs)),
    });
  }
  return out;
}
