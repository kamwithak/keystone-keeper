/**
 * The keeper's copy of the arithmetic in the program's `state/vault.rs`.
 *
 * The keeper decides how much to lend from the same buffer target the program
 * enforces, so a difference is either a reverted transaction or money left idle.
 * The reference functions below are written from the Rust separately, so the
 * random-state test compares two versions of the rule, not one with itself.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  effectiveNav,
  grossEffectiveNav,
  instantBufferTarget,
  liquidityBufferTarget,
  sharePrice1e9,
  spendableIdleUsdc,
} from "../../src/lib/vault.js";
import { PRICE_SCALE, payableUsdc } from "../../src/lib/policy.js";

const MAX_U64 = (1n << 64n) - 1n;

/** Independent transcription of the Rust, used as the oracle. */
function refGross(nav: bigint, queue: bigint): bigint {
  let x = nav - queue;
  if (x < 0n) x = 0n;
  return x;
}

function refEffective(nav: bigint, queue: bigint, fees: bigint): bigint {
  let x = refGross(nav, queue) - fees;
  if (x < 0n) x = 0n;
  return x;
}

function refPrice(nav: bigint, shares: bigint): bigint {
  if (shares === 0n) return 1_000_000_000n;
  const perShare = (nav * 1_000_000_000n) / (shares < 1n ? 1n : shares);
  return perShare > MAX_U64 ? MAX_U64 : perShare;
}

/**
 * Rust `Vault::spendable_idle_usdc`, transliterated line for line.
 *
 *   by_instant = idle .- instant_buffer_target()
 *   by_total   = min(idle, (idle + usdc_lent_kamino) .- liquidity_buffer_target())
 *   spendable  = min(by_instant, by_total)
 */
function refSpendable(
  idle: bigint,
  instantTarget: bigint,
  liquidityTarget: bigint,
  lent: bigint,
): bigint {
  const byInstant = idle > instantTarget ? idle - instantTarget : 0n;
  const total = idle + lent;
  const byTotalRaw = total > liquidityTarget ? total - liquidityTarget : 0n;
  const byTotal = byTotalRaw < idle ? byTotalRaw : idle;
  return byInstant < byTotal ? byInstant : byTotal;
}

function refBuffer(effNav: bigint, bps: bigint): bigint {
  const t = (effNav * bps) / 10_000n;
  return t > MAX_U64 ? MAX_U64 : t;
}

/** Deterministic PRNG so a failure is reproducible. */
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe("vault math — saturating behaviour", () => {
  it("gross NAV clamps at zero when the queue exceeds NAV", () => {
    assert.equal(grossEffectiveNav(100n, 500n), 0n);
  });

  it("effective NAV clamps at zero when fees exceed gross", () => {
    assert.equal(effectiveNav(1_000n, 0n, 5_000n), 0n);
  });

  it("subtracts in the Rust's order (queue, then fees)", () => {
    assert.equal(grossEffectiveNav(1_000n, 300n), 700n);
    assert.equal(effectiveNav(1_000n, 300n, 100n), 600n);
  });
});

describe("share price", () => {
  it("is exactly 1.000000000 for an empty vault", () => {
    assert.equal(sharePrice1e9(0n, 0n), PRICE_SCALE);
    assert.equal(sharePrice1e9(123_456n, 0n), PRICE_SCALE, "zero shares short-circuits before NAV is read");
  });

  it("is $1 for a 1:1 first deposit (6dp USDC vs 6dp shares)", () => {
    assert.equal(sharePrice1e9(100_000_000n, 100_000_000n), PRICE_SCALE);
  });

  it("rounds down, favouring the vault over the exiting holder", () => {
    // 10 USDC over 3 shares -> 3.333... truncated
    assert.equal(sharePrice1e9(10n, 3n), 3_333_333_333n);
  });

  it("goes to zero NAV without dividing by zero", () => {
    assert.equal(sharePrice1e9(0n, 1_000_000n), 0n);
  });
});

describe("liquidity buffer target", () => {
  it("computes bps of EFFECTIVE nav, not cached nav", () => {
    // Measured on cached NAV instead, the buffer would come out too large.
    const cached = 10_000n;
    const eff = effectiveNav(cached, 1_000n, 500n);
    assert.equal(eff, 8_500n);
    assert.equal(liquidityBufferTarget(eff, 1_000n), 850n);
    assert.notEqual(liquidityBufferTarget(eff, 1_000n), liquidityBufferTarget(cached, 1_000n));
  });

  it("is zero when the buffer is disabled", () => {
    assert.equal(liquidityBufferTarget(1_000_000n, 0n), 0n);
  });

  it("equals NAV at 100%", () => {
    assert.equal(liquidityBufferTarget(1_000_000n, 10_000n), 1_000_000n);
  });
});

