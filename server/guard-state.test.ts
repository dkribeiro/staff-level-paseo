import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { defaultAutomationConfig, providerOn } from "../shared/automation.ts";
import { parseState, StateFile } from "./guard-state.ts";

const config = {
  enabled: true,
  thresholdPct: 85,
  compactAfterPause: false,
  providers: {
    claude: true,
    codex: false,
    opencode: true,
    "ai-router": false,
    "ai-router-2": false,
    "ai-router-3": false,
  },
  handoff: { routeNewAgents: false, handOffStopped: false },
  lite: { tools: "Read,Grep,Glob,Bash,ToolSearch", defaultProvider: "claude/claude-sonnet-5", bypassPermissions: true },
  pacing: { enabled: true },
};
const saved = { version: 1, config, pausedAgents: [], handoffs: [], decisions: [] };

async function temporaryPath(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "guard-state-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "automation.json");
}

test("saved settings survive", () => {
  const state = parseState(saved);
  assert.equal(state.config.thresholdPct, 85);
  assert.deepEqual(state.config.providers, { claude: true, codex: false, opencode: true });
  assert.deepEqual(state.config.handoff, { handOffStopped: false, continueOn: "", mode: "", effort: "" });
  assert.equal(state.config.longestEarlyPauseHours, 6);
  assert.deepEqual(state.config.lite, config.lite);
  assert.deepEqual([state.waiting, state.lastResumes, state.handoffs, state.decisions], [[], {}, [], []]);
});

test("an older file without handoff, lite or pacing still loads", () => {
  const { handoff, lite, pacing, ...older } = config;
  const state = parseState({ version: 1, config: older, pausedAgents: [] });
  assert.deepEqual(state.config.handoff, defaultAutomationConfig.handoff);
  assert.deepEqual(state.config.lite, defaultAutomationConfig.lite);
  assert.deepEqual(state.config.pacing, { enabled: true });
});

test("a waiting agent on a router is dropped, one on claude is kept", () => {
  const paused = {
    phase: "paused",
    turnId: "turn-1",
    pausedAt: "2026-12-25T10:00:00.000Z",
    pauseMessage: "Pause now.",
    resumeAfter: "2026-12-25T15:00:00.000Z",
    lastRequest: "do the thing",
  };
  const state = parseState({
    ...saved,
    pausedAgents: [
      { ...paused, agentId: "on-router", providerId: "ai-router-2" },
      { ...paused, agentId: "on-claude", providerId: "claude" },
    ],
  });
  const { lastRequest, pauseMessage, ...kept } = paused;
  assert.deepEqual(state.waiting, [{ ...kept, agentId: "on-claude", provider: "claude", reason: "limit", retries: 0 }]);
});

test("a version 2 file drops router entries and keeps the rest", () => {
  const waiting = {
    agentId: "a", provider: "cursor", reason: "early", phase: "pausing",
    reportId: "report", turnId: null, pausedAt: "2026-12-25T10:00:00.000Z", resetKnown: true, retries: 2,
  };
  const state = parseState({
    version: 2,
    config,
    // Fields that earlier builds saved are dropped.
    waiting: [{ ...waiting, delivery: "queue", pauseMessage: "Pause now." }, { ...waiting, agentId: "b", provider: "ai-router" }],
    lastResumes: { a: { at: "2026-12-25T09:00:00.000Z", retries: 1 } },
    handoffs: [],
    decisions: [],
  });
  assert.deepEqual(state.waiting, [waiting]);
  assert.deepEqual(state.lastResumes, { a: { at: "2026-12-25T09:00:00.000Z", retries: 1 } });
  assert.deepEqual(Object.keys(state.config.providers), ["claude", "codex", "opencode"]);
});

test("any other version cannot be read", () => {
  assert.throws(() => parseState({ ...saved, version: 3 }));
  assert.throws(() => parseState(null));
});

test("providerOn is true for an id never saved", () => {
  const { config: loaded } = parseState(saved);
  assert.equal(providerOn(loaded, "copilot"), true);
  assert.equal(providerOn(loaded, "codex"), false);
  assert.equal(providerOn(defaultAutomationConfig, "claude"), true);
});

test("a missing file is not blocked, and is written as version 2", async (t) => {
  const path = await temporaryPath(t);
  const file = new StateFile(path);
  const state = await file.load();
  assert.equal(file.blocked, null);
  assert.deepEqual(state.config, defaultAutomationConfig);

  await file.save(parseState(saved));
  const written = JSON.parse(await readFile(path, "utf8"));
  assert.equal(written.version, 2);
  assert.deepEqual(Object.keys(written), ["version", "config", "waiting", "lastResumes", "handoffs", "decisions"]);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(await new StateFile(path).load(), parseState(saved));
});

test("writes happen in the order they were asked for", async (t) => {
  const path = await temporaryPath(t);
  const file = new StateFile(path);
  const state = await file.load();
  await Promise.all([1, 2, 3].map((thresholdPct) => file.save({ ...state, config: { ...state.config, thresholdPct } })));
  assert.equal((await file.load()).config.thresholdPct, 3);
});

test("an unreadable file is kept", async (t) => {
  const path = await temporaryPath(t);
  await writeFile(path, "{");
  const file = new StateFile(path);
  const state = await file.load();
  assert.deepEqual(state.config, defaultAutomationConfig);
  assert.match(file.blocked ?? "", /JSON/);
  await file.save(state);
  assert.equal(await readFile(path, "utf8"), "{");
});

test("replace moves the unreadable file aside, writes, and unblocks", async (t) => {
  const path = await temporaryPath(t);
  await writeFile(path, "{");
  const file = new StateFile(path);
  const state = await file.load();
  await file.replace(state);
  assert.equal(file.blocked, null);
  assert.equal(await readFile(`${path}.unreadable`, "utf8"), "{");
  assert.equal(JSON.parse(await readFile(path, "utf8")).version, 2);

  await file.replace({ ...state, config: { ...state.config, thresholdPct: 70 } });
  assert.equal(await readFile(`${path}.unreadable`, "utf8"), "{");
  assert.equal((await file.load()).config.thresholdPct, 70);
});
