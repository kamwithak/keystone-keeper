/** A vault that has never touched Phoenix still serves its holders. */

import { strict as assert } from "node:assert";
import { before, describe, it } from "node:test";

import { settleDuty } from "../../src/duties/settle.js";
import { runDuty } from "../../src/lib/duty.js";
import { balance, deposit, initializeVault, newHolder, tick, usd, vault, vaultUsdc, withdrawInstant, type Holder } from "./harness.js";

describe("a parked vault", () => {
  let holder: Holder;
  before(async () => {
    await initializeVault();
    holder = await newHolder(usd(1_000));
  });

  it("settles without Phoenix enabled, which is what keeps deposits open", async () => {
    assert.equal((await vault()).phoenixInitialized, false);
    const out = await runDuty(await tick(), settleDuty);
    assert.equal(out.error, undefined);
    assert.equal((await vault()).navStale, false);
  });

  it("mints shares at par on the first deposit", async () => {
    await deposit(holder, usd(500));
    const v = await vault();
    assert.equal(v.cachedNavUsdc, usd(500));
    assert.equal(await balance(holder.ksusd), usd(500));
    assert.equal(v.liquidityBufferTarget, usd(50), "10% of NAV is held back from the hedge");
    assert.equal(v.instantBufferTarget, usd(10), "2% of NAV is never lent");
  });

  it("pays an instant withdrawal out of idle USDC", async () => {
    await withdrawInstant(holder, usd(100));
    assert.equal((await vault()).cachedNavUsdc, usd(400));
    assert.equal(await balance(holder.usdc), usd(600));
  });

  it("refuses a deposit over the cap", async () => {
    const whale = await newHolder(usd(100_001));
    await assert.rejects(() => deposit(whale, usd(100_001)), /DepositCapExceeded/);
  });

  it("counts NAV as exactly the USDC it holds", async () => {
    await runDuty(await tick(), settleDuty);
    assert.equal((await vault()).cachedNavUsdc, await balance(vaultUsdc));
  });
});
