import assert from "node:assert/strict";
import test from "node:test";

import { activityText, agentActivityText, callsText, checkText, durationText, pacingNote, subagentName, titleText } from "./spend-view.ts";
import { modelName } from "../shared/model-name.ts";

test("a duration reads in its largest useful unit", () => {
  assert.deepEqual([0, 850, 1_000, 9_940, 59_600, 60_000, 754_000, 3_600_000, 9_000_000].map(durationText), [
    "0ms", "850ms", "1.0s", "9.9s", "1m", "1m", "12m 34s", "1h", "2h 30m",
  ]);
});

test("a row shows failures and time only when there are some", () => {
  const row = { name: "git", calls: 1_200_000, failed: 0, medianMs: null };
  assert.equal(callsText(row), "1.2M");
  assert.equal(callsText({ ...row, failed: 3, medianMs: 850 }), "1.2M · 3 failed · 850ms");
});

test("activity names what is not recorded instead of showing a zero", () => {
  const activity = { toolCalls: 20, failedCalls: 2, turns: 0, turnMs: null, medianTurnMs: null };
  assert.equal(activityText(activity), "20 tool calls · 2 failed · no turn times recorded");
  assert.equal(
    activityText({ ...activity, failedCalls: 0, turns: 3, turnMs: 120_000, medianTurnMs: 30_000 }),
    "20 tool calls · 3 turns, 2m in all, 30.0s in the middle",
  );
  assert.equal(activityText({ ...activity, turns: 1 }), "20 tool calls · 2 failed · 1 turn, no times recorded");
});

test("an agent's line has its tool calls and turns, or nothing", () => {
  assert.equal(agentActivityText({ toolCalls: 5, failedCalls: 1, turns: 2, turnMs: 61_000 }), "5 tool calls · 1 failed · 2 turns, 1m 1s");
  assert.equal(agentActivityText({ toolCalls: 1, failedCalls: 0, turns: 0, turnMs: null }), "1 tool call");
  assert.equal(agentActivityText({ toolCalls: 0, failedCalls: 0, turns: 0, turnMs: null }), "");
});

test("the check line is short, and says more only when something failed", () => {
  const lastCheck = { at: "2026-12-26T12:34:56.000Z", files: 2, failed: 0, changedFiles: 1, bytes: 1_500_000, calls: 3, ms: 1_200 };
  const report = { status: "ready" as const, problem: null, scannedFiles: 2, totalFiles: 2, lastCheck };
  const time = new Date(lastCheck.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  assert.deepEqual(checkText(report), { text: `Last check ${time}`, failed: false });
  assert.deepEqual(checkText({ ...report, lastCheck: { ...lastCheck, failed: 1 } }), {
    text: `Last check ${time}: 1 source could not be read, so the totals can be too low. The daemon log has the cause. 2 sources, 1 changed, 1.5 MB read, 3 model calls added, 1.2s.`,
    failed: true,
  });
  assert.deepEqual(checkText({ ...report, problem: "Token usage is not being counted: disk full" }), {
    text: `Token usage is not being counted: disk full. Last check ${time}`, failed: true,
  });
  assert.match(checkText({ ...report, status: "scanning", scannedFiles: 1, lastCheck: null }).text, /1 of 2\. This is the first check/);
});

test("the pacing note has the first day of this user's own events, or no date", () => {
  assert.match(pacingNote("2026-12-27"), /handoffs are recorded from 2026-12-27\./);
  assert.match(pacingNote(null), /handoffs are recorded while this plugin runs\./);
});

test("a title that Paseo cut ends after a whole word, with a mark", () => {
  assert.equal(titleText("This is a short test in a small project. Do these steps in o"), "This is a short test in a small project. Do these steps in…");
  assert.equal(titleText("x".repeat(60)), `${"x".repeat(60)}…`);
  assert.equal(titleText("Write first lines"), "Write first lines");
  const long = "A title that somebody wrote, longer than what Paseo takes from a prompt";
  assert.equal(titleText(long), long);
});

test("a model has the name that Paseo gives it, or its id", () => {
  const entries = [
    { provider: "claude", enabled: true, status: "ready", models: [{ id: "model-a", label: "Model A" }] },
    { provider: "codex", enabled: true, status: "loading" },
  ];
  assert.deepEqual(["model-a", "model-b"].map((id) => modelName(entries, id)), ["Model A", "model-b"]);
  assert.deepEqual(["scout · model-a", "a · b · model-a", "scout · model-b", "model-a", "(no type recorded)"].map((name) => subagentName(entries, name)), [
    "scout · Model A", "a · b · Model A", "scout · model-b", "model-a", "(no type recorded)",
  ]);
});
