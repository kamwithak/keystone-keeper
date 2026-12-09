/**
 * The whole hedged cycle through the real duties: park in Kamino, open the
 * short on Phoenix against jitoSOL bought on Jupiter, add to it, keep NAV live,
 * and unwind.
 */

import { strict as assert } from "node:assert";
import { before, describe, it } from "node:test";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, transfer } from "@solana/spl-token";
import {
  PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY, Transaction, TransactionInstruction, sendAndConfirmTransaction,
  type AddressLookupTableAccount, type Keypair,
} from "@solana/web3.js";
import BN from "bn.js";

import { PHOENIX_AUTHORITY } from "../../fork/shared.js";
import { attestNavDuty } from "../../src/duties/attest-nav.js";
import { kaminoIdleDuty } from "../../src/duties/kamino-idle.js";
import { oracleRefreshDuty } from "../../src/duties/oracle-refresh.js";
import { queueDrainDuty } from "../../src/duties/queue-drain.js";
import { queueUnwindDuty } from "../../src/duties/queue-unwind.js";
import { rebalanceDuty } from "../../src/duties/rebalance.js";
import { regimeDuty } from "../../src/duties/regime.js";
import { settleDuty } from "../../src/duties/settle.js";
import { runDuty, type Duty, type TickCtx } from "../../src/lib/duty.js";
import { KAMINO_USDC } from "../../src/lib/kamino.js";
import { extendVaultLookupTable, loadVaultLookupTable, vaultStaticAccounts } from "../../src/lib/lookup-table.js";
import { loadPhoenixConfig, perpEquityUsdc, readTraderPosition, traderPda, type PhoenixConfig } from "../../src/lib/phoenix.js";
import { planClose } from "../../src/lib/position.js";
import { SOL_USD_FEED_ID, readFeed } from "../../src/lib/pyth.js";
import { simulate } from "../../src/lib/tx.js";
import {
  admin, as, balance, chainNow, conn, deposit, fund, jitosolMint, keeper, newHolder, requestWithdrawal, tick, usd,
  usdcMint, vault, vaultJitosol, vaultPda, vaultUsdc, type Holder,
} from "./harness.js";

const ro = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
const rw = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
const send = (signer: Keypair, programId: PublicKey, keys: TransactionInstruction["keys"], data: number[]) =>
  sendAndConfirmTransaction(
    conn,
    new Transaction().add(new TransactionInstruction({ programId, keys, data: Buffer.from(data) })),
    [signer],
    { commitment: "confirmed" },
  );

let vaultLookupTable: AddressLookupTableAccount;

async function run(duty: Duty, overrides: Partial<TickCtx> = {}) {
  const out = await runDuty(await tick({ vaultLookupTable, ...overrides }), duty);
  assert.equal(out.error, undefined, `${duty.name}: ${out.error}`);
  return out;
}

async function enablePhoenix(p: PhoenixConfig, trader: PublicKey): Promise<void> {
  const canonicalMint = new PublicKey(p.canonicalMint);
  await as(admin).methods
    .enablePhoenix(new BN(p.meta.assetId))
    .accounts({
      vault: vaultPda,
      phoenixTrader: trader,
      phoenixMarket: new PublicKey(p.market),
      perpAssetMap: new PublicKey(p.perpAssetMap),
      phoenixGlobalConfig: new PublicKey(p.globalConfig),
      canonicalMint,
      phoenixCanonicalAta: getAssociatedTokenAddressSync(canonicalMint, vaultPda, true),
      admin: admin.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      rent: SYSVAR_RENT_PUBKEY,
    })
    .rpc();
}

/**
 * Register the vault's Phoenix trader and let it post margin.
 *
 * Anyone can register a trader, but Phoenix has to grant it the right to move
 * collateral. The fork holds Phoenix's authority key, so it grants itself, with
 * the three instructions Phoenix would send.
 */
