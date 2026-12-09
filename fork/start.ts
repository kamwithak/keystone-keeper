#!/usr/bin/env npx tsx
/**
 * Boot a local validator on cloned mainnet state, with the vault program loaded.
 *
 *   npm run fork          # leave it running
 *   npm run test:fork     # in another terminal
 *
 * Phoenix, Ember, Kamino, Jupiter and Pyth are the real mainnet programs, and
 * their accounts are cloned at boot. A few have to be edited first, because they
 * carry mainnet slots, clocks and authorities that a fresh validator cannot
 * match; each edit is explained where it is made. Edited accounts go in with
 * `--account`, never `--clone`, which would restore the mainnet bytes.
 *
 * Needs `solana-test-validator` from Agave 4 and the built vault program.
 *
 * Env:
 *   VAULT_SO                default ../keystone-vault/target/deploy/keystone_finance.so
 *   MAINNET_RPC             default the public endpoint
 *   SOLANA_TEST_VALIDATOR   default whatever is on PATH
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { AccountLayout, ACCOUNT_SIZE, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Connection, PublicKey, type AccountInfo } from "@solana/web3.js";

import { PROGRAM_ID } from "../src/lib/config.js";
import { JITOSOL_MINT, JUPITER_V6, USDC_MINT, assembleVaultSwap } from "../src/lib/jupiter.js";
import { KAMINO_USDC } from "../src/lib/kamino.js";
import { loadPhoenixConfig } from "../src/lib/phoenix.js";
import { JITOSOL_USD_FEED_ID, JITOSOL_USD_ORACLE, SOL_USD_FEED_ID, SOL_USD_ORACLE } from "../src/lib/pyth.js";
import { JITO_STAKE_POOL } from "../src/lib/stake-pool.js";
import { deriveVaultPda } from "../src/lib/vault.js";
import { ADMIN, FORK_DEXES, PHOENIX_AUTHORITY, STATE, oracleVariant } from "./shared.js";

const RPC = process.env.MAINNET_RPC ?? "https://api.mainnet-beta.solana.com";
const VAULT_SO = path.resolve(process.env.VAULT_SO ?? "../keystone-vault/target/deploy/keystone_finance.so");
const VALIDATOR = process.env.SOLANA_TEST_VALIDATOR ?? "solana-test-validator";
const VAULT = deriveVaultPda(PROGRAM_ID);

const mainnet = new Connection(RPC, "confirmed");
const pk = (s: string) => new PublicKey(s);

// ── Validator arguments, collected as each protocol is prepared ──────────────

const clones = new Set<string>();
const programs = new Set<string>();
const fixtures: string[] = [];

const clone = (...keys: Array<PublicKey | string>) => keys.forEach((k) => clones.add(k.toString()));
const program = (...keys: string[]) => keys.forEach((k) => programs.add(k));

/** Write an edited account for `--account`. */
function fixture(address: PublicKey, from: Pick<AccountInfo<Buffer>, "lamports" | "owner">, data: Buffer): void {
  const file = path.join(STATE, `${address.toBase58()}.json`);
  writeFileSync(
    file,
    JSON.stringify({
      pubkey: address.toBase58(),
      account: {
        lamports: from.lamports,
        data: [data.toString("base64"), "base64"],
        owner: from.owner.toBase58(),
        executable: false,
        rentEpoch: 0,
        space: data.length,
      },
    }),
  );
  fixtures.push(address.toBase58(), file);
}

/** Read accounts in one call, so they all come from the same slot. */
async function read(...keys: PublicKey[]): Promise<Array<AccountInfo<Buffer>>> {
  const infos = await mainnet.getMultipleAccountsInfo(keys);
  return infos.map((info, i) => {
    if (!info) throw new Error(`${keys[i]} not found on mainnet`);
    return info;
  });
}

/** Every offset of `needle`. Fields are found by value, so a layout change fails loudly. */
function offsetsOf(data: Buffer, needle: Buffer): number[] {
  const out: number[] = [];
  for (let i = data.indexOf(needle); i !== -1; i = data.indexOf(needle, i + 1)) out.push(i);
  return out;
}

const u64 = (n: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
};