describe("payable haircut", () => {
  it("pays the full owed amount when the price held", () => {
    const req = { usdcOwed: 100_000_000n, sharesBurned: 100_000_000n };
    assert.equal(payableUsdc(req, PRICE_SCALE), 100_000_000n);
  });

  it("haircuts when the share price fell after the request", () => {
    const req = { usdcOwed: 100_000_000n, sharesBurned: 100_000_000n };
    assert.equal(payableUsdc(req, 900_000_000n), 90_000_000n);
  });

  it("never pays MORE than owed when the price rose (owed is an upper bound)", () => {
    const req = { usdcOwed: 100_000_000n, sharesBurned: 100_000_000n };
    assert.equal(payableUsdc(req, 1_500_000_000n), 100_000_000n);
  });
});

describe("property: TS mirror matches the Rust formulas", () => {
  it("agrees over 20k random vault states", () => {
    const rng = makeRng(0xC0FFEE);
    const pick = (max: bigint): bigint => BigInt(Math.floor(rng() * Number(max)));

    for (let i = 0; i < 20_000; i++) {
      // Mix realistic magnitudes with degenerate ones (zeros, over-subtraction).
      const scale = [0n, 1n, 1_000_000n, 1_000_000_000_000n, MAX_U64 / 4n][Math.floor(rng() * 5)];
      const cachedNav = pick(scale + 1n);
      const queue = pick(scale + 1n);
      const fees = pick(scale + 1n);
      const shares = rng() < 0.1 ? 0n : pick(scale + 1n);
      const bufferBps = BigInt(Math.floor(rng() * 10_001));
      const instantBps = BigInt(Math.floor(rng() * 10_001));
      const idle = pick(scale + 1n);
      const lent = pick(scale + 1n);

      const gross = grossEffectiveNav(cachedNav, queue);
      const eff = effectiveNav(cachedNav, queue, fees);
      const price = sharePrice1e9(eff, shares);
      const buffer = liquidityBufferTarget(eff, bufferBps);

      const ctx = JSON.stringify({
        i,
        cachedNav: `${cachedNav}`,
        queue: `${queue}`,
        fees: `${fees}`,
        shares: `${shares}`,
        bufferBps: `${bufferBps}`,
      });

      assert.equal(gross, refGross(cachedNav, queue), `gross mismatch ${ctx}`);
      assert.equal(eff, refEffective(cachedNav, queue, fees), `effective mismatch ${ctx}`);
      assert.equal(price, refPrice(eff, shares), `price mismatch ${ctx}`);
      assert.equal(buffer, refBuffer(eff, bufferBps), `buffer mismatch ${ctx}`);

      // `spendable_idle_usdc` — the rule `open_position` gates deployment on.
      const instantTarget = instantBufferTarget(eff, instantBps, bufferBps);
      const spendable = spendableIdleUsdc({
        idleUsdc: idle,
        instantBufferTarget: instantTarget,
        liquidityBufferTarget: buffer,
        usdcLentKamino: lent,
      });
      assert.equal(
        spendable,
        refSpendable(idle, instantTarget, buffer, lent),
        `spendable mismatch ${ctx} idle=${idle} lent=${lent} instantBps=${instantBps}`,
      );
      // It may never hand out more than is actually sitting in the ATA.
      assert.ok(spendable <= idle, `spendable exceeded idle ${ctx}`);

      // Invariants the program relies on.
      assert.ok(eff <= gross, `effective must never exceed gross ${ctx}`);
      assert.ok(buffer <= eff, `buffer target must never exceed effective NAV ${ctx}`);
    }
  });

  // `Vault::instant_buffer_target` reads instant_buffer_bps == 0 as "no separate
  // instant tranche — use the whole liquidity buffer", NOT as zero. The sweep
  // above cannot catch a mistake here: it computes its own expected value from
  // the same expression it is checking, so it compared TS against TS. A keeper
  // that mirrored it as a plain multiply planned a lend of every idle dollar and
  // took LendingBreachesBuffer on a real vault.
  it("reads instant_buffer_bps = 0 as the whole liquidity buffer", () => {
    const eff = 60_000_000n; // $60
    assert.equal(
      instantBufferTarget(eff, 0n, 1_000n),
      liquidityBufferTarget(eff, 1_000n),
      "zero instant bps must fall back to the liquidity buffer, not to zero",
    );
    assert.notEqual(instantBufferTarget(eff, 0n, 1_000n), 0n);

    // A set value is used as-is, and is not widened to the liquidity buffer.
    assert.equal(instantBufferTarget(eff, 200n, 1_000n), liquidityBufferTarget(eff, 200n));

    // Both zero is still zero — there is no buffer to fall back to.
    assert.equal(instantBufferTarget(eff, 0n, 0n), 0n);
  });
});
