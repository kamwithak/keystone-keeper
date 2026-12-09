/**
 * The vault on the fork, driven through the real keeper duties.
 *
 * There is one vault per program, so every test file shares it and they run in
 * order: `01-parked` creates it and `06-wind-down` ends it. One boot of the
 * fork is good for one run.
 */

import type { Program } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY } from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotent,
  getAccount,
  getAssociatedTokenAddressSync,
  transfer,
} from "@solana/spl-token";
import BN from "bn.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { ADMIN, FORK_DEXES, KEEPER } from "../../fork/shared.js";
import { JITOSOL_USD_ORACLE, SOL_USD_ORACLE } from "../../src/lib/pyth.js";
import { PROGRAM_ID, vaultProgram } from "../../src/lib/config.js";
import { configureAlerts } from "../../src/lib/alert.js";
import type { TickCtx } from "../../src/lib/duty.js";
import { loadEnv } from "../../src/lib/env.js";
import { JITOSOL_MINT, USDC_MINT } from "../../src/lib/jupiter.js";
import { KAMINO_USDC } from "../../src/lib/kamino.js";
import { configureLogging } from "../../src/lib/obs.js";
import { loadPhoenixConfig } from "../../src/lib/phoenix.js";
import { KeeperState } from "../../src/lib/state.js";
import { JITO_STAKE_POOL } from "../../src/lib/stake-pool.js";
import { deriveVaultPda, fetchVaultView, type VaultView } from "../../src/lib/vault.js";

process.env.JUPITER_DEXES = FORK_DEXES;

export const conn = new Connection("http://127.0.0.1:8899", "confirmed");
await conn.getVersion().catch(() => {
  throw new Error("no fork on 127.0.0.1:8899 — start one with `npm run fork`");
});

export const usd = (n: number): bigint => BigInt(Math.round(n * 1e6));
export const u64 = (n: bigint) => new BN(n.toString());

export const admin = ADMIN;
export const keeper = KEEPER;
export const usdcMint = new PublicKey(USDC_MINT);
export const jitosolMint = new PublicKey(JITOSOL_MINT);
export const vaultPda = deriveVaultPda(PROGRAM_ID);
export const vaultUsdc = getAssociatedTokenAddressSync(usdcMint, vaultPda, true);
export const vaultJitosol = getAssociatedTokenAddressSync(jitosolMint, vaultPda, true);

/** The vault program, signing as `signer`. Untyped, like the keeper's own calls. */
export const as = (signer: Keypair): Program & { methods: any } => vaultProgram(conn, signer);

export async function fund(key: PublicKey, sol = 100): Promise<void> {
  await conn.confirmTransaction(await conn.requestAirdrop(key, sol * 1e9), "confirmed");
}

/** The validator's clock. It starts at the snapshot's time, not the host's. */
export async function chainNow(): Promise<number> {
  const clock = await conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY);
  return Number(clock!.data.readBigInt64LE(32));
}

export const vault = async (): Promise<VaultView> => fetchVaultView(as(admin), PROGRAM_ID, await chainNow());

const env = loadEnv(true);
configureLogging({ logJson: false });
const state = KeeperState.load(path.join(mkdtempSync(path.join(tmpdir(), "keeper-fork-")), "state.json"));
configureAlerts(env, state);

/** The context `src/index.ts` would hand a duty this tick, with the perp leg armed. */
export async function tick(overrides: Partial<TickCtx> = {}): Promise<TickCtx> {
  const ctx: TickCtx = {
    env: {
      ...env,
      perp: true,
      navAttestMinIntervalSec: 0,
      perpMinDeployUsdc: usd(300), // small trades, because the pool is thin
      // Quotes are live but the pool was cloned at boot, so Jupiter's own limit is
      // loose here. The vault checks against a price cloned with the pool.
      perpSlippageBps: 500,
    },
    conn,
    program: as(keeper),
    programId: PROGRAM_ID,
    keeper,
    state,
    network: "mainnet",
    kamino: KAMINO_USDC,
    vault: await vault(),
    vaultUsdcAta: vaultUsdc,
    vaultJitosolAta: vaultJitosol,
    phoenix: await loadPhoenixConfig(),
    refreshVault: async () => (ctx.vault = await vault()),
    fundingAprBps: 1_200,
    yields: { lendApy: 0.0451, stakeApy: 0.0494, lendSource: "test", stakeSource: "test" },
    readOnly: false,
    nowSec: await chainNow(),
  };
  return Object.assign(ctx, overrides);
}

/** Holds the upgrade authority, which is the only key `initialize` accepts. */
const programData = PublicKey.findProgramAddressSync(
  [PROGRAM_ID.toBuffer()],
  new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"),
)[0];