/** Overwrite a mainnet slot with 0, after checking that it is one. */
function rewindSlot(data: Buffer, offset: number, what: string): void {
  const slot = data.readBigUInt64LE(offset);
  if (slot < 1_000_000n || slot > 2_000_000_000n) {
    throw new Error(`${what}: ${slot} at offset ${offset} is not a slot, so the layout has moved`);
  }
  data.writeBigUInt64LE(0n, offset);
}

// ── Wallet ───────────────────────────────────────────────────────────────────

/** The real mints have no local authority, so the admin starts with a balance of each. */
function prepareWallet(): void {
  for (const [mint, amount] of [[USDC_MINT, 1_000_000_000_000n], [JITOSOL_MINT, 100_000_000_000n]] as const) {
    const data = Buffer.alloc(ACCOUNT_SIZE);
    AccountLayout.encode(
      {
        mint: pk(mint),
        owner: ADMIN.publicKey,
        amount,
        delegateOption: 0,
        delegate: PublicKey.default,
        state: 1,
        isNativeOption: 0,
        isNative: 0n,
        delegatedAmount: 0n,
        closeAuthorityOption: 0,
        closeAuthority: PublicKey.default,
      },
      data,
    );
    const ata = getAssociatedTokenAddressSync(pk(mint), ADMIN.publicKey);
    fixture(ata, { lamports: 2_039_280, owner: TOKEN_PROGRAM_ID }, data);
    clone(mint);
  }
}

// ── Phoenix ──────────────────────────────────────────────────────────────────

/**
 * Two edits to GLOBAL_CONFIG.
 *
 * Authorities: a trader may not post margin until Phoenix grants it, so the fork
 * points Phoenix's authorities at a local key and grants itself. Onboarding
 * checks the root authority; risk, market and oracle share a second key.
 *
 * Restart guard: Phoenix stores the cluster's last restart slot and refuses to
 * run when the sysvar disagrees. A local validator has never restarted.
 */
async function preparePhoenix(): Promise<void> {
  const cfg = await loadPhoenixConfig(true);
  const [config, restart] = await read(
    pk(cfg.globalConfig),
    pk("SysvarLastRestartS1ot1111111111111111111111"),
  );
  const data = Buffer.from(config.data);

  for (const authority of [
    "GPgADQrhzGoUgLqxsZMKvSpwcLaJFVTq6gEixKhmcwpm", // root
    "8wTcJdg4Xw3wnvmBu7Sokn3c2UnnHUhuB5g9sfeCMidR", // risk, market, oracle
  ]) {
    const at = offsetsOf(data, pk(authority).toBuffer());
    if (at.length === 0) throw new Error(`Phoenix authority ${authority} has rotated`);
    for (const offset of at) PHOENIX_AUTHORITY.publicKey.toBuffer().copy(data, offset);
  }

  const lastRestart = restart.data.subarray(0, 8);
  const at = offsetsOf(data, lastRestart).filter((o) => o % 8 === 0);
  if (at.length !== 1) throw new Error(`restart slot found ${at.length} times in GLOBAL_CONFIG, expected once`);
  u64(0n).copy(data, at[0]);

  fixture(pk(cfg.globalConfig), config, data);
  program(cfg.program, cfg.emberProgram, "RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj");
  clone(cfg.canonicalMint, cfg.globalVault, cfg.perpAssetMap, cfg.withdrawQueue, cfg.market);
  clone(cfg.emberState, cfg.emberVault, cfg.splineCollection, ...cfg.arenaAccounts);
}

// ── Kamino ───────────────────────────────────────────────────────────────────

/**
 * KLend computes interest from `slot - last_update.slot`, which underflows when
 * the reserve carries a mainnet slot and the validator has just started.
 *
 * The supply account is read in the same call as the reserve: KLend checks one
 * against the other before every deposit, so they must come from one moment.
 */
async function prepareKamino(): Promise<void> {
  const k = KAMINO_USDC;
  const [reserve, supply, cTokenMint] = await read(k.reserve, k.liquiditySupply, k.collateralMint);
  const data = Buffer.from(reserve.data);
  rewindSlot(data, 16, "Kamino last_update.slot");

  fixture(k.reserve, reserve, data);
  fixture(k.liquiditySupply, supply, supply.data);
  fixture(k.collateralMint, cTokenMint, cTokenMint.data);
  program(k.program.toBase58());
  clone(k.market, k.marketAuthority, k.scopePrices);
}

