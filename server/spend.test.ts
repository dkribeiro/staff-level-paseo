import assert from "node:assert/strict";
import test from "node:test";

import { periodStart } from "./period.ts";

test("uses an exact rolling report window", () => {
  const now = Date.UTC(2026, 9, 23, 19);
  assert.equal(periodStart(7, now), Date.UTC(2026, 9, 16, 19));
  assert.equal(periodStart(0, now), 0);
});
