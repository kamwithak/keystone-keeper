/** The terminal exit. Nothing can run on this vault afterwards. */

import { strict as assert } from "node:assert";
import { before, describe, it } from "node:test";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";

import { kaminoIdleDuty } from "../../src/duties/kamino-idle.js";
import { runDuty } from "../../src/lib/duty.js";
import { admin, as, balance, deposit, newHolder, setPause, tick, u64, usd, vault, vaultPda, vaultUsdc, type Holder } from "./harness.js";

const initWindDown = () => as(admin).methods.initWindDown().accounts({ vault: vaultPda, admin: admin.publicKey }).rpc();

describe("wind-down", () => {
  let holder: Holder;
  const claim = async (shares: bigint) =>
    as(holder.key).methods
      .claimWindDown(u64(shares))
      .accounts({
        vault: vaultPda,
        vaultUsdcAccount: vaultUsdc,
        ksusdMint: (await vault()).ksusdMint,
        userKsusdAccount: holder.ksusd,
        userUsdcAccount: holder.usdc,
        user: holder.key.publicKey,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc();

  before(async () => {
    holder = await newHolder(usd(50));
    await deposit(holder, usd(50));
    const ctx = await tick();
    await runDuty({ ...ctx, env: { ...ctx.env, perp: false } }, kaminoIdleDuty); // stay parked, so it lends
  });

  it("waits until the keeper has brought everything back from Kamino", async () => {
    assert.ok((await vault()).usdcLentKamino > 0n);
    await assert.rejects(initWindDown, /WindDownRequiresUnlent/);

    const ctx = await tick();
    const out = await runDuty({ ...ctx, env: { ...ctx.env, drainLending: true } }, kaminoIdleDuty);
    assert.equal(out.error, undefined);
    assert.equal((await vault()).usdcLentKamino, 0n);
  });

  it("blocks deposits for good, with no way to unpause", async () => {
    await initWindDown();
    assert.equal((await vault()).mode, "WindDown");
    await assert.rejects(() => deposit(holder, usd(1)), /Paused|WindDownActive/);
    await assert.rejects(() => setPause(false), /WindDownActive/);
  });

  it("pays holders their share and burns what they claim", async () => {
    const shares = await balance(holder.ksusd);
    const paidBefore = await balance(holder.usdc);
    await claim(shares / 2n);
    assert.equal(await balance(holder.ksusd), shares - shares / 2n);
    const paid = (await balance(holder.usdc)) - paidBefore;
    assert.ok(paid > usd(24.9) && paid <= usd(25.1), `half of a $50 deposit paid ${Number(paid) / 1e6}`);
    await assert.rejects(() => claim(shares), /InsufficientShares|insufficient/);
  });
});
