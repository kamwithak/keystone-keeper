/** The withdrawal queue, the keeper's identity check, and the transaction layer. */

import { strict as assert } from "node:assert";
import { before, describe, it } from "node:test";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";

import { preflightDuty } from "../../src/duties/preflight.js";
import { queueDrainDuty } from "../../src/duties/queue-drain.js";
import { settleDuty } from "../../src/duties/settle.js";
import { runDuty } from "../../src/lib/duty.js";
import { TerminalTxError, isRetryable, simulate } from "../../src/lib/tx.js";
import {
  as, balance, conn, deposit, keeper, newHolder, requestPda, requestWithdrawal, tick, usd, vault, vaultPda, vaultUsdc,
  type Holder,
} from "./harness.js";

describe("the withdrawal queue", () => {
  let holder: Holder;
  before(async () => {
    holder = await newHolder(usd(1_000));
    await deposit(holder, usd(1_000));
    await runDuty(await tick(), settleDuty);
  });

  it("pays the account pinned on the request and refunds its rent", async () => {
    const id = await requestWithdrawal(holder, usd(400));
    assert.equal((await vault()).queueProcessedThrough, id);
    const rent = await conn.getBalance(requestPda(id));
    const [usdc, lamports] = [await balance(holder.usdc), await conn.getBalance(holder.key.publicKey)];

    const out = await runDuty(await tick(), queueDrainDuty);

    assert.equal(out.error, undefined);
    assert.equal((await balance(holder.usdc)) - usdc, usd(400));
    assert.equal((await conn.getBalance(holder.key.publicKey)) - lamports, rent, "rent goes to the requester, not the cranker");
    assert.equal(await conn.getAccountInfo(requestPda(id)), null);
  });

  it("drains several requests in one tick", async () => {
    const first = await requestWithdrawal(holder, usd(100));
    const second = await requestWithdrawal(holder, usd(100));
    const out = await runDuty(await tick(), queueDrainDuty);
    assert.equal(out.sent, 2);
    assert.equal(second, first + 1n);
    assert.equal((await vault()).pendingQueueCount, 0n);
  });

  it("refuses to pay out of order", async () => {
    await requestWithdrawal(holder, usd(50));
    const second = await requestWithdrawal(holder, usd(50));
    const ix = await as(keeper).methods
      .processWithdrawal()
      .accounts({
        vault: vaultPda,
        withdrawalRequest: requestPda(second),
        vaultUsdcAccount: vaultUsdc,
        userUsdcAccount: holder.usdc,
        recipientForRent: holder.key.publicKey,
        cranker: keeper.publicKey,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();
    await assert.rejects(() => simulate(conn, keeper, [ix]), /WithdrawalNotNextInQueue|simulation failed/);
    await runDuty(await tick(), queueDrainDuty);
  });

  it("stands down on an empty queue", async () => {
    const out = await runDuty(await tick(), queueDrainDuty);
    assert.equal(out.skipped, true);
  });
});

describe("the keeper", () => {
  it("refuses to run with a key the vault has not authorized", async () => {
    const stranger = (await newHolder(0n)).key;
    const ctx = await tick({ keeper: stranger });
    await assert.rejects(() => runDuty(ctx, preflightDuty), /authorized keeper/);
  });

  it("treats a program revert as final rather than retrying it", async () => {
    const v = await vault();
    const ix = await as(keeper).methods
      .settle(0)
      .accounts({
        vault: vaultPda,
        vaultUsdcAccount: vaultUsdc,
        solOracle: keeper.publicKey, // not the vault's oracle
        jitosolOracle: v.jitosolOracle,
        jitoStakePool: v.jitoStakePool,
        cranker: keeper.publicKey,
      })
      .instruction();
    await assert.rejects(
      () => simulate(conn, keeper, [ix]),
      (e: any) => e instanceof TerminalTxError && !isRetryable(e) && e.logs.length > 0,
    );
  });
});
