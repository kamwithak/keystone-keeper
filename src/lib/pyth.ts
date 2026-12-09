/**
 * Reading the two Pyth price accounts, and refreshing them.
 *
 * Anyone may refresh a Pyth account with `update_price_feed`, which writes it in
 * place, so the addresses the vault has pinned never change. `oracle-refresh`
 * explains why the keeper has to.
 */

import { Connection, Keypair, PublicKey } from "@solana/web3.js";

/** Mirrors `programs/keystone-finance/src/utils/oracle.rs`. Keep in lockstep. */
export const MAX_ORACLE_AGE_VALUATION = 3600;
export const MAX_ORACLE_AGE_DEPEG = 300;
export const MAX_ORACLE_SKEW = 120;
export const MAX_CONFIDENCE_BPS = 200;

export const SOL_USD_FEED_ID =
  "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
export const JITOSOL_USD_FEED_ID =
  "67be9f519b95cf24338801051f9a808eff0a578ccb388db73b7f6fe1de019ffb";

/** The accounts Pyth itself keeps updated. */
export const CANONICAL_SHARD = 0;
export const SOL_USD_ORACLE = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
export const JITOSOL_USD_ORACLE = new PublicKey("AxaxyeDT8JnWERSaTKvFXvPKkEdxnamKSqpWbsSjYg1g");

const PYTH_RECEIVER = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";
const PYTH_PUSH_ORACLE = "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT";
const PRICE_UPDATE_V2_DISCRIMINATOR = "22f123639d7ef4cd";

const HERMES_URL = process.env.PYTH_HERMES_URL ?? "https://hermes.pyth.network";
/**
 * Pyth's own Hermes answers 401 without a token. It is sent as a Bearer header;
 * providers that key the URL itself need only PYTH_HERMES_URL.
 */
const HERMES_TOKEN = process.env.PYTH_HERMES_ACCESS_TOKEN || undefined;

/** Offsets relative to `feed_id`, which is located by value. See oracle.rs. */
const REL = { price: 32, conf: 40, exponent: 48, publishTime: 52, end: 92 };

export interface FeedReading {
  address: PublicKey;
  feedId: string;
  /** USD price, already scaled out of Pyth's exponent. Display / ratio use. */
  price: number;
  /**
   * The same price as an exact integer scaled to 1e8 — what `oracle.rs`'s
   * `read_*_usd_1e8` returns and what NAV composition must use. `price` is a
   * float and drifts from the program's integer arithmetic; anything that has
   * to agree with on-chain maths uses this instead.
   */
  price1e8: bigint;
  confBps: number;
  publishTime: number;
  ageSeconds: number;
  freshForValuation: boolean;
  freshForDepeg: boolean;
  confidenceOk: boolean;
}

/**
 * Decode a PriceUpdateV2 account the same way the program does — by locating
 * `feed_id` rather than trusting a fixed offset, because Pyth writes
 * `verification_level` as one byte or two depending on the variant.
 *
 * Deliberately does NOT use the Pyth SDK: this runs on every keeper tick and a
 * plain `getAccountInfo` plus 90 bytes of arithmetic is the whole job.
 */
export async function readFeed(
  conn: Connection,
  address: PublicKey,
  feedId: string,
  nowSec?: number,
): Promise<FeedReading> {
  const info = await conn.getAccountInfo(address, "confirmed");
  if (!info) throw new Error(`oracle account ${address.toBase58()} does not exist`);
  const owner = info.owner.toBase58();
  if (owner !== PYTH_RECEIVER && owner !== PYTH_PUSH_ORACLE) {
    throw new Error(`oracle account ${address.toBase58()} is owned by ${owner}, not Pyth`);
  }
  if (info.data.subarray(0, 8).toString("hex") !== PRICE_UPDATE_V2_DISCRIMINATOR) {
    throw new Error(`oracle account ${address.toBase58()} is not a PriceUpdateV2`);
  }
  const at = info.data.indexOf(Buffer.from(feedId, "hex"));
  if (at < 0 || at + REL.end > info.data.length) {
    throw new Error(`oracle account ${address.toBase58()} does not carry feed ${feedId.slice(0, 12)}…`);
  }

  const exponent = info.data.readInt32LE(at + REL.exponent);
  const rawPrice = info.data.readBigInt64LE(at + REL.price);
  const rawConf = info.data.readBigUInt64LE(at + REL.conf);
  const publishTime = Number(info.data.readBigInt64LE(at + REL.publishTime));
  const now = nowSec ?? Math.floor(Date.now() / 1000);
  const ageSeconds = now - publishTime;
  const confBps = Number((rawConf * 10_000n) / (rawPrice < 0n ? -rawPrice : rawPrice));

  // Rescale to 1e8 in integer space, exactly as `oracle.rs` does: shift by the
  // difference between Pyth's exponent and -8, never via floating point.
  const shift = exponent + 8;
  const price1e8 =
    shift >= 0 ? rawPrice * 10n ** BigInt(shift) : rawPrice / 10n ** BigInt(-shift);

  return {
    address,
    feedId,
    price: Number(rawPrice) * 10 ** exponent,
    price1e8,
    confBps,
    publishTime,
    ageSeconds,
    freshForValuation: ageSeconds <= MAX_ORACLE_AGE_VALUATION,
    freshForDepeg: ageSeconds <= MAX_ORACLE_AGE_DEPEG,
    confidenceOk: confBps <= MAX_CONFIDENCE_BPS,
  };
}

