import assert from "node:assert/strict";
import test from "node:test";
import type { UsageProvider, UsageWindow } from "../shared/usage.ts";
import { claude, codex, openCodeGo, quotaReports } from "./fixtures/reports.ts";
import { deliveryFor, earlyPause, exhaustedReset, planResume, retryDelayHours, windowCounts } from "./guard-rules.ts";
import { toUsageProvider, type ReportEntry } from "./native-usage.ts";

const now = Date.parse("2026-12-25T14:00:00.000Z");
const rule = { thresholdPct: 85, longestEarlyPauseHours: 6 };
const inHours = (hours: number) => new Date(now + hours * 3_600_000).toISOString();

/** A fixture report with some of its windows changed, keyed by window id. */
function reading(entry: ReportEntry, changes: Record<string, Partial<UsageWindow>>): UsageProvider {
  const provider = toUsageProvider(entry);
  return { ...provider, windows: provider.windows.map((window) => ({ ...window, ...changes[window.id] })) };
}

function windowOf(provider: UsageProvider, id: string): UsageWindow {
  const window = provider.windows.find((candidate) => candidate.id === id);
  assert.ok(window);
  return window;
}

test("a scoped window counts only for a model that names its scope", () => {
  const provider = toUsageProvider(claude);
  const scoped = windowOf(provider, "weekly_model_fable");
  const accountWide = windowOf(provider, "weekly");
  assert.equal(windowCounts(scoped, "claude-fable-5-2"), true);
  assert.equal(windowCounts(scoped, "claude-opus-5-6"), false);
  assert.equal(windowCounts(scoped, null), false);
  for (const model of ["claude-fable-5-2", "claude-opus-5-6", null]) assert.equal(windowCounts(accountWide, model), true);
});

test("scope matching ignores case and punctuation, and an empty scope matches nothing", () => {
  const scoped = windowOf(toUsageProvider(claude), "weekly_model_fable");
  assert.equal(windowCounts({ ...scoped, scope: "GPT-5.3-Codex-Spark" }, "openai/gpt-5.3-codex-spark"), true);
  assert.equal(windowCounts({ ...scoped, scope: " - " }, "claude-fable-5-2"), false);
  assert.equal(windowCounts({ ...scoped, scope: null }, "claude-fable-5-2"), false);
});

test("pauses early from the threshold up", () => {
  const at = (usedPct: number) => earlyPause([reading(claude, { five_hour: { usedPct } })], "claude-opus-5-6", rule, now);
  assert.equal(at(84), null);
  const pause = at(85);
  assert.equal(pause?.reportId, "claude");
  assert.equal(pause?.window.id, "five_hour");
  assert.equal(pause?.resumeAfter, "2026-12-25T17:40:00.000Z");
});

test("does not pause early for a window longer than a day", () => {
  assert.equal(earlyPause([reading(claude, { weekly: { usedPct: 99 } })], "claude-opus-5-6", rule, now), null);
});

test("a window of unknown length pauses only when it resets within the longest early pause", () => {
  const rolling = (hours: number) =>
    earlyPause([reading(openCodeGo, { rolling: { usedPct: 90, resetsAt: inHours(hours) } })], null, rule, now);
  assert.equal(rolling(5)?.window.id, "rolling");
  assert.equal(rolling(7), null);
});

test("does not pause early without a reset time that is more than 15 minutes away", () => {
  const session = (resetsAt: string | null) =>
    earlyPause([reading(claude, { five_hour: { usedPct: 95, resetsAt } })], null, rule, now);
  assert.equal(session(inHours(0.25)), null);
  assert.equal(session(inHours(-1)), null);
  assert.equal(session(null), null);
  assert.notEqual(session(inHours(0.5)), null);
});

test("only a current reading pauses early: a stale, unavailable or missing one does not", () => {
  const breached = reading(claude, { five_hour: { usedPct: 95 } });
  assert.notEqual(earlyPause([breached], null, rule, now), null);
  assert.equal(earlyPause([{ ...breached, status: "stale" }], null, rule, now), null);
  assert.equal(earlyPause([{ ...breached, status: "unavailable" }], null, rule, now), null);
  assert.equal(earlyPause([], null, rule, now), null);
});

test("names the breached window with the latest reset", () => {
  const first = reading(claude, { five_hour: { usedPct: 95, resetsAt: inHours(2) } });
  const second = reading(codex, { five_hour: { usedPct: 90, resetsAt: inHours(4) } });
  const pause = earlyPause([first, second], null, rule, now);
  assert.equal(pause?.reportId, "codex");
  assert.equal(pause?.resumeAfter, inHours(4));
});

