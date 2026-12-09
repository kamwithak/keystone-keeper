/**
 * The vault's price reader, against real Pyth accounts and broken copies.
 *
 * `attest_nav` is the probe for valuation: re-attesting the cached NAV passes
 * every other check, so a failure is the oracle read. `settle` is the probe for
 * the depeg guard, which must give up quietly on a bad price: it is open to
 * anyone, so a price it cannot read must never pause the vault.
 */

import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { createAssociatedTokenAccountIdempotent } from "@solana/spl-token";
import type { PublicKey } from "@solana/web3.js";

import { oracleVariant, type OracleVariant } from "../../fork/shared.js";
import { JITOSOL_USD_ORACLE } from "../../src/lib/pyth.js";
import { settleDuty } from "../../src/duties/settle.js";
import { runDuty } from "../../src/lib/duty.js";
import { admin, as, conn, jitosolMint, keeper, setOracles, tick, u64, vault, vaultJitosol, vaultPda, vaultUsdc } from "./harness.js";

/** Attest the cached NAV against a price account. Returns the error code, or null. */
async function attestWith(oracle: PublicKey): Promise<string | null> {
  await setOracles(oracle);
  const v = await vault();
  return as(keeper).methods
    .attestNav(u64(v.cachedNavUsdc))
    .accounts({
      vault: vaultPda,
      vaultUsdcAccount: vaultUsdc,
      vaultJitosolAccount: vaultJitosol,
      solOracle: v.solOracle,
      jitosolOracle: oracle,
      phoenixTrader: v.raw.phoenixTrader,
      jitoStakePool: v.jitoStakePool,
      keeper: keeper.publicKey,
    })
    .rpc()
    .then(() => null, (e: any) => e?.error?.errorCode?.code ?? e.message);
}

describe("the price reader", () => {
  before(() => createAssociatedTokenAccountIdempotent(conn, admin, jitosolMint, vaultPda, {}, undefined, undefined, true));
  after(() => setOracles(JITOSOL_USD_ORACLE));

  const cases: Array<[OracleVariant, string | null, string]> = [
    ["stale", null, "30 minutes old is still good enough to value the vault"],
    ["skewed", null, "distance from SOL's timestamp only matters when comparing the two"],
    ["ancient", "StaleOracle", "70 minutes old is not"],
    ["wrong-feed", "StaleOracle", "another feed's id"],
    ["bad-owner", "StaleOracle", "right bytes, not owned by Pyth"],
    ["bad-type", "StaleOracle", "owned by Pyth, not a price account"],
    ["wide-conf", "OracleConfidenceExceeded", "a confidence interval of 3%"],
  ];

  it("accepts the real jitoSOL account", async () => assert.equal(await attestWith(JITOSOL_USD_ORACLE), null));
  for (const [name, expected, why] of cases) {
    it(`${expected ? "rejects" : "accepts"} ${name}: ${why}`, async () => {
      assert.equal(await attestWith(oracleVariant(name)), expected);
    });
  }

  for (const oracle of [JITOSOL_USD_ORACLE, oracleVariant("stale"), oracleVariant("skewed")]) {
    it(`settles without pausing on ${oracle.equals(JITOSOL_USD_ORACLE) ? "a healthy peg" : "a price too old to compare"}`, async () => {
      await setOracles(oracle);
      const out = await runDuty(await tick(), settleDuty);
      assert.equal(out.error, undefined);
      assert.equal((await vault()).paused, false);
    });
  }
});