async function onboardTrader(p: PhoenixConfig, trader: PublicKey): Promise<void> {
  const phoenix = new PublicKey(p.program);
  const log = new PublicKey(p.logAuthority);
  const config = new PublicKey(p.globalConfig);
  const authority = PHOENIX_AUTHORITY.publicKey;
  const [permission] = PublicKey.findProgramAddressSync(
    [Buffer.from("permission"), authority.toBuffer(), authority.toBuffer()],
    phoenix,
  );
  const signer = { pubkey: authority, isSigner: true, isWritable: true };
  await fund(authority);

  // register_trader, with room for 128 positions
  await send(admin, phoenix, [ro(phoenix), ro(log), ro(config), { pubkey: admin.publicKey, isSigner: true, isWritable: true },
    ro(vaultPda), rw(trader), ro(SystemProgram.programId)],
    [75, 243, 224, 167, 1, 5, 51, 32, 128, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  // create_permission
  await send(PHOENIX_AUTHORITY, phoenix, [ro(phoenix), ro(log), signer, rw(permission), ro(authority), ro(authority), ro(SystemProgram.programId)],
    [190, 182, 26, 164, 156, 221, 8, 0]);
  // set_permission: trader onboarding, expiring in 2100
  await send(PHOENIX_AUTHORITY, phoenix, [ro(phoenix), ro(log), rw(permission), signer, ro(authority)],
    [70, 126, 41, 194, 245, 189, 128, 8, 16, 0, 0, 0, 0, 0, 0, 0, 1, 0, 87, 134, 244, 0, 0, 0, 0, 1, 255, 0, 0, 0, 0, 0, 0, 0]);
  // onboard_trader_delegated: switch on all six capabilities
  await send(PHOENIX_AUTHORITY, phoenix, [ro(phoenix), ro(log), ro(config), signer, rw(permission), rw(trader), ...p.arenaAccounts.map(rw)],
    [207, 170, 17, 21, 53, 35, 88, 151, 6, 0, 0, 0, 0, 1, 1, 1, 3, 1, 2, 1, 4, 1, 5, 1]);
}

describe("the hedge", () => {
  let phoenix: PhoenixConfig;
  let trader: PublicKey;
  let holder: Holder;
  const short = async () => -(await readTraderPosition(conn, trader, phoenix.meta.assetId))!.baseLots;

  before(async () => {
    phoenix = await loadPhoenixConfig();
    trader = traderPda(vaultPda, new PublicKey(phoenix.program));
    await enablePhoenix(phoenix, trader);
    await onboardTrader(phoenix, trader);
    await as(admin).methods
      .enableLending()
      .accounts({
        vault: vaultPda,
        kaminoUsdcReserve: KAMINO_USDC.reserve,
        kaminoCollateralMint: KAMINO_USDC.collateralMint,
        vaultLendCollateralAta: getAssociatedTokenAddressSync(KAMINO_USDC.collateralMint, vaultPda, true),
        admin: admin.publicKey,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        rent: SYSVAR_RENT_PUBKEY,
      })
      .rpc();

    const fixed = vaultStaticAccounts({
      vault: await vault(), vaultUsdcAta: vaultUsdc, vaultJitosolAta: vaultJitosol, phoenix, kamino: KAMINO_USDC,
    });
    const table = await extendVaultLookupTable(conn, admin, fixed);
    vaultLookupTable = await loadVaultLookupTable(conn, table.toBase58());

    await deposit(await newHolder(usd(200)), usd(200));
  });

  it("refuses margin while there is no position to defend", async () => {
    const ix = await as(keeper).methods
      .addMargin(new BN(1_000_000), 0)
      .accounts({
        vault: vaultPda, vaultUsdcAccount: vaultUsdc,
        vaultCanonicalAccount: getAssociatedTokenAddressSync(new PublicKey(phoenix.canonicalMint), vaultPda, true),
        emberProgram: new PublicKey(phoenix.emberProgram), emberState: new PublicKey(phoenix.emberState),
        emberVault: new PublicKey(phoenix.emberVault), canonicalMint: new PublicKey(phoenix.canonicalMint), usdcMint,
        phoenixProgram: new PublicKey(phoenix.program), phoenixLogAuthority: new PublicKey(phoenix.logAuthority),
        phoenixGlobalConfig: new PublicKey(phoenix.globalConfig), phoenixTrader: trader,
        globalVault: new PublicKey(phoenix.globalVault), phoenixMarket: new PublicKey(phoenix.market),
        splineCollection: new PublicKey(phoenix.splineCollection), keeper: keeper.publicKey, tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();
    await assert.rejects(() => simulate(conn, keeper, [ix]), /PositionNotOpen|simulation failed/);
  });

  it("leaves idle USDC alone when a hedge is about to open", async () => {
    await run(oracleRefreshDuty);
    for (let i = 0; i < 3; i++) await run(settleDuty); // seeds the funding average
    assert.ok((await vault()).fundingAprSmoothedBps > 0);
    await run(kaminoIdleDuty);
    assert.equal((await vault()).usdcLentKamino, 0n);
  });

  it("opens: buys jitoSOL and shorts the same SOL on Phoenix", async () => {
    await run(regimeDuty);
    const v = await vault();
    assert.equal(v.mode, "Normal");
    assert.ok((await balance(vaultJitosol)) > 0n);

    const position = (await readTraderPosition(conn, trader, phoenix.meta.assetId))!;
    assert.ok(position.baseLots < 0n, "a short");
    assert.equal(position.baseLots, v.positionBaseAmount, "the vault recorded the fill, not the request");

    const sol = await readFeed(conn, v.solOracle, SOL_USD_FEED_ID, await chainNow());
    const equity = perpEquityUsdc(position, sol.price1e8, phoenix.meta.baseLotsDecimals);
    const pnlBps = Number(((equity - position.quoteCollateralUsdc) * 10_000n) / position.quoteEntryUsdc);
    assert.ok(Math.abs(pnlBps) < 100, `a fresh fill is ${pnlBps} bps from the mark`);
  });

  it("lends the rest of the buffer once the hedge is on", async () => {
    await run(kaminoIdleDuty);
    assert.ok((await vault()).usdcLentKamino > 0n);
  });

  it("attests a NAV the program accepts", async () => {
    const before = await vault();
    const out = await run(attestNavDuty);
    const after = await vault();
    assert.equal(out.sent, 1);
    assert.ok(after.lastNavAttestTs > before.lastNavAttestTs);
    assert.ok(after.sharePrice1e9 > 950_000_000n && after.sharePrice1e9 < 1_050_000_000n);
  });

  it("resizes the short when the jitoSOL leg grows", async () => {
    const before = await short();
    const extra = 100_000_000n; // 0.1 jitoSOL, as staking would add over time
    await transfer(conn, admin, getAssociatedTokenAddressSync(jitosolMint, admin.publicKey), vaultJitosol, admin, extra);
    await run(rebalanceDuty);
    const grown = Number((await short()) - before) / 100; // a lot is 0.01 SOL
    assert.ok(grown > 0.12 && grown < 0.15, `0.1 jitoSOL is about 0.13 SOL; the short grew ${grown}`);
    assert.equal((await run(rebalanceDuty)).sent, 0, "back inside the band");
  });

  it("puts a new deposit to work without closing first", async () => {
    const before = await vault();
    holder = await newHolder(usd(500));
    await deposit(holder, usd(500));
    await run(regimeDuty);
    const after = await vault();
    assert.ok(after.positionBaseAmount < before.positionBaseAmount, "the short grew");
    assert.ok(after.usdcMarginPosted > before.usdcMarginPosted);
    assert.equal(after.lastModeChangeTs, before.lastModeChangeTs);
  });

  it("closes part of both legs to pay a withdrawal it cannot otherwise fund, after waiting", async () => {
    await requestWithdrawal(holder, usd(450));
    await run(kaminoIdleDuty); // brings back everything lent
    assert.equal((await run(queueUnwindDuty)).sent, 0, "the first sighting only starts the clock");

    const [lots, jitosol] = [await short(), await balance(vaultJitosol)];
    const later = (await chainNow()) + 16 * 60;
    assert.equal((await run(queueUnwindDuty, { nowSec: later })).sent, 1);

    const kept = (after: bigint, before: bigint) => Number(after) / Number(before);
    const [shortKept, spotKept] = [kept(await short(), lots), kept(await balance(vaultJitosol), jitosol)];
    assert.ok(shortKept < 0.9 && Math.abs(shortKept - spotKept) < 0.01, `short ${shortKept}, jitoSOL ${spotKept}`);
  });

  it("closes: buys the short back and returns to USDC", async () => {
    // The funding average takes days to cross the exit line, so this calls the
    // planner the regime duty would.
    await run({ name: "close", writes: true, enabled: () => true, plan: (ctx) => planClose(ctx, phoenix) });
    const v = await vault();
    assert.equal(v.mode, "Idle");
    assert.equal(v.positionBaseAmount, 0n);
    assert.equal((await readTraderPosition(conn, trader, phoenix.meta.assetId))!.baseLots, 0n);
    assert.ok(v.sharePrice1e9 > 970_000_000n, `the round trip cost ${(1 - Number(v.sharePrice1e9) / 1e9) * 1e4} bps`);
  });

  it("pays the withdrawal that was waiting", async () => {
    await run(settleDuty);
    const before = await balance(holder.usdc);
    assert.equal((await run(queueDrainDuty)).sent, 1);
    const paid = (await balance(holder.usdc)) - before;
    assert.ok(paid > usd(435) && paid < usd(460), `paid ${Number(paid) / 1e6} for 450 shares`);
  });
});
