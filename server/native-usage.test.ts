import assert from "node:assert/strict";
import test from "node:test";
import { usageProviderSchema } from "../shared/usage.ts";
import { windowDurationMinutes } from "../shared/windows.ts";
import { antigravity, claude, codex, copilot, cursor, grok, minimax, openCodeGo, quotaReports, tokenCard } from "./fixtures/reports.ts";
import { toSnapshot, toUsageProvider, type ReportEntry } from "./native-usage.ts";

const scopes = (entry: ReportEntry) => toUsageProvider(entry).windows.map((w) => [w.id, w.accountWide, w.scope]);

test("keeps Paseo's ids and drops our own token card", () => {
  const snapshot = toSnapshot([claude, openCodeGo, tokenCard], "2026-12-25T12:00:00.000Z");
  assert.equal(snapshot.fetchedAt, "2026-12-25T12:00:00.000Z");
  assert.deepEqual(snapshot.providers.map((p) => p.id), ["claude", "opencode-go"]);
  assert.deepEqual(snapshot.providers[0].windows.map((w) => [w.id, w.accountWide, w.scope]),
    [["five_hour", true, null], ["weekly", true, null], ["weekly_model_fable", false, "Fable"]]);
});

test("a source that marks summary windows makes exactly those account-wide", () => {
  assert.deepEqual(scopes(cursor), [
    ["plan_usage", true, null],
    ["cursor_usage", false, "Cursor"],
    ["third_party_usage", false, "Third Party"],
  ]);
});

test("a source that marks no window summary scopes only labels with a separator", () => {
  assert.deepEqual(scopes(copilot), [["premium_interactions", true, null], ["chat", true, null], ["completions", true, null]]);
  const unmarked: ReportEntry = {
    ...claude,
    report: { status: "available", windows: [{ id: "weekly", label: "Weekly" }, { id: "weekly_model_fable", label: "Weekly · Fable" }] },
  };
  assert.deepEqual(scopes(unmarked), [["weekly", true, null], ["weekly_model_fable", false, "Fable"]]);
});

test("a scope is the model or feature a window names, whichever side of the period it is on", () => {
  const scoped = (entry: ReportEntry) => toUsageProvider(entry).windows.filter((w) => !w.accountWide).map((w) => [w.label, w.scope]);
  assert.deepEqual(scoped(claude), [["Weekly · Fable", "Fable"]]);
  assert.deepEqual(scoped(codex), [
    ["GPT-5.3-Codex-Spark · 5-hour", "GPT-5.3-Codex-Spark"],
    ["Code review · Weekly", "Code review"],
  ]);
  assert.deepEqual(scoped(minimax), [
    ["MiniMax-M2.7 · Interval", "MiniMax-M2.7"],
    ["MiniMax-M2.7 · Weekly", "MiniMax-M2.7"],
  ]);
  assert.deepEqual(scoped(antigravity), [["Gemini · 5h", "Gemini"], ["Claude and GPT · 5h", "Claude and GPT"]]);
});

test("a scope drops every period and state segment, and falls back to the whole label", () => {
  const scopeFor = (label: string) => toUsageProvider({
    ...claude,
    report: { status: "available", windows: [{ id: "account", label: "Session", summary: true }, { id: "scoped", label }] },
  }).windows[1].scope;
  const periods = [
    "Weekly", "monthly", "Daily", "Session", "Interval", "Disabled", "Primary limit", "Secondary limit",
    "5h", "5-hour", "5 Hour", "5 hours", "7 Day", "2-day", "90-minute", "45-second",
  ];
  for (const period of periods) assert.equal(scopeFor(`Model · ${period}`), "Model", period);
  assert.equal(scopeFor("Gemini · Weekly · Disabled"), "Gemini");
  assert.equal(scopeFor("All · Gemini 4 Carbon (Medium)"), "All · Gemini 4 Carbon (Medium)");
  assert.equal(scopeFor("Third Party"), "Third Party");
  assert.equal(scopeFor("Weekly · 5h"), "Weekly · 5h");
});

test("an available report carries its plan, balances and success time", () => {
  const provider = toUsageProvider(grok);
  assert.equal(provider.label, "Grok");
  assert.equal(provider.status, "available");
  assert.equal(provider.observedAt, grok.successfulAt);
  assert.equal(provider.planLabel, null);
  assert.equal(provider.error, null);
  assert.deepEqual(provider.balances, [{
    id: "monthly_credits", label: "Monthly credits", used: 950, remaining: 50, limit: 1000, unit: "credits", resetsAt: null, tone: "danger",
  }]);
  assert.equal(toUsageProvider(claude).planLabel, "Pro");
});

test("a report with no reading is unavailable, with the reason and no windows", () => {
  const failures: Array<[ReportEntry["report"], string]> = [
    [{ status: "error", error: "Claude usage API returned 500" }, "Claude usage API returned 500"],
    [{ status: "unavailable", problem: { kind: "no_quota", detail: "No active coding plan" } }, "No active coding plan"],
    [{ status: "unavailable", problem: { kind: "rejected", status: 401 } }, "Login rejected (HTTP 401)."],
    [{ status: "unavailable", problem: { kind: "expired", expiresAt: "2026-12-01T00:00:00.000Z" } }, "Login expired at 2026-12-01T00:00:00.000Z."],
    [{ status: "not_fetched" }, "Not fetched yet. Refresh it in Paseo's Usage."],
  ];
  for (const [report, error] of failures) {
    const provider = toUsageProvider({ ...claude, successfulAt: undefined, report });
    assert.equal(provider.status, "unavailable");
    assert.deepEqual([provider.windows, provider.balances, provider.planLabel, provider.observedAt], [[], [], null, null]);
    assert.equal(provider.error, error);
  }
});

test("a failed fetch that keeps the last good reading is stale", () => {
  assert.equal(codex.report.status, "available");
  const provider = toUsageProvider({
    ...codex,
    successfulAt: undefined,
    report: { status: "error", error: "Codex usage API returned 500" },
    lastSuccessful: codex.report.status === "available" ? { fetchedAt: "2026-12-25T13:00:00.000Z", report: codex.report } : undefined,
  });
  assert.equal(provider.status, "stale");
  assert.equal(provider.observedAt, "2026-12-25T13:00:00.000Z");
  assert.equal(provider.error, "Codex usage API returned 500");
  assert.equal(provider.planLabel, "plus");
  assert.deepEqual(provider.windows, toUsageProvider(codex).windows);
});

test("a window's duration comes from Paseo, else from its weekly or monthly id", () => {
  assert.equal(windowDurationMinutes("five_hour", 18_000, null), 300);
  assert.equal(windowDurationMinutes("weekly", undefined, "2026-11-30T00:00:00.000Z"), 7 * 24 * 60);
  assert.equal(windowDurationMinutes("monthly", undefined, "2026-12-26T12:00:00.000Z"), 30 * 24 * 60);
  assert.equal(windowDurationMinutes("monthly", undefined, null), null);
  assert.equal(windowDurationMinutes("plan_usage", undefined, "2026-12-09T13:48:17.299Z"), null);
  assert.deepEqual(toUsageProvider(openCodeGo).windows.map((w) => [w.id, w.durationMinutes]),
    [["rolling", null], ["weekly", 10080], ["monthly", 30 * 24 * 60]]);
});

test("every source's report maps to a valid usage provider", () => {
  assert.equal(quotaReports.length, 14);
  for (const entry of quotaReports) {
    const provider = toUsageProvider(entry);
    assert.deepEqual(usageProviderSchema.parse(provider), provider, entry.sourceId);
  }
});
