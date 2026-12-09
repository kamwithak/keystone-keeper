#!/usr/bin/env npx tsx
/**
 * Read-only vault report. No keypair required beyond an RPC connection, sends
 * nothing, and is safe to run against mainnet at any time.
 *
 * Useful as the first thing to run when something looks wrong: it prints the
 * same derived quantities the keeper acts on (all mirrored from state/vault.rs)
 * plus the queue, so you can tell whether the keeper is wrong or the chain is.
 *
 *   npm run status
 *   npm run status -- --json
 */

import { PublicKey } from "@solana/web3.js";
import { getAccount, getAssociatedTokenAddressSync } from "@solana/spl-token";

import { PROGRAM_ID, connect, vaultProgram } from "./lib/config.js";
import { auditSafetyBounds, payableUsdc } from "./lib/policy.js";
import { fetchPendingRequests, fetchVaultView } from "./lib/vault.js";
import { KAMINO_USDC, collateralBalance } from "./lib/kamino.js";

const JSON_OUT = process.argv.includes("--json");

function usd(x: bigint): string {
  const neg = x < 0n;
  const a = neg ? -x : x;
  return `${neg ? "-" : ""}$${(a / 1_000_000n).toLocaleString()}.${(a % 1_000_000n).toString().padStart(6, "0").slice(0, 2)}`;
}

function age(sec: number): string {
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`;
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}

async function main(): Promise<void> {
  const { network, conn } = connect();
  const program = vaultProgram(conn);

  const v = await fetchVaultView(program, PROGRAM_ID);
  const vaultUsdcAta = getAssociatedTokenAddressSync(v.usdcMint, v.address, true);

  const idle = await getAccount(conn, vaultUsdcAta).then((a) => a.amount).catch(() => 0n);

  let ctokens = 0n;
  try {
    ctokens = await collateralBalance(
      conn,
      {
        program,
        vault: v,
        vaultUsdcAta,
        keeper: PublicKey.default,
        kamino: KAMINO_USDC,
      },
    );
  } catch {
    /* lending may not be initialized */
  }

  const pending = await fetchPendingRequests(program, PROGRAM_ID, v, 32);
  const queueNeed = pending.reduce((s, r) => s + payableUsdc(r, v.sharePrice1e9), 0n);

  if (JSON_OUT) {
    console.log(
      JSON.stringify(
        {
          network,
          vault: v.address.toBase58(),
          mode: v.mode,
          paused: v.paused,
          navUsdc: v.cachedNavUsdc.toString(),
          effectiveNavUsdc: v.effectiveNavUsdc.toString(),
          sharePrice1e9: v.sharePrice1e9.toString(),
          navAgeSeconds: v.navAgeSeconds,
          navStale: v.navStale,
          idleUsdc: idle.toString(),
          lentBasisUsdc: v.usdcLentKamino.toString(),
          collateralTokens: ctokens.toString(),
          bufferTargetUsdc: v.liquidityBufferTarget.toString(),
          queuePending: pending.length,
          queueNeedUsdc: queueNeed.toString(),
          authorizedKeeper: v.authorizedKeeper.toBase58(),
        },
        null,
        2,
      ),
    );
    return;
  }

  const line = (k: string, val: string) => console.log(`  ${k.padEnd(24)} ${val}`);

  console.log(`\nksUSD vault — ${network}\n${"─".repeat(60)}`);
  line("vault", v.address.toBase58());
  line("mode", v.mode + (v.paused ? "  ⚠️  PAUSED" : ""));
  line("authorized_keeper", v.authorizedKeeper.equals(PublicKey.default) ? "⚠️  FROZEN (default)" : v.authorizedKeeper.toBase58());

  console.log(`\n  NAV & price`);
  line("cached NAV", usd(v.cachedNavUsdc));
  line("effective NAV", usd(v.effectiveNavUsdc));
  line("share price", `${(Number(v.sharePrice1e9) / 1e9).toFixed(9)}`);
  line("total shares", usd(v.totalShares));
  line("NAV age", age(v.navAgeSeconds) + (v.navStale ? "  ⚠️  STALE — deposits/withdrawals REVERTING" : ""));
  line("pending perf fees", usd(v.pendingPerfFeesUsdc));

  console.log(`\n  Liquidity`);
  line("idle USDC", usd(idle));
  line("buffer target", usd(v.liquidityBufferTarget));
  line("lent (cost basis)", usd(v.usdcLentKamino));
  line("cTokens held", ctokens.toString());
  if (v.usdcLentKamino > 0n) {
    console.log(
      `  ${"".padEnd(24)} note: NAV values the lent leg at COST BASIS — accrued`,
    );
    console.log(`  ${"".padEnd(24)}       interest appears only after a full unlend (harvest).`);
  }

  console.log(`\n  Withdrawal queue`);
  line("processed through", v.queueProcessedThrough.toString());
  line("next id", v.queueNextId.toString());
  line("pending", `${pending.length} request(s), ${usd(queueNeed)} needed`);
  for (const r of pending.slice(0, 5)) {
    const payable = payableUsdc(r, v.sharePrice1e9);
    const waited = Math.floor(Date.now() / 1000) - r.requestedTs;
    console.log(
      `    #${r.requestId}  ${usd(payable)}  waiting ${age(waited)}  ${r.user.toBase58().slice(0, 8)}…`,
    );
  }

  console.log(`\n  Signal`);
  line("funding EMA", `${(v.fundingAprSmoothedBps / 100).toFixed(2)}%`);
  line("on-chain floor", `${(v.fundingThresholdNormalBps / 100).toFixed(2)}%`);
  line("funding age", age(Math.floor(Date.now() / 1000) - v.fundingSmoothLastTs));
  line("dd observed/required", `${v.consecutiveDdSettlesObserved}/${v.consecutiveDdSettlesRequired}`);
  line("deposit cap", usd(v.depositCapUsdc));

  console.log(`\n  Guards`);
  const mark = { pass: "✅", warn: "⚠️ ", fail: "❌" };
  const guards = auditSafetyBounds({
    ...v,
    admin: v.admin.toBase58(),
    authorizedKeeper: v.authorizedKeeper.toBase58(),
    mintWindowSeconds: Number(v.raw.mintWindowSeconds),
    mintLimitPerWindowUsdc: BigInt(v.raw.mintLimitPerWindowUsdc.toString()),
  });
  for (const g of guards) console.log(`  ${mark[g.level]} ${g.guard.padEnd(21)} ${g.detail}`);
  console.log("");
}

main().catch((e) => {
  console.error(`status failed: ${e?.message ?? e}`);
  process.exit(1);
});
