/**
 * Load the keeper's key and check it is the right one.
 *
 * There is no fallback to the solana-cli wallet on mainnet, because that is often
 * the admin key. The loaded key is then checked against the vault before a single
 * instruction is built.
 */

import { readFileSync, statSync } from "fs";
import * as os from "os";
import * as path from "path";
import { utils } from "@coral-xyz/anchor";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import type { KeeperEnv } from "./env.js";
import { log } from "./obs.js";
import type { VaultView } from "./vault.js";

function expandHome(p: string): string {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;
}

/**
 * Parse a keypair supplied as a value: either the JSON byte array
 * `solana-keygen` writes, or a base58 secret key. The error deliberately never
 * echoes the input — this is the one string in the process that must not reach
 * a log line.
 */
function parseSecret(secret: string): Keypair {
  const raw = secret.trim();
  try {
    if (raw.startsWith("[")) {
      return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
    }
    return Keypair.fromSecretKey(utils.bytes.bs58.decode(raw));
  } catch {
    throw new Error(
      "KEEPER_WALLET_SECRET could not be parsed.\n" +
        "  Expected the JSON byte array from `solana-keygen` (starts with '[')\n" +
        "  or a base58 secret key.",
    );
  }
}

export interface LoadedWallet {
  keypair: Keypair;
  path: string;
}

/**
 * Resolve and load the keeper keypair.
 * `KEEPER_WALLET_PATH` → refuse (mainnet) / cli default (else). `WALLET_PATH` is
 * NOT in that chain: it is the admin key everywhere else, and accepting it here
 * is the hot/cold mix-up this module exists to prevent.
 */
export function loadKeeperWallet(env: KeeperEnv, network: string): LoadedWallet {
  // A secret supplied by value wins, and never touches disk. This is how the
  // key arrives on a container platform: there is no persistent volume to hold
  // a keypair file, and writing one at boot would only re-create the
  // world-readable problem the file-mode check below exists to catch.
  if (env.walletSecret) {
    return { keypair: parseSecret(env.walletSecret), path: "<KEEPER_WALLET_SECRET>" };
  }

  let walletPath = env.walletPath;

  if (!walletPath) {
    const dflt =
      network === "mainnet"
        ? path.join(os.homedir(), ".config/solana/id.json")
        : path.join(os.homedir(), ".config/solana/devnet.json");

    if (network === "mainnet" && !env.allowDefaultWallet) {
      throw new Error(
        "KEEPER_WALLET_PATH is not set.\n" +
          `  Refusing to fall back to ${dflt} on mainnet — that is normally your\n` +
          "  admin/upgrade-authority key, and the keeper must be an isolated hot key\n" +
          "  holding only enough SOL for fees.\n" +
          "  Set KEEPER_WALLET_PATH=/path/to/keeper.json (or KEEPER_ALLOW_DEFAULT_WALLET=1\n" +
          "  if you have genuinely pointed the cli default at a dedicated keeper key).",
      );
    }
    walletPath = dflt;
    log.warn("KEEPER_WALLET_PATH unset — using the solana-cli default", { path: walletPath, network });
  }

  const resolved = expandHome(walletPath);

  let stat;
  try {
    stat = statSync(resolved);
  } catch {
    throw new Error(`keeper wallet not found: ${resolved}`);
  }

  // 0o077 = any group/other permission bit.
  if (stat.mode & 0o077) {
    const mode = (stat.mode & 0o777).toString(8);
    if (network === "mainnet") {
      throw new Error(
        `keeper wallet ${resolved} is mode ${mode} — readable beyond its owner.\n` +
          "  Run: chmod 600 " + resolved,
      );
    }
    log.warn("keeper wallet is group/world-readable", { path: resolved, mode });
  }

  let keypair: Keypair;
  try {
    keypair = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(resolved, "utf8"))));
  } catch (e: any) {
    throw new Error(`failed to parse keeper wallet ${resolved}: ${e?.message}`);
  }

  return { keypair, path: resolved };
}

/**
 * Assert the loaded key is actually allowed to crank this vault, before any
 * instruction is built. Catches: wrong key, the admin key by mistake, and the
 * `authorized_keeper = Pubkey::default()` on-chain keeper freeze — all of which
 * would otherwise surface as a stream of `Unauthorized` reverts.
 */
export function assertKeeperIdentity(wallet: LoadedWallet, v: VaultView, network: string): void {
  const me = wallet.keypair.publicKey;

  if (v.authorizedKeeper.equals(PublicKey.default)) {
    throw new Error(
      "vault.authorized_keeper is the default pubkey — the keeper is frozen on-chain.\n" +
        "  An admin must run update_params { authorized_keeper } before cranking.",
    );
  }

  if (!v.authorizedKeeper.equals(me)) {
    throw new Error(
      "keeper key does not match vault.authorized_keeper.\n" +
        `  loaded : ${me.toBase58()}  (${wallet.path})\n` +
        `  on-chain: ${v.authorizedKeeper.toBase58()}`,
    );
  }

  if (v.admin.equals(me)) {
    const msg =
      "keeper key IS the vault admin. A keeper key lives hot on a crank box; if it\n" +
      "  leaks the blast radius must be strategy cranking, not custody + upgrade.";
    if (network === "mainnet") throw new Error(msg);
    log.warn(msg.replace(/\n\s+/g, " "), { network });
  }
}

/** Refuse to start below the SOL floor — a keeper that can't pay fees is down. */
export async function assertFunded(
  conn: Connection,
  wallet: LoadedWallet,
  env: KeeperEnv,
): Promise<number> {
  const lamports = await conn.getBalance(wallet.keypair.publicKey, "confirmed");
  const sol = lamports / LAMPORTS_PER_SOL;
  if (sol < env.minSol) {
    throw new Error(
      `keeper balance ${sol.toFixed(4)} SOL is below KEEPER_MIN_SOL=${env.minSol}.\n` +
        `  Fund ${wallet.keypair.publicKey.toBase58()} before starting.`,
    );
  }
  if (sol < env.minSol * 2) {
    log.warn("keeper SOL balance is low", { sol, floor: env.minSol });
  }
  return sol;
}
