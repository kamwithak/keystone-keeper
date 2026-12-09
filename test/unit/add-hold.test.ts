/**
 * The lending hold for an add-to-position must not outlive a decline.
 *
 * While hedged, `kamino-idle` leaves new deposits unlent so `regime` can add
 * them to the position. If the add is declined for a reason that persists —
 * venue capacity or `max_position_base_lots` used up — holding forever would
 * leave those deposits earning nothing instead of the lending rate.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { KeeperState } from "../../src/lib/state.js";

const fresh = () => KeeperState.load(path.join(mkdtempSync(path.join(tmpdir(), "ks-add-")), "state.json"));

describe("add-to-position lending hold", () => {
  it("holds by default — nothing has been declined", () => {
    assert.equal(fresh().addDeclinedRecently(1_000), false);
  });

  it("releases for an hour after a decline", () => {
    const s = fresh();
    s.noteAddDeclined(1_000);
    assert.equal(s.addDeclinedRecently(1_000 + 3_599), true);
  });

  it("holds again once the hour has passed, so a recovered venue gets the add", () => {
    const s = fresh();
    s.noteAddDeclined(1_000);
    assert.equal(s.addDeclinedRecently(1_000 + 3_600), false);
  });
});
