/**
 * The jitoSOL:SOL ratio on a failed read is NaN, which every caller skips.
 *
 * A 1.0 would be worse than nothing. Taken as the first sample after a restart, it
 * would make every real reading look like an impossible staking rate, and the
 * keeper would never measure one again.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Connection } from "@solana/web3.js";

import { getJitosolSolRatio } from "../../src/lib/stake-pool.js";
import { KeeperState } from "../../src/lib/state.js";
import { STAKE_SAMPLE_MIN_SEC } from "../../src/lib/policy.js";

const freshState = () =>
  KeeperState.load(path.join(mkdtempSync(path.join(tmpdir(), "ks-state-")), "state.json"));

describe("jitoSOL:SOL ratio on a failed read", () => {
  it("is NaN, not a 1:1 stand-in", async () => {
    // Nothing listens on port 1, so the pool read fails.
    const ratio = await getJitosolSolRatio(new Connection("http://127.0.0.1:1"));
    assert.ok(Number.isNaN(ratio), `expected NaN, got ${ratio}`);
  });

  it("never becomes the drift baseline, so the first real reading does", () => {
    const s = freshState();
    const t0 = 1_800_000_000;
    s.noteStakeRatio(NaN, t0);
    s.noteStakeRatio(1.27, t0 + 60);
    // Grow the index at the pool's 4.94% over one sample window. The point is
    // that a rate RESOLVES, which it never can with 1.0 as the base.
    const apy = s.noteStakeRatio(1.27 * (1 + 0.0494 * (STAKE_SAMPLE_MIN_SEC / 31_536_000)), t0 + 60 + STAKE_SAMPLE_MIN_SEC);
    assert.ok(apy !== undefined && apy > 0.03 && apy < 0.07, `expected ~4.9%, got ${apy}`);
  });

  it("a 1:1 baseline is the failure this replaces", () => {
    const s = freshState();
    const t0 = 1_800_000_000;
    s.noteStakeRatio(1.0, t0);
    const apy = s.noteStakeRatio(1.27, t0 + STAKE_SAMPLE_MIN_SEC);
    assert.equal(apy, undefined, "1.0 → 1.27 must be rejected as implausible, which is why 1.0 must never be sampled");
  });
});
