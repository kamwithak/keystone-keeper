#!/usr/bin/env npx tsx
/**
 * Create, or top up, the vault's address lookup table. See `lib/lookup-table.ts`.
 *
 *   npm run lookup-table                              # create
 *   VAULT_LOOKUP_TABLE=<addr> npm run lookup-table    # add what it is missing
 *
 * Env:
 *   WALLET_PATH   payer and table authority: the admin key, never the keeper's
 *   DRY_RUN=1     list the accounts, send nothing
 *   CONFIRM=1     required on mainnet
 */

import { readFileSync } from "node:fs";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Keypair } from "@solana/web3.js";

import { PROGRAM_ID, connect, vaultProgram } from "./lib/config.js";
import { KAMINO_USDC } from "./lib/kamino.js";
import { extendVaultLookupTable, loadVaultLookupTable, missingFromTable, vaultStaticAccounts } from "./lib/lookup-table.js";
import { loadPhoenixConfig } from "./lib/phoenix.js";
import { fetchVaultView } from "./lib/vault.js";

async function main(): Promise<void> {
  const walletPath = process.env.WALLET_PATH;
  if (!walletPath) throw new Error("set WALLET_PATH to the admin keypair file");
  const authority = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(walletPath, "utf8"))));
  const { network, conn } = connect();

  const vault = await fetchVaultView(vaultProgram(conn), PROGRAM_ID);
  const wanted = vaultStaticAccounts({
    vault,
    vaultUsdcAta: getAssociatedTokenAddressSync(vault.usdcMint, vault.address, true),
    vaultJitosolAta: getAssociatedTokenAddressSync(vault.jitosolMint, vault.address, true),
    phoenix: await loadPhoenixConfig(),
    kamino: KAMINO_USDC,
  });

  const existing = process.env.VAULT_LOOKUP_TABLE;
  const table = existing ? await loadVaultLookupTable(conn, existing) : undefined;
  const missing = table ? missingFromTable(table, wanted) : wanted;
  console.log(`${table ? `table ${table.key.toBase58()} is missing` : "a new table will hold"} ${missing.length} accounts`);
  for (const key of missing) console.log(`  + ${key.toBase58()}`);

  if (missing.length === 0 || process.env.DRY_RUN === "1") return;
  if (network === "mainnet" && process.env.CONFIRM !== "1") {
    throw new Error("set CONFIRM=1 to write on mainnet, after reading the list above");
  }
  const address = await extendVaultLookupTable(conn, authority, missing, table?.key);
  console.log(`\nVAULT_LOOKUP_TABLE=${address.toBase58()}`);
}

main().catch((e) => {
  console.error(e?.message ?? e);
  process.exit(1);
});