// ── Jupiter ──────────────────────────────────────────────────────────────────

/**
 * Clone whatever the live routes touch, in both directions.
 *
 * Programs need `--clone-upgradeable-program`; a plain clone copies a program
 * without its code. Lookup tables only serve entries added before the current
 * slot, so `last_extended_slot` is rewound.
 */
async function prepareJupiter(): Promise<void> {
  process.env.JUPITER_DEXES = FORK_DEXES;
  program(JUPITER_V6.toBase58());

  const legs = [
    { inputMint: USDC_MINT, outputMint: JITOSOL_MINT, amount: 1_000_000_000n },
    { inputMint: JITOSOL_MINT, outputMint: USDC_MINT, amount: 12_000_000_000n },
  ];
  for (const leg of legs) {
    const route = await assembleVaultSwap({ conn: mainnet, vault: VAULT, slippageBps: 50, ...leg });
    const keys = [...new Map(route.metas.map((m) => [m.pubkey.toBase58(), m.pubkey])).values()];
    const infos = await mainnet.getMultipleAccountsInfo(keys);
    keys.forEach((key, i) => {
      const info = infos[i];
      if (!info) return; // ours, or absent on mainnet too
      if (!info.executable) clone(key);
      else if (info.owner.toBase58() === "BPFLoaderUpgradeab1e11111111111111111111111") program(key.toBase58());
    });

    for (const table of route.lookupTables) {
      const [info] = await read(table.key);
      const data = Buffer.from(info.data);
      rewindSlot(data, 12, "lookup table last_extended_slot");
      if (!fixtures.includes(table.key.toBase58())) fixture(table.key, info, data);
    }
  }
}

// ── Pyth ─────────────────────────────────────────────────────────────────────

/** Offsets in `PriceUpdateV2`, from the start of the feed id. */
const PRICE = { price: 32, conf: 40, publishTime: 52, prevPublishTime: 60, emaPrice: 68, emaConf: 76 };

/**
 * The price accounts are stamped with the boot time so the vault's reader sees
 * them as current. jitoSOL's price is set to SOL's times the stake pool's
 * redemption rate: its sponsored feed can be hours old, and a mark that
 * disagrees with the pool reads as a depeg.
 *
 * The broken variants each sit just past one of the reader's bounds in
 * `utils/oracle.rs`, for `03-oracle.test.ts` to point the vault at.
 */
async function preparePyth(): Promise<void> {
  const [sol, jito, pool] = await read(SOL_USD_ORACLE, JITOSOL_USD_ORACLE, JITO_STAKE_POOL);
  const now = Math.floor(Date.now() / 1000);
  const solAt = sol.data.indexOf(Buffer.from(SOL_USD_FEED_ID.replace("0x", ""), "hex"));
  const jitoAt = jito.data.indexOf(Buffer.from(JITOSOL_USD_FEED_ID.replace("0x", ""), "hex"));
  if (solAt < 0 || jitoAt < 0) throw new Error("Pyth feed id not found in its price account");

  const stamped = (data: Buffer, at: number, time: number, edit: (d: Buffer) => void = () => {}) => {
    const out = Buffer.from(data);
    out.writeBigInt64LE(BigInt(time), at + PRICE.publishTime);
    out.writeBigInt64LE(BigInt(time), at + PRICE.prevPublishTime);
    edit(out);
    return out;
  };

  const solPrice = sol.data.readBigInt64LE(solAt + PRICE.price);
  const solConf = sol.data.readBigUInt64LE(solAt + PRICE.conf);
  const lamports = pool.data.readBigUInt64LE(258);
  const supply = pool.data.readBigUInt64LE(266);
  const mark = Buffer.from(jito.data);
  for (const field of [PRICE.price, PRICE.emaPrice]) mark.writeBigInt64LE((solPrice * lamports) / supply, jitoAt + field);
  for (const field of [PRICE.conf, PRICE.emaConf]) mark.writeBigUInt64LE((solConf * lamports) / supply, jitoAt + field);

  fixture(SOL_USD_ORACLE, sol, stamped(sol.data, solAt, now));
  fixture(JITOSOL_USD_ORACLE, jito, stamped(mark, jitoAt, now));
  fixture(JITO_STAKE_POOL, pool, pool.data);

  const variant = (name: Parameters<typeof oracleVariant>[0], data: Buffer, owner = jito.owner) =>
    fixture(oracleVariant(name), { lamports: jito.lamports, owner }, data);

  variant("stale", stamped(mark, jitoAt, now - 1_800)); // fine to value, too old for the depeg check
  variant("ancient", stamped(mark, jitoAt, now - 4_200)); // too old for anything
  variant("skewed", stamped(mark, jitoAt, now - 180)); // too far from SOL's timestamp
  variant("wrong-feed", stamped(mark, jitoAt, now, (d) => Buffer.from(SOL_USD_FEED_ID.replace("0x", ""), "hex").copy(d, jitoAt)));
  variant("wide-conf", stamped(mark, jitoAt, now, (d) =>
    d.writeBigUInt64LE((d.readBigInt64LE(jitoAt + PRICE.price) * 3n) / 100n, jitoAt + PRICE.conf)));
  variant("bad-owner", stamped(mark, jitoAt, now), PublicKey.default);
  variant("bad-type", stamped(mark, jitoAt, now, (d) => d.fill(0, 0, 8)));
}

