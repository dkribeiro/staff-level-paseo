import assert from "node:assert/strict";
import test from "node:test";
import type { UsageProvider, UsageSnapshot, UsageWindow } from "../shared/usage.ts";
import { providerModes } from "./fixtures/daemon.ts";
import { claude, codex, minimax, openCodeGo, quotaReports } from "./fixtures/reports.ts";
import { handoffDue, handoffMode, handoffText, headroomKnown, noModeRefusal, parseTarget, refuseHandoff, targetReport } from "./handoff.ts";
import { toSnapshot, toUsageProvider, type ReportEntry } from "./native-usage.ts";

const now = Date.parse("2026-12-25T14:00:00.000Z");
const fetchedAt = "2026-12-25T14:00:00.000Z";
const inMinutes = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
const host = toSnapshot(quotaReports, fetchedAt);
const goTarget = { provider: "opencode", model: "opencode-go/kimi-k3.1-pro" };

/** A fixture report with some of its windows changed, keyed by window id. */
function reading(entry: ReportEntry, changes: Record<string, Partial<UsageWindow>> = {}): UsageProvider {
  const provider = toUsageProvider(entry);
  return { ...provider, windows: provider.windows.map((window) => ({ ...window, ...changes[window.id] })) };
}

function snapshot(...providers: UsageProvider[]): UsageSnapshot {
  return { fetchedAt, providers };
}

function refusal(input: Partial<Parameters<typeof refuseHandoff>[0]> = {}): string | null {
  return refuseHandoff({
    from: { provider: "codex", model: "gpt-5.6" },
    target: goTarget,
    usable: ["codex", "opencode", "claude"],
    own: [reading(codex)],
    host,
    thresholdPct: 90,
    now,
    ...input,
  });
}

test("a target is split at its first slash", () => {
  assert.deepEqual(parseTarget("opencode/opencode-go/kimi-k3.1-pro"), goTarget);
  assert.deepEqual(parseTarget("  claude/claude-opus-5-6\n"), { provider: "claude", model: "claude-opus-5-6" });
});

test("a target without both a provider and a model is not one", () => {
  for (const text of ["claude", "", "  ", "/model", "claude/", "/"]) assert.equal(parseTarget(text), null, text);
});

test("the target's report is the model vendor's, then the provider's", () => {
  assert.equal(targetReport(goTarget, host)?.id, "opencode-go");
  assert.equal(targetReport({ provider: "claude", model: "claude-opus-5-6" }, host)?.id, "claude");
  assert.equal(targetReport({ provider: "codex", model: "unknown-vendor/model" }, host)?.id, "codex");
  assert.equal(targetReport({ provider: "cursor", model: "x" }, snapshot(reading(claude))), null);
});

test("a target with several reports of one id has no known report", () => {
  assert.equal(targetReport(goTarget, snapshot(reading(openCodeGo), reading(openCodeGo))), null);
  const vendorTwice = snapshot(reading(openCodeGo), reading(openCodeGo), reading(codex));
  assert.equal(targetReport({ provider: "codex", model: "opencode-go/kimi" }, vendorTwice), null);
});

test("a handoff is due at the threshold", () => {
  assert.equal(handoffDue([reading(codex)], "gpt-5.6", 92, now), true);
  assert.equal(handoffDue([reading(codex)], "gpt-5.6", 93, now), false);
});

test("a handoff is due when a window runs out within 30 minutes", () => {
  const runningOut = (minutes: number) =>
    [reading(openCodeGo, { rolling: { usedPct: 50, durationMinutes: null, runsOutAt: inMinutes(minutes) } })];
  assert.equal(handoffDue(runningOut(30), "kimi", 90, now), true);
  assert.equal(handoffDue(runningOut(31), "kimi", 90, now), false);
});

test("a window that resets within 15 minutes does not make a handoff due", () => {
  const resetting = (minutes: number) =>
    [reading(codex, { weekly: { resetsAt: inMinutes(minutes) } })];
  assert.equal(handoffDue(resetting(15), "gpt-5.6", 90, now), false);
  assert.equal(handoffDue(resetting(16), "gpt-5.6", 90, now), true);
});

