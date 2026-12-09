#!/usr/bin/env npx tsx
/**
 * `npm run check` — is this keeper's configuration able to do the job?
 *
 * Runs the same `checkKeeperConfig` the keeper runs at startup, plus the checks
 * that need the network and so have no business slowing a boot: is the RPC
 * actually reachable, and is the Hermes endpoint answering rather than 401ing.
 *
 * Exits non-zero on any failure, so it works as a deploy gate. Run it before
 * `npm start`, and on the box you are about to run the keeper on — half of
 * what it checks is about that machine, not about the repo.
 */
import { Connection } from "@solana/web3.js";

import { loadEnv, redactUrl, resolveConnection } from "./lib/env.js";
import { checkKeeperConfig, renderFindings, type Finding } from "./lib/config-check.js";

const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

async function probeRpc(rpcUrl: string, expected: "mainnet" | "devnet"): Promise<Finding> {
  try {
    const genesis = await new Connection(rpcUrl, "confirmed").getGenesisHash();
    const actual = genesis === MAINNET_GENESIS ? "mainnet" : "not-mainnet";
    if (expected === "mainnet" && actual !== "mainnet") {
      return {
        level: "fail",
        name: "rpc identity",
        detail: `configured as mainnet but the endpoint's genesis is ${genesis}`,
        fix: "you are pointed at the wrong cluster — check SOLANA_RPC_URL",
      };
    }
    return { level: "pass", name: "rpc identity", detail: `reachable, genesis ${genesis.slice(0, 8)}…` };
  } catch (e: any) {
    return {
      level: "fail",
      name: "rpc identity",
      detail: `cannot reach ${redactUrl(rpcUrl)}: ${e.message}`,
    };
  }
}

/**
 * The public Hermes endpoint answers 401 in practice, and the consequence is
 * not obvious: without a price update the sponsored jitoSOL mark ages out, the
 * depeg guard disarms, and `open_position` reverts `StaleOracle`. Better to
 * learn that here than from a duty three hours in.
 */
async function probeHermes(mainnet: boolean): Promise<Finding> {
  const url = process.env.PYTH_HERMES_URL ?? "https://hermes.pyth.network";
  try {
    const res = await fetch(`${url.replace(/\/$/, "")}/v2/updates/price/latest?ids[]=` +
      "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", {
      signal: AbortSignal.timeout(8_000),
    });
    if (res.ok) return { level: "pass", name: "pyth hermes", detail: `${redactUrl(url)} answering` };
    return {
      level: mainnet ? "fail" : "warn",
      name: "pyth hermes",
      detail: `${redactUrl(url)} returned HTTP ${res.status}`,
      fix: "set PYTH_HERMES_URL to a keyed endpoint — without price updates Normal mode cannot run",
    };
  } catch (e: any) {
    return {
      level: mainnet ? "fail" : "warn",
      name: "pyth hermes",
      detail: `${redactUrl(url)} unreachable: ${e.message}`,
      fix: "set PYTH_HERMES_URL to a keyed endpoint",
    };
  }
}

async function main(): Promise<void> {
  let findings: Finding[];
  try {
    const env = loadEnv();
    const conn = resolveConnection(env);
    findings = checkKeeperConfig(env, conn);
    findings.push(...(await Promise.all([probeRpc(conn.rpcUrl, conn.network), probeHermes(conn.network === "mainnet")])));
  } catch (e: any) {
    // resolveConnection and loadEnv throw for the unrecoverable cases — an
    // unresolvable network, a removed variable still set. Those are findings
    // too; print them the same way rather than as a stack trace.
    console.log(`❌ ${"configuration".padEnd(24)} ${e.message.split("\n")[0]}`);
    for (const line of e.message.split("\n").slice(1)) console.log(`   ${line}`);
    console.log("\n1 blocker. Not runnable.");
    process.exit(1);
  }

  console.log(renderFindings(findings));

  const failed = findings.filter((f) => f.level === "fail");
  const warned = findings.filter((f) => f.level === "warn");
  console.log("");
  if (failed.length > 0) {
    console.log(`${failed.length} blocker${failed.length > 1 ? "s" : ""}. Not runnable.`);
  } else if (warned.length > 0) {
    console.log(`No blockers. ${warned.length} thing${warned.length > 1 ? "s" : ""} to see to first.`);
  } else {
    console.log("Clear to run.");
  }
  process.exit(failed.length > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
