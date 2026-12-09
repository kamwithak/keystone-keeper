/**
 * Jupiter routes for the vault's spot leg.
 *
 * `open_position` buys jitoSOL and `close_position` sells it, both by calling
 * Jupiter with a route the keeper hands them.
 *
 * A route is a transaction composed by a remote server that the vault will sign
 * for, so it is checked before it is used: the right program, and the vault as the
 * only signer.
 */

import {
  type AccountMeta,
  type AddressLookupTableAccount,
  Connection,
  PublicKey,
} from "@solana/web3.js";
import { log } from "./obs.js";

export const JUPITER_API = process.env.JUPITER_API ?? "https://lite-api.jup.ag/swap/v1";
export const JUPITER_V6 = new PublicKey("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const JITOSOL_MINT = "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn";

export interface VaultSwapRoute {
  /** Raw instruction data — passed to the program as `jupiter_swap_data`. */
  data: Buffer;
  /** Account metas, with `isSigner` cleared. See `assembleVaultSwap`. */
  metas: AccountMeta[];
  /** Quoted output in the destination mint's base units. */
  quotedOut: bigint;
  /** Jupiter's own slippage floor for this quote (`otherAmountThreshold`). */
  minOut: bigint;
  /** Resolved lookup tables — the transaction will not fit without them. */
  lookupTables: AddressLookupTableAccount[];
  /** Human-readable venue list, for the action label. */
  labels: string[];
}

interface JupQuote {
  inAmount?: string;
  outAmount?: string;
  otherAmountThreshold?: string;
  routePlan?: Array<{ swapInfo?: { label?: string } }>;
  error?: string;
}

interface JupSwapIx {
  programId?: string;
  accounts?: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
  data?: string;
}

async function jup<T>(path: string, init?: RequestInit, timeoutMs = 20_000): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`${JUPITER_API}${path}`, { ...init, signal: ctl.signal });
    if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export interface VaultSwapArgs {
  conn: Connection;
  /** The vault PDA — the swap's user authority, signed for via `invoke_signed`. */
  vault: PublicKey;
  inputMint: string;
  outputMint: string;
  /** Input amount in the source mint's base units. */
  amount: bigint;
  slippageBps: number;
  /**
   * Restrict to single-hop routes. Keeps the account list short, which matters
   * because the arena accounts are appended after the route and the whole thing
   * still has to fit one transaction.
   */
  onlyDirectRoutes?: boolean;
}

/**
 * Fetch a route and prepare it for the program's CPI.
 *
 * Throws rather than returning a partial route: a swap we cannot fully validate
 * is one we should not be signing for.
 */
export async function assembleVaultSwap(args: VaultSwapArgs): Promise<VaultSwapRoute> {
  if (args.amount <= 0n) throw new Error("assembleVaultSwap: amount must be positive");

  const q = new URLSearchParams({
    inputMint: args.inputMint,
    outputMint: args.outputMint,
    amount: args.amount.toString(),
    slippageBps: String(args.slippageBps),
    onlyDirectRoutes: String(args.onlyDirectRoutes ?? true),
  });
  // Restricts routing to named venues. Unset on mainnet. The fork sets it,
  // because proprietary market makers (Kipseli, Manifest, TesseraV…) post
  // prices their operators refresh every few seconds: cloned at boot they go
  // stale, while the quote is live, so every swap misses its own minimum.
  if (process.env.JUPITER_DEXES) q.set("dexes", process.env.JUPITER_DEXES);
  const quote = await jup<JupQuote>(`/quote?${q}`);
  if (quote.error) throw new Error(`jupiter quote: ${quote.error}`);
  if (!quote.outAmount) throw new Error("jupiter quote returned no outAmount");

  const built = await jup<{ swapInstruction?: JupSwapIx; addressLookupTableAddresses?: string[]; error?: string }>(
    "/swap-instructions",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        quoteResponse: quote,
        userPublicKey: args.vault.toBase58(),
        // The vault holds no SOL and wraps nothing.
        wrapAndUnwrapSol: false,
        // Shared accounts introduce a Jupiter-owned intermediate token account
        // that has to be created by setup instructions we never run — the CPI
        // then fails on a missing account.
        useSharedAccounts: false,
        // The vault's ATAs are created at bootstrap; don't make Jupiter probe.
        skipUserAccountsRpcCalls: true,
      }),
    },
  );
  if (built.error) throw new Error(`jupiter swap-instructions: ${built.error}`);

  const ix = built.swapInstruction;
  if (!ix?.data || !ix.accounts) throw new Error("jupiter returned no swapInstruction");
  if (ix.programId !== JUPITER_V6.toBase58()) {
    throw new Error(`route targets ${ix.programId}, not Jupiter V6 — refusing to CPI into it`);
  }

  // The program signs for the vault PDA and for nothing else. If the route
  // wants any other signer the CPI cannot satisfy it, and we would find out as
  // an opaque failure deep inside Jupiter.
  const signers = ix.accounts.filter((a) => a.isSigner).map((a) => a.pubkey);
  if (signers.length !== 1 || signers[0] !== args.vault.toBase58()) {
    throw new Error(
      `route expects signers [${signers.join(", ")}]; the program can only sign for the vault ` +
        `${args.vault.toBase58()}`,
    );
  }

  // isSigner is cleared for the OUTER transaction: the keeper cannot sign for a
  // PDA. The program re-marks the vault's meta as a signer inside
  // `jupiter_swap::route_swap` before `invoke_signed`.
  const metas: AccountMeta[] = ix.accounts.map((a) => ({
    pubkey: new PublicKey(a.pubkey),
    isSigner: false,
    isWritable: a.isWritable,
  }));

  const lookupTables: AddressLookupTableAccount[] = [];
  for (const addr of built.addressLookupTableAddresses ?? []) {
    const res = await args.conn.getAddressLookupTable(new PublicKey(addr));
    if (res.value) lookupTables.push(res.value);
    else log.warn("jupiter lookup table missing on this cluster", { table: addr });
  }

  const labels = (quote.routePlan ?? []).map((h) => h.swapInfo?.label ?? "?");
  return {
    data: Buffer.from(ix.data, "base64"),
    metas,
    quotedOut: BigInt(quote.outAmount),
    minOut: BigInt(quote.otherAmountThreshold ?? quote.outAmount),
    lookupTables,
    labels,
  };
}