test("only the windows that count for the agent's model make a handoff due", () => {
  const reports = [reading(claude, { weekly_model_fable: { usedPct: 95 } })];
  assert.equal(handoffDue(reports, "claude-fable-5-2", 90, now), true);
  assert.equal(handoffDue(reports, "claude-opus-5-6", 90, now), false);
});

test("every report of the agent is considered, except an unavailable one", () => {
  assert.equal(handoffDue([reading(openCodeGo), reading(codex)], "gpt-5.6", 90, now), true);
  assert.equal(handoffDue([{ ...reading(codex), status: "unavailable" }], "gpt-5.6", 90, now), false);
});

test("a due handoff to a target with headroom is allowed", () => {
  assert.equal(refusal(), null);
});

test("a handoff without a provider and model is refused", () => {
  assert.match(refusal({ target: null }) ?? "", /provider\/model/);
});

test("a handoff to the same provider is refused", () => {
  assert.match(refusal({ target: { provider: "codex", model: "gpt-5.6" } }) ?? "", /already run on codex/);
});

test("a handoff to a provider that is not usable is refused", () => {
  assert.match(refusal({ usable: ["codex"] }) ?? "", /opencode is not available/);
});

test("a handoff to a target with a used-up counting window is refused", () => {
  const full = snapshot(reading(openCodeGo, { monthly: { usedPct: 100 } }));
  assert.match(refusal({ host: full }) ?? "", /used up/);
});

test("a used-up window that resets within 15 minutes leaves the target headroom", () => {
  const fresh = snapshot(reading(openCodeGo, { monthly: { usedPct: 100, resetsAt: inMinutes(15) } }));
  assert.equal(refusal({ host: fresh }), null);
});

test("a used-up window of another model leaves the target headroom", () => {
  const usable = ["minimax"];
  assert.match(refusal({ usable, target: { provider: "minimax", model: "MiniMax-M2.7" } }) ?? "", /used up/);
  assert.equal(refusal({ usable, host: snapshot(reading(minimax)), target: { provider: "minimax", model: "MiniMax-M3" } }), null);
});

test("unknown headroom of the target does not refuse a handoff", () => {
  assert.equal(refusal({ host: snapshot() }), null);
  const unavailable = { ...reading(openCodeGo, { monthly: { usedPct: 100 } }), status: "unavailable" as const };
  assert.equal(refusal({ host: snapshot(unavailable) }), null);
});

test("a handoff that is not due is refused with the threshold and the lead time", () => {
  const text = refusal({ thresholdPct: 95 }) ?? "";
  assert.match(text, /95%/);
  assert.match(text, /30 minutes/);
});

test("unknown quota of the agent's own does not refuse a handoff", () => {
  assert.equal(refusal({ own: [] }), null);
  assert.equal(refusal({ own: [{ ...reading(codex), status: "unavailable" }], thresholdPct: 95 }), null);
  const noNumbers = reading(openCodeGo, { rolling: { usedPct: null }, weekly: { usedPct: null }, monthly: { usedPct: null } });
  assert.equal(refusal({ own: [noNumbers] }), null);
});

test("a stale reading is unknown headroom: it neither blocks nor justifies a handoff", () => {
  const stale = (provider: UsageProvider) => ({ ...provider, status: "stale" as const });
  assert.equal(handoffDue([stale(reading(codex))], "gpt-5.6", 90, now), false);
  assert.equal(refusal({ own: [stale(reading(codex))], thresholdPct: 95 }), null, "an old reading below the threshold");
  const full = snapshot(stale(reading(openCodeGo, { monthly: { usedPct: 100 } })));
  assert.equal(refusal({ host: full }), null, "a target that was full earlier");
  assert.equal(headroomKnown(goTarget, full), false);
});