test("an early pause waits for a counting window that is used up", () => {
  const provider = reading(claude, { five_hour: { usedPct: 90 }, weekly: { usedPct: 100 } });
  const pause = earlyPause([provider], null, rule, now);
  assert.equal(pause?.window.id, "five_hour");
  assert.equal(pause?.resumeAfter, "2026-12-27T06:00:00.000Z");
});

test("a used-up scoped window holds only its own model", () => {
  const provider = reading(claude, { weekly_model_fable: { usedPct: 100 } });
  assert.equal(exhaustedReset([provider], "claude-opus-5-6", now), null);
  assert.equal(exhaustedReset([provider], "claude-fable-5-2", now), "2026-12-27T06:00:00.000Z");
});

test("after a real stop, a stale reading still gives the reset time", () => {
  const stale = { ...reading(claude, { weekly: { usedPct: 100 } }), status: "stale" as const };
  assert.equal(exhaustedReset([stale], null, now), "2026-12-27T06:00:00.000Z");
});

test("returns a reset weeks away unchanged, and ignores one that has passed", () => {
  const exhausted = (resetsAt: string) => exhaustedReset([reading(claude, { weekly: { usedPct: 100, resetsAt } })], null, now);
  assert.equal(exhausted("2027-01-18T05:00:00.000Z"), "2027-01-18T05:00:00.000Z");
  assert.equal(exhausted(inHours(-1)), null);
});

test("an OpenCode agent on an OpenAI model is judged by the Codex report", () => {
  const codexAt95 = reading(codex, { five_hour: { usedPct: 95 } });
  assert.equal(earlyPause([codexAt95], "openai/gpt-6-sol", rule, now)?.reportId, "codex");
});

test("every fixture can be judged", () => {
  for (const entry of quotaReports) {
    const providers = [toUsageProvider(entry)];
    assert.doesNotThrow(() => earlyPause(providers, "claude-opus-5-6", rule, now));
    assert.doesNotThrow(() => exhaustedReset(providers, "claude-opus-5-6", now));
  }
});

test("retries back off for 23 hours and then stop", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7].map(retryDelayHours), [1, 2, 4, 4, 4, 4, 4, null]);
});

test("resumes at the message time, else at the exhausted window's reset", () => {
  const lastResume = { at: new Date(now).toISOString(), retries: 3 };
  assert.deepEqual(
    planResume({ messageResetAt: inHours(2), exhaustedResetAt: inHours(5), lastResume, now }),
    { resumeAfter: inHours(2), retries: 0, resetKnown: true },
  );
  assert.deepEqual(
    planResume({ messageResetAt: inHours(-1), exhaustedResetAt: inHours(5), lastResume, now }),
    { resumeAfter: inHours(5), retries: 0, resetKnown: true },
  );
  assert.deepEqual(
    planResume({ messageResetAt: null, exhaustedResetAt: inHours(-1), lastResume: null, now }),
    { resumeAfter: inHours(1), retries: 0, resetKnown: false },
  );
});

test("with no reset time, retries grow while each stop follows the last resume closely", () => {
  const stop = (retries: number | null, minutesAfterResume = 10) => planResume({
    messageResetAt: null,
    exhaustedResetAt: null,
    lastResume: retries === null ? null : { at: new Date(now - minutesAfterResume * 60_000).toISOString(), retries },
    now,
  });
  assert.deepEqual(stop(null), { resumeAfter: inHours(1), retries: 0, resetKnown: false });
  assert.deepEqual(stop(0), { resumeAfter: inHours(2), retries: 1, resetKnown: false });
  assert.deepEqual(stop(1), { resumeAfter: inHours(4), retries: 2, resetKnown: false });
  assert.deepEqual(stop(2, 11), { resumeAfter: inHours(1), retries: 0, resetKnown: false });
  assert.deepEqual(stop(6), { resumeAfter: null, retries: 7, resetKnown: false });
});

test("steers the providers that take a message mid-turn and queues the rest", () => {
  for (const provider of ["claude", "codex", "opencode", "pi"]) assert.equal(deliveryFor(provider), "steer");
  for (const provider of ["copilot", "cursor", "something-new"]) assert.equal(deliveryFor(provider), "queue");
});
