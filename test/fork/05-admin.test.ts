/** The instructions that run rarely: pause, admin handover, fee collection. */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { Keypair, type PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";

import { admin, as, deposit, fund, keeper, newHolder, setPause, usd, usdcMint, vault, vaultPda, vaultUsdc } from "./harness.js";

const stranger = Keypair.generate();
const incoming = Keypair.generate();

const transferAdmin = (to: PublicKey, from = admin) =>
  as(from).methods.transferAdmin(to).accounts({ vault: vaultPda, admin: from.publicKey }).rpc();
const acceptAdmin = (by: Keypair) =>
  as(by).methods.acceptAdmin().accounts({ vault: vaultPda, newAdmin: by.publicKey }).rpc();

/** Every field has to be present: Borsh shifts everything after a missing one. */
const params = (change: Record<string, unknown>) => ({
  liquidityBufferBps: null, instantBufferBps: null, fundingThresholdNormalBps: null, perfFeeBps: null,
  minDwellSeconds: null, maxSwapSlippageBps: null, emergencyCloseDdBps: null, depositCapUsdc: null,
  authorizedKeeper: null, minRequestShares: null, maxPendingQueueUsdc: null, maxNavChangeBpsPerHour: null,
  fundingMaxStalenessSeconds: null, consecutiveDdSettlesRequired: null, lstDepegBps: null, maxPositionBaseLots: null,
  minMarginBps: null, hurdleAprBps: null, perpBaseLotLamports: null, deltaBandBps: null, maxRebalanceClipLots: null,
  hardMarginFloorBps: null, mintWindowSeconds: null, mintLimitPerWindowUsdc: null, ...change,
});

describe("admin", () => {
  it("pausing stops deposits, and only the admin can pause", async () => {
    await fund(stranger.publicKey);
    await assert.rejects(() => setPause(true, stranger), /Unauthorized/);
    await assert.rejects(
      () => as(stranger).methods.resetPeak().accounts({ vault: vaultPda, admin: stranger.publicKey }).rpc(),
      /Unauthorized/,
    );
    const holder = await newHolder(usd(10));
    await setPause(true);
    await assert.rejects(() => deposit(holder, usd(10)), /Paused/);
    await setPause(false);
    await deposit(holder, usd(10));
  });

  it("the keeper and the admin can never be the same key", async () => {
    await assert.rejects(
      () => as(admin).methods.updateParams(params({ authorizedKeeper: admin.publicKey }))
        .accounts({ vault: vaultPda, admin: admin.publicKey }).rpc(),
      /KeeperMustNotBeAdmin/,
    );
    await assert.rejects(() => transferAdmin(keeper.publicKey), /KeeperMustNotBeAdmin/);
  });

  it("a handover moves nothing until the new admin accepts it", async () => {
    await fund(incoming.publicKey);
    await transferAdmin(incoming.publicKey);
    assert.ok((await vault()).admin.equals(admin.publicKey));
    await assert.rejects(() => acceptAdmin(stranger), /NotPendingAdmin/);

    await acceptAdmin(incoming);
    assert.ok((await vault()).admin.equals(incoming.publicKey));
    await assert.rejects(() => acceptAdmin(incoming), /NoPendingAdmin/);

    await transferAdmin(admin.publicKey, incoming);
    await acceptAdmin(admin);
  });

  it("collecting fees does not move the share price", async () => {
    const before = await vault();
    await as(admin).methods
      .collectFees()
      .accounts({
        vault: vaultPda,
        vaultUsdcAccount: vaultUsdc,
        adminUsdcAccount: getAssociatedTokenAddressSync(usdcMint, admin.publicKey),
        admin: admin.publicKey,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc();
    const after = await vault();
    assert.equal(after.sharePrice1e9, before.sharePrice1e9);
    assert.equal(after.totalShares, before.totalShares);
  });
});