test("refusals are checked in order", () => {
  const notDue = { thresholdPct: 100, host: snapshot(reading(openCodeGo, { monthly: { usedPct: 100 } })) };
  assert.match(refusal({ ...notDue, target: { provider: "codex", model: "x" }, usable: [] }) ?? "", /already run on/);
  assert.match(refusal({ ...notDue, usable: [] }) ?? "", /not available/);
  assert.match(refusal(notDue) ?? "", /used up/);
});

test("no refusal mentions accounts or routers", () => {
  const texts = [
    refusal({ target: null }),
    refusal({ target: { provider: "codex", model: "x" } }),
    refusal({ usable: [] }),
    refusal({ host: snapshot(reading(openCodeGo, { monthly: { usedPct: 100 } })) }),
    refusal({ thresholdPct: 95 }),
  ];
  for (const text of texts) {
    assert.ok(text);
    assert.match(text, /^Not queued:/);
    assert.doesNotMatch(text, /account|router/i);
  }
});

test("the handoff prompt is the note, or a request to continue", () => {
  assert.equal(handoffText(null), "Continue the task from the last completed step.");
  assert.equal(handoffText("Run the tests, then commit."), "Run the tests, then commit.");
});

test("headroom is known only with a report and a usage number in a counting window", () => {
  assert.equal(headroomKnown(goTarget, host), true);
  assert.equal(headroomKnown(goTarget, snapshot()), false);
  assert.equal(headroomKnown({ provider: "openrouter-host", model: "x" }, host), false);
  assert.equal(headroomKnown({ provider: "minimax", model: "MiniMax-M3" }, host), false);
});

/** A live Claude or Codex agent lists its modes without tiers; only the provider's list has them. */
const untiered = (provider: string) => providerModes[provider].map(({ id, label }) => ({ id, label }));

function modeFor(current: string | null, target: string, from = "claude"): ReturnType<typeof handoffMode> {
  return handoffMode({
    agent: { currentModeId: current, availableModes: untiered(from) },
    sourceModes: providerModes[from],
    targetModes: providerModes[target],
  });
}

test("an agent gets the target's loosest mode that allows no more than its own", () => {
  assert.deepEqual(modeFor("plan", "opencode"), { modeId: "plan" });
  assert.deepEqual(modeFor("acceptEdits", "opencode"), { modeId: "build" });
  assert.deepEqual(modeFor("acceptEdits", "codex"), { modeId: "auto" }, "of two equal modes, the first listed");
  assert.deepEqual(modeFor("auto", "claude", "codex"), { modeId: "acceptEdits" });
});

test("an agent that runs unattended needs no mode, because nothing allows more", () => {
  assert.deepEqual(modeFor("bypassPermissions", "codex"), {});
  assert.deepEqual(modeFor("full-access", "pi", "codex"), {});
  const unattended = { id: "yolo", label: "yolo", colorTier: "moderate", isUnattended: true };
  assert.deepEqual(handoffMode({ agent: { currentModeId: "yolo", availableModes: [unattended] }, sourceModes: [], targetModes: [] }), {});
});

test("no mode fits when every mode of the target allows more, or there is none", () => {
  assert.equal(modeFor("plan", "codex"), null);
  assert.equal(modeFor("default", "codex"), null);
  assert.equal(modeFor("acceptEdits", "pi"), null);
});

test("only an agent that is planning gets a planning mode", () => {
  for (const current of ["default", "acceptEdits", "auto"]) {
    const agent = { currentModeId: current, availableModes: [] };
    const planningOnly = providerModes.opencode.filter(({ id }) => id === "plan");
    assert.equal(handoffMode({ agent, sourceModes: providerModes.claude, targetModes: planningOnly }), null, current);
  }
  assert.equal(modeFor("default", "opencode"), null);
  assert.equal(modeFor("default", "cursor"), null);
});

