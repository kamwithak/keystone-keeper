/** What every entry point shares: the cluster it talks to and the vault program. */

import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { readFileSync } from "node:fs";

import { loadEnv, resolveConnection, type KeeperEnv } from "./env.js";

/** A copy of `idl/keystone_finance.json` in keystone-vault. */
export const IDL = JSON.parse(
  readFileSync(new URL("../../idl/keystone_finance.json", import.meta.url), "utf8"),
) as anchor.Idl;

export const PROGRAM_ID = new PublicKey(IDL.address);

export interface Cluster {
  network: "mainnet" | "devnet";
  conn: Connection;
}

/** Resolve the network and RPC from the environment, or throw rather than guess. */
export function connect(env: KeeperEnv = loadEnv()): Cluster {
  const { network, rpcUrl } = resolveConnection(env);
  return {
    network,
    conn: new Connection(rpcUrl, {
      commitment: "confirmed",
      confirmTransactionInitialTimeout: 60_000,
    }),
  };
}

/** The vault program. Reads need no key, so the signer defaults to a throwaway. */
export function vaultProgram(conn: Connection, signer: Keypair = Keypair.generate()): Program {
  const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(signer), {
    commitment: "confirmed",
  });
  return new Program(IDL, provider);
}
