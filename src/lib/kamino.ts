/**
 * Kamino KLend accounts, instruction builders, and layout-free valuation.
 *
 * The vault's cToken account comes from vault state, not re-derivation:
 * `lend_idle_usdc.rs` pins `vault.vault_lend_collateral_ata` by address.
 */

import {
  Connection,
  Keypair,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  TransactionInstruction,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAccount } from "@solana/spl-token";
import type { Program } from "@coral-xyz/anchor";
import BN from "bn.js";
import { simulate } from "./tx.js";
import { log } from "./obs.js";
import type { VaultView } from "./vault.js";

/** `refresh_reserve` — Anchor discriminator (Kamino KLend). */
const REFRESH_RESERVE_DISC = Buffer.from([2, 218, 138, 235, 79, 201, 25, 102]);

export interface KaminoConfig {
  program: PublicKey;
  reserve: PublicKey;
  market: PublicKey;
  marketAuthority: PublicKey;
  liquiditySupply: PublicKey;
  collateralMint: PublicKey;
  scopePrices: PublicKey;
}

/** Kamino main market, USDC reserve. The vault pins the reserve; KLend checks the rest. */
export const KAMINO_USDC: KaminoConfig = {
  program: new PublicKey("KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD"),
  reserve: new PublicKey("D6q6wuQSrifJKZYpR1M8R4YawnLDtDsMmWM1NbBmgJ59"),
  market: new PublicKey("7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF"),
  marketAuthority: new PublicKey("9DrvZvyWh1HuAoZxvYWMvkf2XCzryCpGgHqrMjyDWpmo"),
  liquiditySupply: new PublicKey("Bgq7trRgVMeq33yt235zM2onQ4bRDBsY5EWiTetF4qw6"),
  collateralMint: new PublicKey("B8V6WVjPxW1UGwVDfxH2d2r8SyT4cqn7dQRK6XneVa7D"),
  scopePrices: new PublicKey("3t4JZcueEzTbVP6kLxXrL3VpWx45jDer4eqysweBchNH"),
};

/**
 * Kamino rejects a stale reserve, so every lend/unlend needs this first.
 * The three "none" oracle slots are filled with the program id as a
 * placeholder — this reserve is Scope-priced and Kamino skips them.
 */
export function refreshReserveIx(k: KaminoConfig): TransactionInstruction {
  return new TransactionInstruction({
    programId: k.program,
    keys: [
      { pubkey: k.reserve, isSigner: false, isWritable: true },
      { pubkey: k.market, isSigner: false, isWritable: false },
      { pubkey: k.program, isSigner: false, isWritable: false }, // pyth (none)
      { pubkey: k.program, isSigner: false, isWritable: false }, // switchboard price (none)
      { pubkey: k.program, isSigner: false, isWritable: false }, // switchboard twap (none)
      { pubkey: k.scopePrices, isSigner: false, isWritable: false },
    ],
    data: REFRESH_RESERVE_DISC,
  });
}

export interface KaminoCtx {
  program: Program;
  vault: VaultView;
  vaultUsdcAta: PublicKey;
  keeper: PublicKey;
  kamino: KaminoConfig;
}

/** `lend_idle_usdc`, with the mandatory reserve refresh. */
export async function lendIxs(ctx: KaminoCtx, usdcAmount: bigint): Promise<TransactionInstruction[]> {
  const k = ctx.kamino;
  const common = {
    vault: ctx.vault.address,
    kaminoReserve: k.reserve,
    kaminoReserveLiquidityMint: ctx.vault.usdcMint,
    kaminoLendingMarket: k.market,
    kaminoLendingMarketAuthority: k.marketAuthority,
    kaminoReserveLiquiditySupply: k.liquiditySupply,
    kaminoReserveCollateralMint: k.collateralMint,
    kaminoProgram: k.program,
    keeper: ctx.keeper,
    tokenProgram: TOKEN_PROGRAM_ID,
    instructionSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
  };
  const amount = new BN(usdcAmount.toString());

  const ix = await (ctx.program.methods as any)
    .lendIdleUsdc(amount)
    .accounts({
      ...common,
      vaultUsdcAccount: ctx.vaultUsdcAta,
      vaultCollateralAccount: ctx.vault.vaultLendCollateralAta,
    })
    .instruction();

  return [refreshReserveIx(k), ix];
}

