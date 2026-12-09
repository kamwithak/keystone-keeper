/**
 * The vault's own address lookup table.
 *
 * `open_position` carries the Jupiter route, the margin deposit and the Phoenix
 * short in one transaction. Jupiter's tables compress the route, but the vault's
 * fixed accounts would go inline at 32 bytes each, about 25 of them, and on some
 * routes that is over the size limit. Holding them in a table removes the
 * dependence on which route Jupiter returns.
 *
 * The keeper loads it at startup from `VAULT_LOOKUP_TABLE`. `npm run
 * lookup-table` creates and extends it.
 */

import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  Connection,
  Keypair,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";

import { JUPITER_V6 } from "./jupiter.js";
import type { KaminoConfig } from "./kamino.js";
import type { PhoenixConfig } from "./phoenix.js";
import type { VaultView } from "./vault.js";

/**
 * Every account the vault's transactions use that does not change between
 * them. Signers are excluded — a signer can never be resolved through a table —
 * and so is the vault program itself, which is invoked at the top level and
 * must stay static.
 */
export function vaultStaticAccounts(a: {
  vault: VaultView;
  vaultUsdcAta: PublicKey;
  vaultJitosolAta: PublicKey;
  phoenix?: PhoenixConfig;
  kamino?: KaminoConfig;
}): PublicKey[] {
  const v = a.vault;
  const raw = v.raw as Record<string, unknown>;
  const keys: Array<PublicKey | string | undefined> = [
    v.address,
    a.vaultUsdcAta,
    a.vaultJitosolAta,
    v.usdcMint,
    v.jitosolMint,
    v.solOracle,
    v.jitosolOracle,
    v.jitoStakePool,
    raw.ksusdMint as PublicKey,
    raw.phoenixTrader as PublicKey,
    raw.phoenixMarket as PublicKey,
    raw.phoenixGlobalConfig as PublicKey,
    raw.phoenixCanonicalAta as PublicKey,
    raw.canonicalMint as PublicKey,
    raw.phoenixPerpAssetMap as PublicKey,
    raw.vaultLendCollateralAta as PublicKey,
    TOKEN_PROGRAM_ID,
    SystemProgram.programId,
    SYSVAR_INSTRUCTIONS_PUBKEY,
    JUPITER_V6,
  ];
  if (a.phoenix) {
    const p = a.phoenix;
    keys.push(
      p.program, p.emberProgram, p.logAuthority, p.globalConfig, p.canonicalMint,
      p.globalVault, p.perpAssetMap, p.withdrawQueue, p.emberState, p.emberVault,
      p.splineCollection, p.market, ...p.arenaAccounts,
    );
  }
  if (a.kamino) {
    const k = a.kamino;
    keys.push(k.program, k.reserve, k.market, k.marketAuthority, k.liquiditySupply, k.collateralMint, k.scopePrices);
  }

  // The default key marks an unset vault field (Phoenix or Kamino not yet
  // enabled); it is never a real account to look up.
  const seen = new Set<string>();
  const out: PublicKey[] = [];
  for (const k of keys) {
    if (!k) continue;
    const pk = typeof k === "string" ? new PublicKey(k) : k;
    const s = pk.toBase58();
    if (pk.equals(PublicKey.default) || seen.has(s)) continue;
    seen.add(s);
    out.push(pk);
  }
  return out;
}

/** Load the table, or explain why it cannot be used. */
export async function loadVaultLookupTable(
  conn: Connection,
  address: string,
): Promise<AddressLookupTableAccount> {
  const res = await conn.getAddressLookupTable(new PublicKey(address));
  if (!res.value) throw new Error(`VAULT_LOOKUP_TABLE ${address} does not exist on this cluster`);
  if (!res.value.isActive()) throw new Error(`VAULT_LOOKUP_TABLE ${address} is deactivated`);
  return res.value;
}

/** Fixed accounts the table does not hold — each one costs 32 bytes inline. */
export function missingFromTable(table: AddressLookupTableAccount, wanted: PublicKey[]): PublicKey[] {
  const have = new Set(table.state.addresses.map((a) => a.toBase58()));
  return wanted.filter((k) => !have.has(k.toBase58()));
}

/** Addresses per instruction; more would not fit in a transaction. */
const CHUNK = 20;

/** Add `missing` to the table at `existing`, or to a new one. Returns its address. */
export async function extendVaultLookupTable(
  conn: Connection,
  authority: Keypair,
  missing: PublicKey[],
  existing?: PublicKey,
): Promise<PublicKey> {
  const send = (ix: TransactionInstruction) =>
    sendAndConfirmTransaction(conn, new Transaction().add(ix), [authority], { commitment: "confirmed" });
  const signer = { authority: authority.publicKey, payer: authority.publicKey };

  let lookupTable = existing;
  if (!lookupTable) {
    const [ix, address] = AddressLookupTableProgram.createLookupTable({
      ...signer,
      recentSlot: await conn.getSlot("finalized"),
    });
    await send(ix);
    lookupTable = address;
  }
  for (let i = 0; i < missing.length; i += CHUNK) {
    await send(
      AddressLookupTableProgram.extendLookupTable({ ...signer, lookupTable, addresses: missing.slice(i, i + CHUNK) }),
    );
  }
  return lookupTable;
}