// ── Boot ─────────────────────────────────────────────────────────────────────

/** A test validator turns on every feature it knows. Match what mainnet runs. */
function inactiveFeatures(): string[] {
  const out = execFileSync("solana", ["feature", "status", "-u", RPC, "--display-all", "--output", "json"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return (JSON.parse(out).features as Array<{ id: string; status: string }>)
    .filter((f) => f.status !== "active" && !f.id.startsWith("TestFeature"))
    .map((f) => f.id);
}

async function main(): Promise<void> {
  if (!existsSync(VAULT_SO)) {
    throw new Error(`no vault program at ${VAULT_SO}\n  run \`anchor build\` in keystone-vault, or set VAULT_SO`);
  }
  const version = execFileSync(VALIDATOR, ["--version"], { encoding: "utf8" }).split(" ")[1];
  if (Number(version.split(".")[0]) < 4) {
    throw new Error(`${VALIDATOR} is ${version}; Phoenix needs Agave 4 or later to load`);
  }

  rmSync(STATE, { recursive: true, force: true });
  mkdirSync(STATE, { recursive: true });

  prepareWallet();
  for (const [name, prepare] of Object.entries({ preparePhoenix, prepareKamino, prepareJupiter, preparePyth })) {
    console.log(name.replace("prepare", "cloning "));
    await prepare();
  }

  const edited = new Set(fixtures.filter((_, i) => i % 2 === 0));
  const args = [
    "--reset",
    "--quiet",
    "--ledger", path.join(STATE, "ledger"),
    "--url", RPC,
    // Loaded upgradeably because `initialize` only accepts the upgrade authority.
    "--upgradeable-program", PROGRAM_ID.toBase58(), VAULT_SO, ADMIN.publicKey.toBase58(),
    ...[...programs].flatMap((p) => ["--clone-upgradeable-program", p]),
    ...[...clones].filter((c) => !edited.has(c)).flatMap((c) => ["--clone", c]),
    ...fixtures.flatMap((v, i) => (i % 2 === 0 ? ["--account", v, fixtures[i + 1]] : [])),
    ...inactiveFeatures().flatMap((f) => ["--deactivate-feature", f]),
  ];

  // macOS tar adds "._" files to the genesis archive, which the validator rejects.
  const validator = spawn(VALIDATOR, args, { stdio: "inherit", env: { ...process.env, COPYFILE_DISABLE: "1" } });
  validator.on("exit", (code) => process.exit(code ?? 0));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => validator.kill(signal));

  const local = new Connection("http://127.0.0.1:8899", "confirmed");
  for (let i = 0; i < 180; i++) {
    if (await local.getSlot().then((slot) => slot > 0, () => false)) {
      console.log("\nfork is up on http://127.0.0.1:8899 — run `npm run test:fork` in another terminal");
      return;
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error("the validator did not come up");
}

main().catch((e) => {
  console.error(`fork: ${e.message}`);
  process.exit(1);
});