test("a mode called plan that says nothing of how much it allows counts as planning", () => {
  // As OpenCode sends a mode with a colour of the user's own.
  const coloured = [{ id: "build", label: "build", colorTier: "#00ff00" }, { id: "plan", label: "plan", colorTier: "#ff0000" }];
  const planning = { currentModeId: "plan", availableModes: [{ id: "plan", label: "plan" }] };
  assert.deepEqual(handoffMode({ agent: planning, sourceModes: coloured, targetModes: providerModes.claude }), { modeId: "plan" });
  assert.deepEqual(
    handoffMode({ agent: { currentModeId: "plan", availableModes: [] }, sourceModes: [], targetModes: coloured }),
    { modeId: "plan" },
    "also when no list has the mode",
  );
  const asking = { currentModeId: "default", availableModes: [] };
  assert.equal(handoffMode({ agent: asking, sourceModes: providerModes.claude, targetModes: coloured }), null);
});

test("no other name counts, and a plan mode that runs unattended stays unattended", () => {
  for (const id of ["Plan", "planner", "read-plan"]) {
    const agent = { currentModeId: id, availableModes: [{ id, label: id }] };
    assert.deepEqual(handoffMode({ agent, sourceModes: [], targetModes: providerModes.claude }), { modeId: "default" }, id);
  }
  const unattended = { currentModeId: "plan", availableModes: [{ id: "plan", label: "plan", isUnattended: true }] };
  assert.deepEqual(handoffMode({ agent: unattended, sourceModes: [], targetModes: [] }), {});
});

test("an agent with the Plan switch on is planning, whatever its mode", () => {
  const planSwitch = (value: boolean) => [{ type: "toggle" as const, id: "plan_mode", label: "Plan", value }];
  const modeWithSwitch = (currentModeId: string, target: string, value: boolean) => handoffMode({
    agent: { currentModeId, availableModes: untiered("codex"), features: planSwitch(value) },
    sourceModes: providerModes.codex,
    targetModes: providerModes[target],
  });
  for (const mode of ["auto", "full-access"]) {
    assert.deepEqual(modeWithSwitch(mode, "claude", true), { modeId: "plan" }, mode);
    assert.deepEqual(modeWithSwitch(mode, "opencode", true), { modeId: "plan" }, mode);
    assert.equal(modeWithSwitch(mode, "pi", true), null, mode);
  }
  assert.deepEqual(modeWithSwitch("auto", "claude", false), { modeId: "acceptEdits" });
  assert.deepEqual(modeWithSwitch("full-access", "claude", false), {});
});

test("writing any word is advised only for a provider with no modes to choose from", () => {
  assert.match(noModeRefusal("codex", providerModes.codex), /set its "Mode"/);
  assert.doesNotMatch(noModeRefusal("codex", providerModes.codex), /any word/);
  assert.match(noModeRefusal("pi", []), /any word in "Mode"/);
});

test("a mode that does not say how much it allows never counts on the target", () => {
  const agent = { currentModeId: "acceptEdits", availableModes: [] };
  const unknown = [{ id: "a", label: "a" }, { id: "b", label: "b", colorTier: "#ff0000" }];
  const source = providerModes.claude;
  assert.equal(handoffMode({ agent, sourceModes: source, targetModes: unknown }), null);
  assert.deepEqual(
    handoffMode({ agent, sourceModes: source, targetModes: [...unknown, ...providerModes.opencode] }),
    { modeId: "build" },
  );
});

test("an agent whose mode says nothing counts as one that asks before it acts", () => {
  for (const current of [null, "gone", "a"]) {
    const agent = { currentModeId: current, availableModes: [{ id: "a", label: "a" }] };
    assert.deepEqual(handoffMode({ agent, sourceModes: [], targetModes: providerModes.claude }), { modeId: "default" });
    assert.equal(handoffMode({ agent, sourceModes: [], targetModes: providerModes.codex }), null);
  }
});

test("the agent's own mode list counts before the provider's, for a mode only the session has", () => {
  const agent = { currentModeId: "review", availableModes: [{ id: "review", label: "review", colorTier: "planning" }] };
  assert.deepEqual(handoffMode({ agent, sourceModes: [], targetModes: providerModes.claude }), { modeId: "plan" });
});
