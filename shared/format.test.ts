import assert from "node:assert/strict";
import test from "node:test";
import { compact, usd, usdWithCents } from "./format.ts";

test("the breakdown's total keeps its cents, as Paseo's usage card does", () => {
  assert.deepEqual([0, 9.5, 12.344, 1234.5].map(usdWithCents), ["$0.00", "$9.50", "$12.34", "$1,234.50"]);
  assert.deepEqual([12.344, 1234.5].map(usd), ["$12", "$1.2K"], "rows stay short");
});

test("token counts are written as Paseo writes them", () => {
  assert.deepEqual(
    [0, 0.4, 999.6, 1_000, 58_300, 999_960, 2_500_000, 3_100_000_000].map(compact),
    ["0", "0", "1K", "1K", "58.3K", "1M", "2.5M", "3.1B"],
  );
});
