import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { PaseoAgent } from "@getpaseo/client";
import type { UsageProvider } from "../shared/usage.ts";
import { agentSnapshot, reading } from "./fixtures/daemon.ts";
import { antigravity, claude, kimi, minimax, openCodeGo } from "./fixtures/reports.ts";
import { PaceSignals, shortestWindow } from "./pace.ts";
import type { AgentPace } from "./spend.ts";

function signals(t: TestContext, { own, host, running = [], pace = null }: {
  own: () => Promise<UsageProvider[]>;
  host: UsageProvider[];
  running?: PaseoAgent[];
  pace?: AgentPace | null;
}): PaceSignals {
  t.mock.timers.enable({ apis: ["Date"], now });
  return new PaceSignals({
    usage: async () => ({ fetchedAt: "2026-12-25T14:40:00.000Z", providers: host }),
    ownUsage: own,
    running: async () => running,
    agent: async (id: string) => agentSnapshot(id),
  }, { agentPace: async () => pace });
}

const now = Date.parse("2026-12-25T14:40:00.000Z");

test("the shortest window goes by its length, or by the time to its reset when it has none", () => {
  assert.equal(shortestWindow(reading(openCodeGo).windows, now)?.id, "rolling");
  const weeklyResetsFirst = reading(claude, { weekly: { resetsAt: "2026-12-25T15:00:00.000Z" } });
  assert.equal(shortestWindow(weeklyResetsFirst.windows, now)?.id, "five_hour");
  assert.equal(shortestWindow(reading(kimi).windows, now)?.id, "coding_limit_300_time_unit_minute");
});

test("a window with neither a length nor a reset comes last", () => {
  const unknown = reading(openCodeGo, { rolling: { resetsAt: null } });
  assert.equal(shortestWindow(unknown.windows, now)?.id, "weekly");
  assert.equal(shortestWindow(unknown.windows.slice(0, 1), now)?.id, "rolling");
  assert.equal(shortestWindow([], now), undefined);
});

test("account-wide windows are preferred to scoped ones", () => {
  // Antigravity's 5-hour windows cover one model group each; only its weekly ones are account-wide.
  assert.equal(shortestWindow(reading(antigravity).windows, now)?.id, "gemini-weekly");
  assert.equal(shortestWindow(reading(minimax).windows, now)?.id, "interval_MiniMax-M2.7");
});

test("shows the agent's own quota and the others by their shortest window", async (t) => {
  const pace = signals(t, {
    own: async () => [reading(claude)],
    host: [reading(claude), reading(openCodeGo)],
    running: [agentSnapshot("a"), agentSnapshot("b"), agentSnapshot("c", { provider: "opencode" })],
  });
  const text = await pace.read("a", false);
  assert.match(text, /^Your quota, Claude: session 34% used/m);
  assert.match(text, /^Other quotas: OpenCode Go \(rolling 0% used, resets in 200m\)\.$/m);
  assert.match(text, /^Running agents: claude 2 · opencode 1\.$/m);
  assert.doesNotMatch(text, /account|router/i);
});

test("an unknown own quota takes one line", async (t) => {
  const failing = signals(t, { own: async () => { throw new Error("offline"); }, host: [reading(openCodeGo)] });
  const text = await failing.read("a", true);
  assert.equal(text.match(/^Your quota is unknown.*$/gm)?.length, 1);
  assert.match(text, /^OpenCode Go: rolling/m);
  assert.doesNotMatch(text, /account|router/i);
});

test("a second login of the agent's own source is still listed", async (t) => {
  const pace = signals(t, {
    own: async () => [reading(claude)],
    host: [reading(claude), reading(claude, { five_hour: { usedPct: 5 } })],
  });
  assert.match(await pace.read("a", false), /^Other quotas: Claude \(session 34% used.*Claude \(session 5% used/m);
});

test("a price is named as an API equivalent and not as money spent", async (t) => {
  const tokens = (costUsd: number) => ({
    input: 1_000_000, output: 500_000, cacheRead: 97_100_000, cacheWrite: 6_100_000, calls: 655, costUsd, unpricedCalls: 0,
  });
  const text = await signals(t, {
    own: async () => [reading(claude)],
    host: [reading(claude)],
    pace: {
      own: tokens(66.07),
      tree: tokens(70),
      descendants: 3,
      burn: { m5: tokens(1), m15: tokens(2), m60: tokens(3) },
      context: { growthPerCall: null, callsSinceCompaction: 0, lastCompactionAt: null },
      recordedThrough: now,
    },
  }).read("a", false);
  assert.match(text, /^Token usage through .*: you 7\.6M tokens, 97\.1M cache reads, 655 calls\. API-equivalent, not a bill: you \$66\.07; with 3 subagents \$70\.00\.$/m);
  assert.match(text, /^Burn, API-equivalent: 5m \$1\.00 · 15m \$2\.00 · 60m \$3\.00\.$/m);
  assert.doesNotMatch(text, /spend|spent/i);
});