/** `unlend_usdc`. Amount is in cTOKENS, not USDC. */
export async function unlendIxs(ctx: KaminoCtx, collateralAmount: bigint): Promise<TransactionInstruction[]> {
  const k = ctx.kamino;
  const common = {
    vault: ctx.vault.address,
    kaminoReserve: k.reserve,
    kaminoReserveLiquidityMint: ctx.vault.usdcMint,
    kaminoLendingMarket: k.market,
    kaminoLendingMarketAuthority: k.marketAuthority,
    kaminoReserveCollateralMint: k.collateralMint,
    kaminoReserveLiquiditySupply: k.liquiditySupply,
    kaminoProgram: k.program,
    keeper: ctx.keeper,
    tokenProgram: TOKEN_PROGRAM_ID,
    instructionSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
  };
  const amount = new BN(collateralAmount.toString());

  const ix = await (ctx.program.methods as any)
    .unlendUsdc(amount)
    .accounts({
      ...common,
      vaultUsdcAccount: ctx.vaultUsdcAta,
      vaultCollateralAccount: ctx.vault.vaultLendCollateralAta,
    })
    .instruction();

  return [refreshReserveIx(k), ix];
}

/** The vault's cToken balance. Returns 0n when the account doesn't exist yet. */
export async function collateralBalance(
  conn: Connection,
  ctx: KaminoCtx,
): Promise<bigint> {
  try {
    return (await getAccount(conn, ctx.vault.vaultLendCollateralAta)).amount;
  } catch (e: any) {
    // "Not created yet" is zero; an RPC failure is not, or lending would silently
    // switch off.
    if (String(e?.name ?? "").includes("TokenAccountNotFound")) return 0n;
    throw e;
  }
}

export interface LentValue {
  /** cTokens held. */
  collateral: bigint;
  /** USDC a full redemption would return right now. */
  valueUsdc: bigint;
  /** Cost basis tracked on-chain (`usdc_lent_kamino`). */
  basisUsdc: bigint;
  /** valueUsdc − basisUsdc: interest earned but invisible to NAV until harvest. */
  unrecognizedUsdc: bigint;
}

/**
 * Live redemption value of the vault's cTokens — WITHOUT decoding Kamino's
 * `Reserve` struct or pulling in klend-sdk.
 *
 * We simulate the full unlend and read the amount out of the program's own log
 * line. That is exactly what the real transaction would do (same refresh, same
 * exchange rate, same rounding), and it doubles as a preflight check that the
 * whole unlend account set is valid.
 *
 * `require_keeper` passes under simulation because the keeper is the message
 * signer; `sigVerify: false` means no real signature is needed.
 */
export async function valueLent(
  conn: Connection,
  ctx: KaminoCtx,
  payer: Keypair,
): Promise<LentValue> {
  const basisUsdc = ctx.vault.usdcLentKamino;
  const collateral = await collateralBalance(conn, ctx);
  if (collateral === 0n) {
    return { collateral: 0n, valueUsdc: 0n, basisUsdc, unrecognizedUsdc: 0n };
  }

  const ixs = await unlendIxs(ctx, collateral);
  const sim = await simulate(conn, payer, ixs); // throws TerminalTxError if the set is wrong
  const valueUsdc = parseUnlendReceived(sim.logs);

  if (valueUsdc === undefined) {
    log.warn("could not parse redemption value from simulation logs");
    return { collateral, valueUsdc: basisUsdc, basisUsdc, unrecognizedUsdc: 0n };
  }

  const unrecognized = valueUsdc > basisUsdc ? valueUsdc - basisUsdc : 0n;
  return { collateral, valueUsdc, basisUsdc, unrecognizedUsdc: unrecognized };
}

/**
 * Pull `received` out of the program log emitted by unlend_usdc.rs:
 *   "unlend_usdc: burned N cTokens, received M USDC, new_cost_basis=B"
 */
export function parseUnlendReceived(logs: string[]): bigint | undefined {
  for (const line of logs) {
    const m = line.match(/received (\d+) USDC/);
    if (m) return BigInt(m[1]);
  }
  return undefined;
}

/**
 * cTokens needed to redeem at least `wantUsdc`, plus an overshoot margin.
 * Kamino rounds down on redemption, so asking for exactly the shortfall can
 * come up a base unit short and leave the queue unfunded.
 */
export function collateralForUsdc(
  wantUsdc: bigint,
  value: LentValue,
  overshootBps: number,
): bigint {
  if (value.collateral === 0n || value.valueUsdc === 0n) return 0n;
  const padded = (wantUsdc * BigInt(10_000 + overshootBps)) / 10_000n;
  // ceil(padded × collateral / valueUsdc)
  const needed = (padded * value.collateral + value.valueUsdc - 1n) / value.valueUsdc;
  return needed > value.collateral ? value.collateral : needed;
}
