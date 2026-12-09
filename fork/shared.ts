/** Names the fork and its tests agree on. Every key here is local and worthless. */

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";

/** Where `start.ts` writes the edited accounts and the ledger. */
export const STATE = fileURLToPath(new URL("./state", import.meta.url));

/** The same key on every run, so test files in separate processes can share one vault. */
export const localKey = (name: string): Keypair =>
  Keypair.fromSeed(createHash("sha256").update(`keystone-fork:${name}`).digest());

export const ADMIN = localKey("admin");
export const KEEPER = localKey("keeper");
export const PHOENIX_AUTHORITY = localKey("phoenix-authority");

/** jitoSOL price accounts that the vault's reader must reject or only partly trust. */
export type OracleVariant = "stale" | "ancient" | "skewed" | "wrong-feed" | "wide-conf" | "bad-owner" | "bad-type";
export const oracleVariant = (name: OracleVariant): PublicKey => localKey(`oracle-${name}`).publicKey;

/**
 * Venues the fork routes swaps through. Market makers that reprice every few
 * seconds go stale once cloned, while the quote stays live; Whirlpool does not.
 */
export const FORK_DEXES = "Whirlpool";