export async function initializeVault(): Promise<void> {
  if (await conn.getAccountInfo(vaultPda)) {
    throw new Error("this fork has already been used — restart `npm run fork`");
  }
  await Promise.all([fund(admin.publicKey), fund(keeper.publicKey)]);

  const ksusdMint = Keypair.generate();
  await as(admin).methods
    .initialize({
      liquidityBufferBps: 1_000,
      instantBufferBps: 200,
      fundingThresholdNormalBps: 0,
      perfFeeBps: 2_000,
      minDwellSeconds: 0,
      maxSwapSlippageBps: 200, // the default is 50; this pool is too thin for that on some days
      emergencyCloseDdBps: 500,
      depositCapUsdc: u64(usd(100_000)),
      minRequestShares: u64(usd(1)),
      maxPendingQueueUsdc: new BN("18446744073709551615"),
      maxNavChangeBpsPerHour: 5_000,
      fundingMaxStalenessSeconds: 21_600,
      consecutiveDdSettlesRequired: 2,
      authorizedKeeper: keeper.publicKey,
      lstDepegBps: 500,
      minMarginBps: 900,
      hurdleAprBps: 0,
    })
    .accounts({
      vault: vaultPda,
      ksusdMint: ksusdMint.publicKey,
      usdcMint,
      jitosolMint,
      vaultUsdcAccount: vaultUsdc,
      admin: admin.publicKey,
      programData,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      rent: SYSVAR_RENT_PUBKEY,
    })
    .signers([ksusdMint])
    .rpc();
  await setOracles(JITOSOL_USD_ORACLE);
}

/** Point the vault at a jitoSOL price account. SOL's and the stake pool stay put. */
export const setOracles = (jitosolOracle: PublicKey): Promise<string> =>
  as(admin).methods
    .setOracles()
    .accounts({
      vault: vaultPda,
      solOracle: SOL_USD_ORACLE,
      jitosolOracle,
      jitoStakePool: JITO_STAKE_POOL,
      admin: admin.publicKey,
    })
    .rpc();

export const setPause = (paused: boolean, signer = admin): Promise<string> =>
  as(signer).methods.setPause(paused).accounts({ vault: vaultPda, admin: signer.publicKey }).rpc();

// ── Holders ──────────────────────────────────────────────────────────────────

export interface Holder {
  key: Keypair;
  usdc: PublicKey;
  ksusd: PublicKey;
}

export const balance = async (account: PublicKey): Promise<bigint> => (await getAccount(conn, account)).amount;

/** A fresh wallet holding `amount` of real USDC. */
export async function newHolder(amount: bigint): Promise<Holder> {
  const key = Keypair.generate();
  await fund(key.publicKey, 10);
  const { ksusdMint } = await vault();
  const usdc = await createAssociatedTokenAccountIdempotent(conn, key, usdcMint, key.publicKey);
  const ksusd = await createAssociatedTokenAccountIdempotent(conn, key, ksusdMint, key.publicKey);
  if (amount > 0n) {
    await transfer(conn, admin, getAssociatedTokenAddressSync(usdcMint, admin.publicKey), usdc, admin, amount);
  }
  return { key, usdc, ksusd };
}

async function holderAccounts(h: Holder) {
  const v = await vault();
  return {
    vault: vaultPda,
    vaultUsdcAccount: vaultUsdc,
    ksusdMint: v.ksusdMint,
    userUsdcAccount: h.usdc,
    userKsusdAccount: h.ksusd,
    phoenixTrader: v.raw.phoenixTrader,
    solOracle: v.solOracle,
    user: h.key.publicKey,
    tokenProgram: TOKEN_PROGRAM_ID,
  };
}

export const deposit = async (h: Holder, amount: bigint): Promise<string> =>
  as(h.key).methods.deposit(u64(amount)).accounts(await holderAccounts(h)).rpc();

export const withdrawInstant = async (h: Holder, shares: bigint): Promise<string> =>
  as(h.key).methods.withdrawInstant(u64(shares)).accounts(await holderAccounts(h)).rpc();

export const requestPda = (id: bigint): PublicKey => {
  const seed = Buffer.alloc(8);
  seed.writeBigUInt64LE(id);
  return PublicKey.findProgramAddressSync([Buffer.from("withdrawal_request"), vaultPda.toBuffer(), seed], PROGRAM_ID)[0];
};

/** Queue a withdrawal and return its id. */
export async function requestWithdrawal(h: Holder, shares: bigint): Promise<bigint> {
  const v = await vault();
  await as(h.key).methods
    .requestWithdrawal(u64(shares))
    .accounts({
      vault: vaultPda,
      withdrawalRequest: requestPda(v.queueNextId),
      ksusdMint: v.ksusdMint,
      userKsusdAccount: h.ksusd,
      userUsdcAccount: h.usdc,
      user: h.key.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  return v.queueNextId;
}