export interface OracleHealth {
  sol: FeedReading;
  jitosol: FeedReading;
  skewSeconds: number;
  /** Every oracle-reading instruction works. */
  valuationOk: boolean;
  /** The depeg guard can actually run — both marks tight AND contemporaneous. */
  depegGuardOk: boolean;
  problems: string[];
}

export async function readOracleHealth(
  conn: Connection,
  solOracle: PublicKey = SOL_USD_ORACLE,
  jitosolOracle: PublicKey = JITOSOL_USD_ORACLE,
  nowSec?: number,
): Promise<OracleHealth> {
  const [sol, jitosol] = await Promise.all([
    readFeed(conn, solOracle, SOL_USD_FEED_ID, nowSec),
    readFeed(conn, jitosolOracle, JITOSOL_USD_FEED_ID, nowSec),
  ]);
  const skewSeconds = Math.abs(sol.publishTime - jitosol.publishTime);

  const problems: string[] = [];
  for (const [name, f] of [["SOL/USD", sol], ["jitoSOL/USD", jitosol]] as const) {
    if (!f.freshForValuation) {
      problems.push(`${name} is ${f.ageSeconds}s old — past the ${MAX_ORACLE_AGE_VALUATION}s valuation bound`);
    }
    if (!f.confidenceOk) {
      problems.push(`${name} confidence is ${f.confBps}bps — past the ${MAX_CONFIDENCE_BPS}bps ceiling`);
    }
  }
  const valuationOk = problems.length === 0;
  const depegGuardOk =
    valuationOk && sol.freshForDepeg && jitosol.freshForDepeg && skewSeconds <= MAX_ORACLE_SKEW;

  return { sol, jitosol, skewSeconds, valuationOk, depegGuardOk, problems };
}

/**
 * Refresh the canonical accounts in place, so the addresses pinned on the vault
 * stay valid. Returns the signatures sent (empty when nothing needed refreshing).
 *
 * The Pyth SDK is imported lazily — it drags in Anchor and jito-ts, and a
 * parked keeper that never needs a refresh should not pay for that on startup.
 */
export async function refreshCanonicalFeeds(
  conn: Connection,
  payer: Keypair,
  opts: {
    feedIds?: string[];
    computeUnitPriceMicroLamports?: number;
    /** Build and simulate without sending. Returns simulation logs, not sigs. */
    simulateOnly?: boolean;
  } = {},
): Promise<string[]> {
  const feedIds = opts.feedIds ?? [SOL_USD_FEED_ID, JITOSOL_USD_FEED_ID];
  if (feedIds.length === 0) return [];

  const [{ PythSolanaReceiver }, { HermesClient }, anchor] = await Promise.all([
    import("@pythnetwork/pyth-solana-receiver"),
    import("@pythnetwork/hermes-client"),
    import("@coral-xyz/anchor"),
  ]);

  const hermes = new HermesClient(HERMES_URL, { accessToken: HERMES_TOKEN });
  const updates = await hermes.getLatestPriceUpdates(feedIds.map((f) => `0x${f}`), {
    encoding: "base64",
  });
  const data = updates.binary.data;
  if (!data?.length) throw new Error("Hermes returned no price update data");

  const wallet = new anchor.Wallet(payer);
  const receiver = new PythSolanaReceiver({
    connection: conn,
    wallet: wallet as any,
  });

  // `addUpdatePriceFeed` targets the SHARD-0 canonical accounts — the ones the
  // vault pins. `addPostPriceUpdates` would instead create fresh ephemeral
  // accounts at addresses the vault has never heard of, which is the trap here.
  const builder = receiver.newTransactionBuilder({ closeUpdateAccounts: true });
  await builder.addUpdatePriceFeed(data, CANONICAL_SHARD);

  const txs = await builder.buildVersionedTransactions({
    computeUnitPriceMicroLamports: opts.computeUnitPriceMicroLamports ?? 50_000,
    tightComputeBudget: true,
  });

  const signatures: string[] = [];
  for (const { tx, signers } of txs) {
    tx.sign([payer, ...signers]);
    if (opts.simulateOnly) {
      const sim = await conn.simulateTransaction(tx, { replaceRecentBlockhash: true, sigVerify: false });
      if (sim.value.err) {
        const logs = (sim.value.logs ?? []).slice(-6).join(" | ");
        throw new Error(`simulation failed: ${JSON.stringify(sim.value.err)} — ${logs}`);
      }
      signatures.push(`simulated ok (${sim.value.unitsConsumed ?? "?"} CU)`);
      continue;
    }
    const sig = await conn.sendTransaction(tx, { skipPreflight: false });
    const bh = await conn.getLatestBlockhash("confirmed");
    await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
    signatures.push(sig);
  }
  return signatures;
}
