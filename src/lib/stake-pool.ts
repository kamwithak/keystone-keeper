/** The jitoSOL/SOL redemption rate, read from Jito's stake pool. */

import { Connection, PublicKey } from "@solana/web3.js";
import { getStakePoolAccount } from "@solana/spl-stake-pool";
import BN from "bn.js";
import { log } from "./obs.js";

/** Mainnet only. */
export const JITO_STAKE_POOL = new PublicKey("Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb");

const PRECISION = 1_000_000_000;

/**
 * SOL per jitoSOL: the pool's `total_lamports / pool_token_supply`.
 *
 * A failed read is NaN, not a stand-in. A 1:1 fallback would understate jitoSOL
 * by the pool's whole accrued yield, and as the first sample after a restart it
 * would become a staking-drift baseline no real reading could replace. Every
 * caller skips the tick on a non-finite ratio.
 *
 * Devnet has no pool, so there it is the constant 1.0.
 */
export async function getJitosolSolRatio(connection: Connection): Promise<number> {
  if (connection.rpcEndpoint.includes("devnet")) return 1.0;

  try {
    const pool = (await getStakePoolAccount(connection, JITO_STAKE_POOL)).account.data;
    if (!pool.poolTokenSupply || pool.poolTokenSupply.isZero()) throw new Error("zero token supply");

    const ratio = pool.totalLamports.mul(new BN(PRECISION)).div(pool.poolTokenSupply).toNumber() / PRECISION;
    if (ratio < 1.0 || ratio > 2.0) throw new Error(`implausible ratio ${ratio}`);
    return ratio;
  } catch (error: any) {
    log.warn("jito stake pool read failed — no jitoSOL:SOL ratio this tick", { error: error.message });
    return NaN;
  }
}
