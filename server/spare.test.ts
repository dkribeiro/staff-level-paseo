import assert from "node:assert/strict";
import test from "node:test";
import type { UsageProvider } from "../shared/usage.ts";
import { reading } from "./fixtures/daemon.ts";
import { claude, openCodeGo } from "./fixtures/reports.ts";
import { spareCapacity, spareText } from "./spare.ts";

const now = Date.parse("2026-12-25T14:40:00.000Z");

/** Every account has spent $10 in any period, and a front costs $2 at $1 an hour. */
const spend = {
  frontRate: async () => ({ usdPerHour: 1, usdPerFront: 2, fronts: 3 }),
  costByAccount: async () => new Map([["claude", 10], ["opencode-go", 10]]),
};

function capacity(...providers: UsageProvider[]) {
  return spareCapacity({ fetchedAt: "2026-12-25T14:40:00.000Z", providers }, spend, now);
}

test("only account-wide windows with a known length give an estimate", async () => {
  const { accounts } = await capacity(reading(claude, { weekly_model_fable: { usedPct: 90 } }));
  assert.equal(accounts[0].account, "claude");
  assert.deepEqual(accounts[0].windows.map(({ window }) => window), ["five_hour", "weekly"]);
  for (const room of accounts[0].windows) assert.equal(typeof room.fronts, "number");
  assert.equal(accounts[0].fronts, Math.min(...accounts[0].windows.map(({ fronts }) => fronts ?? Infinity)));
});

test("OpenCode Go's rolling window has no known length, so its room is unknown", async () => {
  const spare = await capacity(reading(claude), reading(openCodeGo));
  const go = spare.accounts[1];
  assert.equal(go.account, "opencode-go");
  assert.equal(go.fronts, null);
  assert.ok(!go.windows.some(({ window }) => window === "rolling"));
  assert.match(spareText(spare), /opencode-go: room unknown/);
  assert.match(spareText(spare), /^Dollar amounts are API-equivalent, not a bill\./);
  assert.equal(spare.dollarAmounts, "API-equivalent, not a bill", "agents can get the data without the text");
});

test("a source with two logins gets no estimate, because spend cannot be split between them", async () => {
  const spare = await capacity(reading(claude), reading(claude, { five_hour: { usedPct: 80 } }));
  assert.deepEqual(spare.accounts, [
    { account: "claude", fronts: null, windows: [] },
    { account: "claude", fronts: null, windows: [] },
  ]);
  assert.match(spareText(spare), /claude: room unknown\.$/m);
});

test("a window that resets within 15 minutes is said to count from the next one", async () => {
  const session = async (resetsAt: string) =>
    spareText(await capacity(reading(claude, { five_hour: { usedPct: 95, resetsAt } })));
  assert.match(await session("2026-12-25T14:54:00.000Z"), /five_hour, counted from the next window as this one resets within 15 minutes: 0% used, /);
  assert.match(await session("2026-12-25T15:00:00.000Z"), /five_hour 95% used, /);
});
