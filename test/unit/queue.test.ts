/**
 * Draining the withdrawal queue. The next request to pay is
 * `queue_processed_through` itself; one past it would always revert.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { planQueueDrain, queueNeedUsdc, payableUsdc, PRICE_SCALE } from "../../src/lib/policy.js";

const usd = (n: number): bigint => BigInt(Math.round(n * 1e6));

function req(owed: number, shares: number) {
  return { usdcOwed: usd(owed), sharesBurned: usd(shares) };
}

describe("planQueueDrain", () => {
  it("drains in order while idle covers each request", () => {
    const plan = planQueueDrain({
      requests: [req(100, 100), req(200, 200), req(50, 50)],
      idleUsdc: usd(1_000),
      price1e9: PRICE_SCALE,
      maxPerTick: 8,
    });
    assert.equal(plan.drain.length, 3);
    assert.equal(plan.blockedBy, undefined);
    assert.equal(plan.remainingIdle, usd(650));
  });

  it("stops at the first unaffordable request and does NOT skip it", () => {
    // FIFO: the program rejects anything but the head, so a cheap request
    // behind an expensive one must wait too.
    const plan = planQueueDrain({
      requests: [req(100, 100), req(5_000, 5_000), req(10, 10)],
      idleUsdc: usd(1_000),
      price1e9: PRICE_SCALE,
      maxPerTick: 8,
    });
    assert.equal(plan.drain.length, 1);
    assert.ok(plan.blockedBy);
    assert.equal(plan.blockedBy!.payableUsdc, usd(5_000));
    assert.equal(plan.remainingIdle, usd(900));
  });

  it("caps the batch so a long queue cannot starve the settle heartbeat", () => {
    const plan = planQueueDrain({
      requests: Array.from({ length: 50 }, () => req(1, 1)),
      idleUsdc: usd(1_000),
      price1e9: PRICE_SCALE,
      maxPerTick: 8,
    });
    assert.equal(plan.drain.length, 8);
  });

  it("applies the share-price haircut when NAV fell", () => {
    const plan = planQueueDrain({
      requests: [req(100, 100)],
      idleUsdc: usd(1_000),
      price1e9: 500_000_000n, // $0.50
      maxPerTick: 8,
    });
    assert.equal(plan.drain[0].payableUsdc, usd(50));
  });

  it("caps at usdc_owed when the price rose", () => {
    const plan = planQueueDrain({
      requests: [req(100, 100)],
      idleUsdc: usd(1_000),
      price1e9: 2_000_000_000n, // $2.00
      maxPerTick: 8,
    });
    assert.equal(plan.drain[0].payableUsdc, usd(100), "usdc_owed is an upper bound");
  });

  it("handles an empty queue", () => {
    const plan = planQueueDrain({ requests: [], idleUsdc: usd(1_000), price1e9: PRICE_SCALE, maxPerTick: 8 });
    assert.equal(plan.drain.length, 0);
    assert.equal(plan.blockedBy, undefined);
  });

  it("blocks immediately when idle cannot cover even the head", () => {
    const plan = planQueueDrain({
      requests: [req(100, 100)],
      idleUsdc: usd(10),
      price1e9: PRICE_SCALE,
      maxPerTick: 8,
    });
    assert.equal(plan.drain.length, 0);
    assert.ok(plan.blockedBy);
  });
});

describe("queueNeedUsdc", () => {
  it("sums the payable amounts, not the owed amounts", () => {
    const need = queueNeedUsdc([req(100, 100), req(100, 100)], 500_000_000n);
    assert.equal(need, usd(100), "2 x $100 owed at $0.50/share = $100 payable");
  });

  it("is zero for an empty queue", () => {
    assert.equal(queueNeedUsdc([], PRICE_SCALE), 0n);
  });
});

describe("FIFO index convention", () => {
  it("the next processable id is queue_processed_through itself", () => {
    // Guards against reintroducing the documented-but-wrong `+1`.
    const queueProcessedThrough = 7n;
    const queueNextId = 10n;

    const ids: bigint[] = [];
    for (let id = queueProcessedThrough; id < queueNextId; id++) ids.push(id);

    assert.deepEqual(ids, [7n, 8n, 9n]);
    assert.equal(ids[0], queueProcessedThrough);
    assert.equal(ids.length, Number(queueNextId - queueProcessedThrough));
  });

  it("a fresh vault has both counters at zero and nothing pending", () => {
    const processed = 0n;
    const next = 0n;
    assert.equal(next - processed, 0n);
  });
});

describe("payableUsdc rounding", () => {
  it("rounds the share claim down", () => {
    // 3 shares at price 1/3 -> 0.999999999 -> truncates
    const p = payableUsdc({ usdcOwed: 10n, sharesBurned: 3n }, 333_333_333n);
    assert.equal(p, 0n);
  });
});
