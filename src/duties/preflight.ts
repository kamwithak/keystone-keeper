/**
 * Health gates. Sends nothing; its job is to stop the tick before it does damage,
 * or before it spends fees on transactions that will revert.
 */

import { LAMPORTS_PER_SOL } from "@solana/web3.js";
import type { Action, Duty, TickCtx } from "../lib/duty.js";
import { alert, resolveAlert } from "../lib/alert.js";
import { gauge, log } from "../lib/obs.js";

/** Thrown to abort the tick; `critical` makes the runner propagate it. */
export class PreflightFailure extends Error {}

export const preflightDuty: Duty = {
  name: "preflight",
  critical: true,
  writes: false,

  enabled: () => true,

  async plan(ctx: TickCtx): Promise<Action[]> {
    const v = ctx.vault;
    const me = ctx.keeper.publicKey;

    // 1. Keeper identity. Also catches the on-chain keeper freeze
    //    (authorized_keeper = Pubkey::default()).
    if (!v.authorizedKeeper.equals(me)) {
      await alert({
        key: "keeper-not-authorized",
        severity: "page",
        message: "keeper key is not vault.authorized_keeper — every keeper-gated ix will revert",
        fields: { keeper: me.toBase58(), onchain: v.authorizedKeeper.toBase58() },
      });
      throw new PreflightFailure("keeper is not the authorized keeper");
    }
    await resolveAlert("keeper-not-authorized");

    // 2. Hot/cold separation. This key signs every tick, so it lives in this
    //    process's environment, while the admin key is meant to stay offline. If
    //    they were the same key, reaching this container would mean holding vault
    //    admin. The program refuses to create that state; this is a second check.
    if (v.admin.equals(me)) {
      await alert({
        key: "keeper-is-admin",
        severity: "page",
        message: "keeper key IS vault.admin — a hot key holds cold-key authority; refusing to start",
        fields: { key: me.toBase58() },
      });
      throw new PreflightFailure("keeper key is also the vault admin");
    }
    await resolveAlert("keeper-is-admin");

    // 3. Fee balance. A keeper that cannot pay is down.
    const lamports = await ctx.conn.getBalance(me, "confirmed");
    const sol = lamports / LAMPORTS_PER_SOL;
    gauge("ksusd_keeper_sol_balance", sol);
    if (sol < ctx.env.minSol) {
      await alert({
        key: "keeper-out-of-sol",
        severity: "page",
        message: `keeper SOL balance ${sol.toFixed(4)} is below the floor — cranking will stop`,
        fields: { balance_sol: sol, floor_sol: ctx.env.minSol, keeper: me.toBase58() },
      });
      throw new PreflightFailure("keeper below SOL floor");
    }
    if (sol < ctx.env.minSol * 2) {
      await alert({
        key: "keeper-low-sol",
        severity: "warn",
        message: `keeper SOL balance ${sol.toFixed(4)} is getting low`,
        fields: { balance_sol: sol, floor_sol: ctx.env.minSol },
      });
    } else {
      await resolveAlert("keeper-low-sol");
    }

    // 4. Wind-down is terminal. Only claim_wind_down should run; strategy and
    //    lending cranks here would fight the unwind.
    if (v.mode === "WindDown") {
      await alert({
        key: "vault-winddown",
        severity: "page",
        message: "vault is in WindDown — the keeper is stopping; process claims manually",
      });
      throw new PreflightFailure("vault is winding down");
    }

    if (v.mode === "Unknown") {
      throw new PreflightFailure("could not decode vault.position_mode — IDL/program mismatch?");
    }

    // 5. Lending must be enabled before any Kamino duty can plan. Kamino does not
    // exist on devnet, so there it is the permanent state rather than a warning.
    if (!v.kaminoLendingInitialized) {
      log[ctx.network === "mainnet" ? "warn" : "debug"]("kamino lending is not initialized — lend/unlend/harvest duties will no-op", {
        hint: "the admin has to run enable_lending",
      });
    }

    gauge("ksusd_nav_usdc", Number(v.cachedNavUsdc) / 1e6);
    gauge("ksusd_share_price_1e9", Number(v.sharePrice1e9));
    gauge("ksusd_nav_age_seconds", v.navAgeSeconds);
    gauge("ksusd_queue_pending_count", Number(v.pendingQueueCount));
    gauge("ksusd_lent_basis_usdc", Number(v.usdcLentKamino) / 1e6);
    gauge("ksusd_paused", v.paused ? 1 : 0);

    return [];
  },
};
