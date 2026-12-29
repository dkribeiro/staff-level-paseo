import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import { defaultAutomationConfig, type AutomationConfig } from "../shared/automation.ts";
import { UsageAutomation } from "./automation.ts";
import { FakeDaemon, reading } from "./fixtures/daemon.ts";
import { claude, codex, openCodeGo } from "./fixtures/reports.ts";
import { StateFile, type GuardState, type WaitingAgent } from "./guard-state.ts";
import type { TimelineItem } from "./limit-stop.ts";
import { RESUME_PROMPT } from "./pause-state.ts";

const HOUR_MS = 3_600_000;
const start = Date.parse("2026-12-25T14:00:00.000Z");
const inHours = (hours: number, from = start) => new Date(from + hours * HOUR_MS).toISOString();
const completed: PluginTurnOutcome = { kind: "completed" };
const limitFailure: PluginTurnOutcome = { kind: "failed", error: { message: "Usage limit reached", code: "rate_limit" } };
const kimi = "opencode/opencode-go/kimi-k3.1-pro";
const kimiTarget = { provider: "opencode", model: "opencode-go/kimi-k3.1-pro" };
const nearLimit = () => reading(claude, { five_hour: { usedPct: 95 } });

function user(text: string): TimelineItem {
  return { type: "user_message", text };
}

/** How Paseo shows what another agent sent: its messages, and notices such as "finished". */
function fromAgent(event: "message" | "finished", text: string): TimelineItem {
  return {
    type: "tool_call", callId: "c1", name: "agent_message", status: "completed", error: null,
    detail: { type: "plain_text", text },
    agentMessage: { event, sender: { id: "orchestrator" }, text },
  };
}

function waitingAgent(agentId: string, changes: Partial<WaitingAgent> = {}): WaitingAgent {
  return {
    agentId, provider: "claude", reason: "limit", phase: "paused",
    pausedAt: inHours(-1), resumeAfter: inHours(1), retries: 0, ...changes,
  };
}

interface Setup {
  config?: Partial<AutomationConfig>;
  state?: Partial<GuardState>;
  daemon?: FakeDaemon;
  standBack?: () => Promise<boolean>;
}

/** A started guard whose first tick is over, with its state in a temporary directory. */
async function setup(t: TestContext, { config, state, daemon = new FakeDaemon(), standBack }: Setup = {}) {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  const directory = await mkdtemp(join(tmpdir(), "guard-"));
  const path = join(directory, "automation.json");
  await new StateFile(path).save({
    config: { ...defaultAutomationConfig, ...config },
    waiting: [], lastResumes: {}, handoffs: [], decisions: [], ...state,
  });
  const clock = { now: start };
  const events: string[] = [];
  const notices: string[] = [];
  const noticeTexts: string[] = [];
  const naps = { count: 0, during: () => {} };
  const guard = new UsageAutomation({
    daemon,
    state: new StateFile(path),
    standBack,
    recordEvent: (kind, agentId) => events.push(`${kind} ${agentId}`),
    notify: async (agentId, title, body) => {
      notices.push(agentId);
      noticeTexts.push(`${title}: ${body}`);
    },
    now: () => clock.now,
    sleep: async () => { naps.count += 1; naps.during(); },
  });
  t.after(async () => {
    await guard.stop();
    await rm(directory, { recursive: true, force: true });
  });
  await guard.start();
  await guard.tick();
  const saved = async (): Promise<GuardState> => JSON.parse(await readFile(path, "utf8"));
  const waiting = async (agentId: string) => (await saved()).waiting.find((entry) => entry.agentId === agentId);
  const passHours = (hours: number) => { clock.now += hours * HOUR_MS; };
  return { guard, daemon, clock, events, notices, noticeTexts, naps, path, saved, waiting, passHours };
}

function withHandoff(handoff: Partial<AutomationConfig["handoff"]>): Partial<AutomationConfig> {
  return { handoff: { ...defaultAutomationConfig.handoff, handOffStopped: true, ...handoff } };
}

// Early pauses

test("leaves every agent alone while it must stand back, and starts again after", async (t) => {
  let away = true;
  const { guard, daemon } = await setup(t, { standBack: async () => away });
  daemon.add("a1");
  daemon.usage.set("a1", [nearLimit()]);
  await guard.tick();
  assert.deepEqual(daemon.sent, []);
  away = false;
  await guard.tick();
  assert.equal(daemon.sent.length, 1);
});

test("refuses a compaction and a handoff while it must stand back, because nothing would run them", async (t) => {
  const { guard, daemon } = await setup(t, { standBack: async () => true });
  daemon.add("a1");
  daemon.commandNames = ["compact"];
  for (const answer of [await guard.requestCompact("a1", "the plan", false), await guard.requestHandOff("a1", { provider: kimi, note: "Go on." })]) {
    assert.match(answer, /^Not queued: .*usage-limits.* is on/);
  }
});

test("pauses a Claude agent by steering, and marks it paused when that turn ends", async (t) => {
  const { guard, daemon, waiting, events } = await setup(t);
  daemon.add("a1");
  daemon.usage.set("a1", [nearLimit()]);
  await guard.tick();
  assert.deepEqual(daemon.sent, [{
    agentId: "a1",
    text: "Usage limit guard: You reached the configured 90% threshold (Session 95%). Pause now.",
    delivery: "steer",
  }]);
  const pausing = await waiting("a1");
  assert.equal(pausing?.phase, "pausing");
  assert.equal(pausing?.turnId, undefined);
  assert.equal(pausing?.reportId, "claude");
  assert.equal(pausing?.resumeAfter, "2026-12-25T17:40:00.000Z");

  await guard.onTurnEnded("a1", "claude", "t1", completed, []);
  assert.equal((await waiting("a1"))?.phase, "paused");
  await guard.tick();
  assert.equal(daemon.sent.length, 1);
  assert.deepEqual(events, ["guard_pause a1"]);
});

test("a steered pause that starts a turn of its own still ends as paused, once", async (t) => {
  const { guard, daemon, waiting } = await setup(t);
  daemon.add("a1");
  daemon.usage.set("a1", [nearLimit()]);
  await guard.tick();
  await guard.onTurnStarted("a1", "t2");
  await guard.onTurnEnded("a1", "claude", "t1", completed, []);
  await guard.onTurnEnded("a1", "claude", "t2", completed, [user(daemon.sent[0].text)]);
  assert.equal((await waiting("a1"))?.phase, "paused");
  await guard.tick();
  assert.equal(daemon.sent.length, 1);
});

test("pauses an agent that cannot steer with queue", async (t) => {
  const { guard, daemon, waiting } = await setup(t);
  daemon.add("c1", { provider: "cursor" });
  daemon.usage.set("c1", [nearLimit()]);
  await guard.tick();
  assert.deepEqual(daemon.sent.map(({ delivery }) => delivery), ["queue"]);
  assert.equal((await waiting("c1"))?.phase, "pause-requested");

  await guard.onTurnEnded("c1", "cursor", "t1", completed, []);
  assert.equal((await waiting("c1"))?.phase, "pause-requested");
  await guard.onTurnStarted("c1", "t2");
  assert.equal((await waiting("c1"))?.phase, "pausing");
  await guard.onTurnEnded("c1", "cursor", "t1", completed, []);
  assert.equal((await waiting("c1"))?.phase, "pausing");
  await guard.onTurnEnded("c1", "cursor", "t2", completed, []);
  assert.equal((await waiting("c1"))?.phase, "paused");
});

/** A Claude agent near its limit that is told to pause, then ends that turn. */
async function pauseThenEndTurn(guard: UsageAutomation, daemon: FakeDaemon): Promise<void> {
  daemon.add("a1");
  daemon.usage.set("a1", [nearLimit()]);
  await guard.tick();
  daemon.change("a1", { status: "idle" });
  await guard.onTurnEnded("a1", "claude", "t1", completed, []);
}

test("compacts after the pause turn, and the agent stays paused until the reset", async (t) => {
  const { guard, daemon, waiting, passHours, events } = await setup(t, { config: { compactAfterPause: true } });
  daemon.commandNames = ["compact"];
  await pauseThenEndTurn(guard, daemon);
  assert.deepEqual(daemon.sent.map(({ text, delivery }) => [text.slice(0, 11), delivery]), [
    ["Usage limit", "steer"],
    ["/compact", "queue"],
  ]);
  assert.equal((await waiting("a1"))?.phase, "compact-requested");
  await guard.onTurnStarted("a1", "t2");
  assert.equal((await waiting("a1"))?.phase, "compacting");

  daemon.change("a1", { status: "running" });
  passHours(4);
  await guard.tick();
  assert.equal(daemon.sent.length, 2, "a due resume waits for the compaction");
  daemon.change("a1", { status: "idle" });
  await guard.onTurnEnded("a1", "claude", "t2", completed, [user("/compact")]);
  assert.equal((await waiting("a1"))?.phase, "paused");
  assert.equal(daemon.sent.length, 2, "compacts once");
  await guard.tick();
  assert.match(daemon.sent[2].text, /^The provider usage window has reset/);
  assert.equal(await waiting("a1"), undefined);
  assert.deepEqual(events, ["guard_pause a1", "resume a1"]);
});

test("Codex compacts after a pause without listing the command, another provider does not", async (t) => {
  const { guard, daemon, waiting } = await setup(t, { config: { compactAfterPause: true } });
  for (const provider of ["codex", "opencode"]) {
    daemon.add(provider, { provider, model: null });
    daemon.usage.set(provider, [nearLimit()]);
  }
  await guard.tick();
  daemon.sent.length = 0;
  for (const provider of ["codex", "opencode"]) await guard.onTurnEnded(provider, provider, "t1", completed, []);
  assert.deepEqual(daemon.sent, [{ agentId: "codex", text: "/compact", delivery: "queue" }]);
  assert.equal((await waiting("opencode"))?.phase, "paused");
});

test("a compaction after a pause that cannot be sent leaves the agent paused", async (t) => {
  const { guard, daemon, waiting, passHours } = await setup(t, { config: { compactAfterPause: true } });
  daemon.commandNames = ["compact"];
  const send = daemon.send.bind(daemon);
  const failing = t.mock.method(daemon, "send", async (...args: Parameters<FakeDaemon["send"]>) => {
    if (args[1] === "/compact") throw new Error("offline");
    await send(...args);
  });
  await pauseThenEndTurn(guard, daemon);
  assert.equal((await waiting("a1"))?.phase, "paused");
  failing.mock.restore();
  passHours(4);
  await guard.tick();
  assert.equal(await waiting("a1"), undefined);
  assert.equal(daemon.sent.length, 2, "the pause and the resume");
});

test("a due resume is not sent while the compaction is being sent", async (t) => {
  const { guard, daemon, waiting, passHours } = await setup(t, { config: { compactAfterPause: true } });
  daemon.commandNames = ["compact"];
  const send = daemon.send.bind(daemon);
  t.mock.method(daemon, "send", async (...args: Parameters<FakeDaemon["send"]>) => {
    await send(...args);
    if (args[1] !== "/compact") return;
    passHours(4);
    await guard.tick();
  });
  await pauseThenEndTurn(guard, daemon);
  assert.deepEqual(daemon.sent.map(({ text }) => text.slice(0, 11)), ["Usage limit", "/compact"]);
  assert.equal((await waiting("a1"))?.phase, "compact-requested");
});

test("after a pause the automatic handoff comes before the compaction", async (t) => {
  const { guard, daemon, waiting } = await setup(t, {
    config: { compactAfterPause: true, ...withHandoff({ continueOn: kimi }) },
  });
  daemon.commandNames = ["compact"];
  await pauseThenEndTurn(guard, daemon);
  assert.equal(daemon.switches.length, 1);
  assert.equal(daemon.sent.length, 1, "only the pause");
  assert.equal(await waiting("a1"), undefined);
});

test("a paused agent that asked for its own compaction or handoff is not compacted by the guard", async (t) => {
  const { guard, daemon, waiting } = await setup(t, { config: { compactAfterPause: true } });
  daemon.commandNames = ["compact"];
  for (const id of ["a1", "a2"]) {
    daemon.add(id);
    daemon.usage.set(id, [nearLimit()]);
  }
  await guard.tick();
  await guard.requestCompact("a1", "the plan", false);
  await guard.requestHandOff("a2", { provider: kimi, note: "Go on." });
  daemon.sent.length = 0;
  for (const id of ["a1", "a2"]) await guard.onTurnEnded(id, "claude", "t1", completed, []);
  assert.deepEqual(daemon.sent.map(({ text }) => text), ["/compact the plan"]);
  assert.equal((await waiting("a1"))?.phase, "paused");
  assert.equal((await waiting("a2"))?.phase, "paused", "its handoff is still to come");
});

test("an agent that hits a limit before its compaction is sent is not compacted", async (t) => {
  const { guard, daemon, naps, waiting } = await setup(t, {
    config: { compactAfterPause: true, ...withHandoff({ continueOn: kimi }) },
  });
  daemon.commandNames = ["compact"];
  daemon.add("a1");
  daemon.usage.set("a1", [nearLimit()]);
  await guard.tick();
  let stop: Promise<void> | undefined;
  naps.during = () => { stop ??= guard.onTurnEnded("a1", "claude", "t2", limitFailure, []); };
  await guard.onTurnEnded("a1", "claude", "t1", completed, []);
  await stop;
  assert.equal(daemon.sent.length, 1, "only the pause");
  assert.equal((await waiting("a1"))?.reason, "limit");
});

test("a message to continue while the compaction is queued ends the wait", async (t) => {
  const { guard, daemon, waiting } = await setup(t, { config: { compactAfterPause: true } });
  daemon.commandNames = ["compact"];
  await pauseThenEndTurn(guard, daemon);
  await guard.onTurnStarted("a1", "t2");
  await guard.onTurnEnded("a1", "claude", "t2", completed, [user("continue")]);
  assert.equal(await waiting("a1"), undefined);
});

test("an agent saved in any phase is resumed when it is due, a compacting one a check later", async (t) => {
  const phases = ["pause-requested", "pausing", "compact-requested", "compacting", "paused"] as const;
  const daemon = new FakeDaemon();
  for (const phase of phases) daemon.add(phase, { status: "idle" });
  const { guard } = await setup(t, {
    state: { waiting: phases.map((phase) => waitingAgent(phase, { reason: "early", phase, resumeAfter: inHours(-1) })) },
    daemon,
  });
  assert.deepEqual(daemon.sent.map(({ agentId }) => agentId), phases.filter((phase) => phase !== "compact-requested"));
  await guard.tick();
  assert.equal(daemon.sent.at(-1)?.agentId, "compact-requested");
  assert.equal(daemon.sent.length, phases.length);
  assert.deepEqual((await guard.snapshot()).status.waitingAgents, []);
});

test("a compaction whose start was missed still ends as paused", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("a1");
  const { guard, waiting } = await setup(t, {
    state: { waiting: [waitingAgent("a1", { reason: "early", phase: "compact-requested" })] },
    daemon,
  });
  await guard.onTurnEnded("a1", "claude", "t1", completed, [user("/compact")]);
  assert.equal((await waiting("a1"))?.phase, "paused");
});

test("unknown quota pauses nobody", async (t) => {
  const { guard, daemon } = await setup(t);
  daemon.add("a1");
  await guard.tick();
  daemon.usage.set("a1", []);
  await guard.tick();
  assert.deepEqual(daemon.sent, []);
});

test("one agent's failed reading does not stop the others", async (t) => {
  const { guard, daemon } = await setup(t);
  daemon.add("broken");
  daemon.add("a1");
  t.mock.method(daemon, "agentUsage", async (agentId: string) => {
    if (agentId === "broken") throw new Error("reading failed");
    return [nearLimit()];
  });
  await guard.tick();
  assert.deepEqual(daemon.sent.map(({ agentId }) => agentId), ["a1"]);
  assert.match((await guard.snapshot()).status.lastError ?? "", /reading failed/);
});

test("a pause that Paseo rejected is forgotten", async (t) => {
  const { guard, daemon, waiting } = await setup(t);
  daemon.add("a1");
  daemon.usage.set("a1", [nearLimit()]);
  t.mock.method(daemon, "send", async () => { throw new Error("sendAgentMessage rejected"); });
  await guard.tick();
  assert.equal(await waiting("a1"), undefined);
});

test("a steered pause that was delivered before its send failed is kept, and the agent resumes", async (t) => {
  const { guard, daemon, waiting, passHours } = await setup(t);
  daemon.add("a1");
  daemon.usage.set("a1", [nearLimit()]);
  const send = t.mock.method(daemon, "send", async () => {
    daemon.change("a1", { status: "idle" });
    await guard.onTurnEnded("a1", "claude", "t1", completed, []);
    throw new Error("connection lost");
  });
  await guard.tick();
  assert.equal((await waiting("a1"))?.phase, "paused");
  send.mock.restore();
  passHours(4);
  await guard.tick();
  assert.deepEqual(daemon.sent.map(({ delivery }) => delivery), ["queue"]);
  assert.match(daemon.sent[0].text, /^The provider usage window has reset/);
});

test("a queued pause that was delivered before its send failed is kept", async (t) => {
  const { guard, daemon, waiting } = await setup(t);
  daemon.add("c1", { provider: "cursor" });
  daemon.usage.set("c1", [nearLimit()]);
  t.mock.method(daemon, "send", async () => {
    await guard.onTurnStarted("c1", "t2");
    throw new Error("connection lost");
  });
  await guard.tick();
  assert.equal((await waiting("c1"))?.phase, "pausing");
  await guard.onTurnEnded("c1", "cursor", "t2", completed, []);
  assert.equal((await waiting("c1"))?.phase, "paused");
});

test("a steered pause whose answer was lost is kept, and the agent resumes", async (t) => {
  const { guard, daemon, waiting, passHours } = await setup(t);
  daemon.add("a1");
  daemon.usage.set("a1", [nearLimit()]);
  const send = t.mock.method(daemon, "send", async () => {
    throw new DaemonConnectionError("Connection lost", "DAEMON_CONNECTION_LOST", { outcome: "unknown" });
  });
  await guard.tick();
  daemon.change("a1", { status: "idle" });
  await guard.onTurnEnded("a1", "claude", "t1", completed, []);
  assert.equal((await waiting("a1"))?.phase, "paused");
  send.mock.restore();
  passHours(4);
  await guard.tick();
  assert.deepEqual(daemon.sent.map(({ delivery }) => delivery), ["queue"]);
  assert.match(daemon.sent[0].text, /^The provider usage window has reset/);
});

test("a queued pause whose answer timed out is kept, and the agent resumes", async (t) => {
  const { guard, daemon, waiting, passHours } = await setup(t);
  daemon.add("c1", { provider: "cursor" });
  daemon.usage.set("c1", [nearLimit()]);
  const send = t.mock.method(daemon, "send", async () => {
    throw new DaemonConnectionError("No response", "DAEMON_REQUEST_TIMEOUT");
  });
  await guard.tick();
  await guard.onTurnEnded("c1", "cursor", "t1", completed, []);
  await guard.onTurnStarted("c1", "t2");
  daemon.change("c1", { status: "idle" });
  await guard.onTurnEnded("c1", "cursor", "t2", completed, []);
  assert.equal((await waiting("c1"))?.phase, "paused");
  send.mock.restore();
  passHours(4);
  await guard.tick();
  assert.equal(daemon.sent.length, 1);
  assert.match(daemon.sent[0].text, /^The provider usage window has reset/);
});

test("an agent that changed while its quota was read is not paused", async (t) => {
  const { guard, daemon } = await setup(t);
  const changes = {
    moved: { ...kimiTarget },
    archived: { archivedAt: inHours(0) },
    ended: { status: "idle" },
  } as const;
  for (const id of Object.keys(changes)) daemon.add(id);
  daemon.add("gone");
  t.mock.method(daemon, "agentUsage", async (agentId: string) => {
    if (agentId === "gone") daemon.agents.delete(agentId);
    else daemon.change(agentId, changes[agentId as keyof typeof changes]);
    return [nearLimit()];
  });
  await guard.tick();
  assert.deepEqual(daemon.sent, []);
  assert.deepEqual((await guard.snapshot()).status.waitingAgents, []);
});

test("an agent that moved or was put back to work while its commands were read is not compacted", async (t) => {
  for (const change of ["moved", "resumed"]) {
    const { guard, daemon } = await setup(t, { config: { compactAfterPause: true } });
    t.mock.method(daemon, "commands", async () => {
      if (change === "moved") daemon.change("a1", kimiTarget);
      else await guard.onTurnEnded("a1", "claude", "t2", completed, [user("continue")]);
      return ["compact"];
    });
    await pauseThenEndTurn(guard, daemon);
    assert.equal(daemon.sent.length, 1, change);
  }
});

test("a provider switched off is left alone", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("w1", { status: "idle" });
  const { guard, waiting } = await setup(t, {
    config: { providers: { claude: false }, ...withHandoff({ continueOn: kimi }) },
    state: { waiting: [waitingAgent("w1", { resumeAfter: inHours(-1) })] },
    daemon,
  });
  daemon.add("a1");
  daemon.usage.set("a1", [nearLimit()]);
  await guard.tick();
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  assert.deepEqual([daemon.sent, daemon.switches], [[], []]);
  assert.equal(await waiting("a1"), undefined);
  assert.ok(await waiting("w1"));
});

test("monitoring switched off stops early pauses and resumes, and still lists limit stops", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("w1", { status: "idle" });
  daemon.add("a1");
  daemon.usage.set("a1", [nearLimit()]);
  const { guard, waiting } = await setup(t, {
    config: { enabled: false },
    state: { waiting: [waitingAgent("w1", { resumeAfter: inHours(-1) })] },
    daemon,
  });
  assert.deepEqual(daemon.sent, []);
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  assert.equal((await waiting("a1"))?.reason, "limit");
  daemon.change("a1", { status: "idle" });
  assert.deepEqual((await guard.snapshot()).status.waitingAgents, [
    { agentId: "w1", title: null, resumeAfter: null },
    { agentId: "a1", title: null, resumeAfter: null },
  ], "nothing resumes them while monitoring is off");
});

test("monitoring switched off does not stop the automatic handoff of a waiting agent", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("w1", { status: "idle" });
  await setup(t, {
    config: { enabled: false, ...withHandoff({ continueOn: kimi }) },
    state: { waiting: [waitingAgent("w1")] },
    daemon,
  });
  assert.deepEqual(daemon.switches.map(({ agentId }) => agentId), ["w1"]);
  assert.deepEqual(daemon.sent, []);
});

// Resuming

test("resumes when due, without a reading", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("a1", { status: "idle" });
  t.mock.method(daemon, "hostUsage", async () => { throw new Error("no reading"); });
  const { guard, passHours, waiting, events } = await setup(t, {
    state: { waiting: [waitingAgent("a1", { reason: "early", reportId: "claude" })] },
    daemon,
  });
  assert.equal(daemon.sent.length, 0);
  passHours(1);
  await guard.tick();
  assert.equal(daemon.sent.length, 1);
  assert.equal(daemon.sent[0].delivery, "queue");
  assert.match(daemon.sent[0].text, /^The provider usage window has reset/);
  assert.equal(await waiting("a1"), undefined);
  assert.deepEqual(events, ["resume a1"]);
});

test("resumes an early pause sooner when its report drops below the threshold, but never a limit stop", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("early", { status: "idle" });
  daemon.add("limit", { status: "idle" });
  const early = waitingAgent("early", { reason: "early", reportId: "claude" });
  const { guard, waiting } = await setup(t, { state: { waiting: [early, waitingAgent("limit")] }, daemon });
  assert.deepEqual(daemon.sent, [], "no report");
  daemon.host = [reading(openCodeGo)];
  await guard.tick();
  assert.deepEqual(daemon.sent, [], "another report");
  daemon.host = [reading(claude), { ...reading(claude), status: "stale" }];
  await guard.tick();
  assert.deepEqual(daemon.sent, [], "a stale report");
  daemon.host = [nearLimit()];
  await guard.tick();
  assert.deepEqual(daemon.sent, [], "still at the threshold");
  daemon.host = [reading(claude, { weekly: { usedPct: 100 } })];
  await guard.tick();
  assert.deepEqual(daemon.sent, [], "another window is used up");
  daemon.host = [reading(claude)];
  await guard.tick();
  assert.deepEqual(daemon.sent.map(({ agentId }) => agentId), ["early"]);
  assert.ok(await waiting("limit"));
});

const openCode = { status: "idle", provider: "opencode", model: "opencode-go/kimi-k3.1-pro" } as const;
/** An early pause of an OpenCode agent whose rolling window resets in an hour. An older version saved no window. */
const rollingWait = (changes: Partial<WaitingAgent> = {}) =>
  waitingAgent("a1", { reason: "early", provider: "opencode", reportId: "opencode-go", windowId: "rolling", ...changes });
const rolling = (usedPct: number | null, resetsAt: string | null) => reading(openCodeGo, { rolling: { usedPct, resetsAt } });
const gaps = {
  "has no reset time": rolling(92, null),
  "has no reset time, used up": rolling(100, null),
  "has no used share": rolling(null, inHours(1)),
  "puts the reset too far to pause early": rolling(92, inHours(7)),
  "has no windows": { ...reading(openCodeGo), windows: [] },
  "does not have the window": { ...reading(openCodeGo), windows: [] },
};

for (const [gap, report] of Object.entries(gaps)) {
  for (const [saved, windowId] of [["", "rolling"], [", saved by an older version", undefined]] as const) {
    if (gap === "does not have the window" && !windowId) continue;
    test(`an early pause${saved} does not end early when the reading ${gap}`, async (t) => {
      const daemon = new FakeDaemon();
      daemon.add("a1", openCode);
      daemon.host = [gap === "does not have the window" ? { ...report, windows: rolling(5, inHours(1)).windows.slice(1) } : report];
      const { guard, passHours } = await setup(t, { state: { waiting: [rollingWait({ windowId })] }, daemon });
      assert.deepEqual(daemon.sent, []);
      passHours(1);
      await guard.tick();
      // A reading that moved the reset puts the resume off once more, up to that reset.
      passHours(6);
      await guard.tick();
      assert.equal(daemon.sent.length, 1, "its time always comes");
    });
  }
}

for (const [saved, windowId] of [["", "five_hour"], [", saved by an older version", undefined]] as const) {
  test(`a window too long to pause early does not hold an early pause${saved}`, async (t) => {
    const daemon = new FakeDaemon();
    daemon.add("a1", { status: "idle" });
    daemon.host = [reading(claude, { weekly: { usedPct: 95 } })];
    await setup(t, { state: { waiting: [waitingAgent("a1", { reason: "early", reportId: "claude", windowId })] }, daemon });
    assert.equal(daemon.sent.length, 1);
  });
}

test("an early pause keeps the window that caused it", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("a1");
  daemon.usage.set("a1", [nearLimit()]);
  const { waiting } = await setup(t, { daemon });
  assert.equal((await waiting("a1"))?.windowId, "five_hour");
});

for (const reason of ["early", "limit"] as const) {
  test(`a due resume after a ${reason} stop waits for a reset that moved, while the reading would pause the agent`, async (t) => {
    const daemon = new FakeDaemon();
    daemon.add("a1", openCode);
    daemon.usage.set("a1", [rolling(92, inHours(3))]);
    const { guard, passHours, waiting } = await setup(t, { state: { waiting: [rollingWait({ reason })] }, daemon });
    passHours(1);
    await guard.tick();
    assert.deepEqual(daemon.sent, []);
    assert.equal((await waiting("a1"))?.resumeAfter, inHours(3));
    passHours(2);
    await guard.tick();
    assert.equal(daemon.sent.length, 1, "a reset in the past holds nothing");
  });
}

test("a due resume goes ahead shortly before a reset, and the agent is not paused again", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("a1", openCode);
  daemon.usage.set("a1", [rolling(92, inHours(1.2))]);
  const { guard, passHours, waiting } = await setup(t, { state: { waiting: [rollingWait()] }, daemon });
  passHours(1);
  await guard.tick();
  daemon.change("a1", { status: "running" });
  await guard.tick();
  assert.deepEqual(daemon.sent.map(({ text }) => text), [RESUME_PROMPT]);
  assert.equal(await waiting("a1"), undefined);
});

/** A window without a length that resets in 12 minutes, so shortly before its reset. */
const lateReading = (usedPct: number) => reading(openCodeGo, { rolling: { usedPct, resetsAt: inHours(0.2) } });
const lateWait = () => waitingAgent("a1", { reason: "early", provider: "opencode", reportId: "opencode-go", resumeAfter: inHours(0.2) });

test("shortly before the reset, an early pause still waits while the reading is over the threshold", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("a1", { status: "idle", provider: "opencode", model: "opencode-go/kimi-k3.1-pro" });
  daemon.host = [lateReading(92)];
  const { guard, passHours, waiting } = await setup(t, { state: { waiting: [lateWait()] }, daemon });
  assert.deepEqual(daemon.sent, []);
  passHours(0.2);
  await guard.tick();
  assert.deepEqual(daemon.sent.map(({ text }) => text), [RESUME_PROMPT]);
  assert.equal(await waiting("a1"), undefined);
});

test("shortly before the reset, an early pause ends when the reading is below the threshold", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("a1", { status: "idle", provider: "opencode", model: "opencode-go/kimi-k3.1-pro" });
  daemon.host = [lateReading(89)];
  await setup(t, { state: { waiting: [lateWait()] }, daemon });
  assert.deepEqual(daemon.sent.map(({ agentId }) => agentId), ["a1"]);
});

test("shortly before the reset, a running agent is not paused", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("a1", { provider: "opencode", model: "opencode-go/kimi-k3.1-pro" });
  daemon.usage.set("a1", [lateReading(92)]);
  const { waiting } = await setup(t, { daemon });
  assert.deepEqual(daemon.sent, []);
  assert.equal(await waiting("a1"), undefined);
});

test("resumes after a reset three weeks away, and not before", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("a1", { status: "idle", provider: "opencode", model: "opencode-go/kimi-k3.1-pro" });
  daemon.usage.set("a1", [reading(openCodeGo, { monthly: { usedPct: 100, resetsAt: inHours(21 * 24) } })]);
  const { guard, passHours, waiting } = await setup(t, { daemon });
  await guard.onTurnEnded("a1", "opencode", "t1", limitFailure, []);
  assert.equal((await waiting("a1"))?.resumeAfter, inHours(21 * 24));
  passHours(21 * 24 - 1);
  await guard.tick();
  assert.deepEqual(daemon.sent, []);
  passHours(1);
  await guard.tick();
  assert.equal(daemon.sent.length, 1);
});

/** What stopped three OpenCode agents: a limit message without a reset time, while the reading was minutes old. */
const opencodeAgent = { status: "idle", provider: "opencode", model: "opencode-go/kimi-k3.1-pro" } as const;
const oldReading = () => reading(openCodeGo, { rolling: { usedPct: 46, resetsAt: inHours(0.01) } });
const usedUp = () => reading(openCodeGo, { rolling: { usedPct: 100, resetsAt: inHours(4.5) } });
const RETRY_TEXT = /^The usage limit that stopped you may be over\./;

test("a planned retry waits for the reset that a newer reading shows, and is not a failed retry", async (t) => {
  const { guard, daemon, waiting, passHours, events, saved } = await setup(t);
  for (const id of ["a1", "a2", "a3"]) {
    daemon.add(id, opencodeAgent);
    daemon.usage.set(id, [oldReading()]);
    await guard.onTurnEnded(id, "opencode", "t1", limitFailure, []);
    assert.equal((await waiting(id))?.resumeAfter, inHours(1));
    daemon.usage.set(id, [usedUp()]);
  }
  passHours(1);
  await guard.tick();
  assert.deepEqual(daemon.sent, []);
  assert.deepEqual(events.filter((event) => event.startsWith("resume")), []);
  assert.deepEqual((await saved()).lastResumes, {});
  assert.deepEqual((await saved()).waiting.map(({ resumeAfter, retries }) => [resumeAfter, retries]), Array(3).fill([inHours(4.5), 0]));
  assert.deepEqual((await guard.snapshot()).status.waitingAgents.map(({ resumeAfter }) => resumeAfter), Array(3).fill(inHours(4.5)));
  passHours(3.4);
  await guard.tick();
  assert.deepEqual(daemon.sent, [], "not before the reset");
  passHours(0.1);
  await guard.tick();
  assert.deepEqual(daemon.sent.map(({ agentId, text }) => [agentId, text]), ["a1", "a2", "a3"].map((id) => [id, RESUME_PROMPT]));
});

test("an agent that is not loaded is judged by the host's report of its quota, at the stop and before a retry", async (t) => {
  const { guard, daemon, waiting, passHours } = await setup(t);
  daemon.add("a1", opencodeAgent);
  daemon.host = [reading(claude, { five_hour: { usedPct: 100, resetsAt: inHours(9) } }), oldReading()];
  await guard.onTurnEnded("a1", "opencode", "t1", limitFailure, []);
  assert.equal((await waiting("a1"))?.resumeAfter, inHours(1), "another provider's window does not count");
  daemon.host = [usedUp()];
  passHours(1);
  await guard.tick();
  assert.deepEqual(daemon.sent, []);
  assert.equal((await waiting("a1"))?.resumeAfter, inHours(4.5));

  daemon.add("a2", opencodeAgent);
  await guard.onTurnEnded("a2", "opencode", "t1", limitFailure, []);
  assert.equal((await waiting("a2"))?.resumeAfter, inHours(4.5));
});

test("an agent's own reading counts before the host's, which can be another login", async (t) => {
  const { guard, daemon, passHours } = await setup(t);
  daemon.add("a1", opencodeAgent);
  daemon.usage.set("a1", [reading(openCodeGo)]);
  daemon.host = [usedUp()];
  await guard.onTurnEnded("a1", "opencode", "t1", limitFailure, []);
  passHours(1);
  await guard.tick();
  assert.equal(daemon.sent.length, 1);
});

test("a retry without a known reset does not claim that the window has reset", async (t) => {
  const { guard, daemon, passHours, waiting } = await setup(t);
  daemon.add("a1", opencodeAgent);
  await guard.onTurnEnded("a1", "opencode", "t1", limitFailure, []);
  t.mock.method(daemon, "agentUsage", async () => { throw new Error("no reading"); });
  t.mock.method(daemon, "hostUsage", async () => { throw new Error("no reading"); });
  passHours(1);
  await guard.tick();
  assert.equal(daemon.sent.length, 1);
  assert.match(daemon.sent[0].text, RETRY_TEXT);
  assert.doesNotMatch(daemon.sent[0].text, /has reset/);
  assert.equal(await waiting("a1"), undefined);
});

const weeklyUsedUp = () => reading(claude, { weekly: { usedPct: 100, resetsAt: inHours(48) } });

test("at a known reset, agents whose weekly window is used up wait for that one", async (t) => {
  const ids = ["a1", "a2", "a3"];
  const daemon = new FakeDaemon();
  for (const id of ids) {
    daemon.add(id, { status: "idle" });
    daemon.usage.set(id, [weeklyUsedUp()]);
  }
  const { guard, passHours, saved } = await setup(t, {
    state: { waiting: ids.map((id) => waitingAgent(id, { resetKnown: true })) },
    daemon,
  });
  passHours(1);
  await guard.tick();
  assert.deepEqual(daemon.sent, []);
  assert.deepEqual((await saved()).waiting.map(({ resumeAfter }) => resumeAfter), ids.map(() => inHours(48)));
  passHours(47);
  await guard.tick();
  assert.deepEqual(daemon.sent.map(({ agentId }) => agentId), ids);
});

test("agents of one provider on different logins are each judged by their own reading", async (t) => {
  for (const ids of [["full", "free"], ["free", "full"]]) {
    const daemon = new FakeDaemon();
    for (const id of ids) daemon.add(id, { status: "idle" });
    daemon.usage.set("full", [weeklyUsedUp()]);
    daemon.usage.set("free", [reading(claude)]);
    const { guard, passHours, waiting } = await setup(t, {
      state: { waiting: ids.map((id) => waitingAgent(id, { resetKnown: true })) },
      daemon,
    });
    passHours(1);
    await guard.tick();
    assert.deepEqual(daemon.sent.map(({ agentId }) => agentId), ["free"], ids.join(" first, then "));
    assert.equal((await waiting("full"))?.resumeAfter, inHours(48));
  }
});

test("an early pause that is due also waits for a window that is used up", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("a1", { status: "idle" });
  daemon.usage.set("a1", [weeklyUsedUp()]);
  const { guard, passHours, waiting } = await setup(t, {
    state: { waiting: [waitingAgent("a1", { reason: "early", reportId: "claude" })] },
    daemon,
  });
  passHours(1);
  await guard.tick();
  assert.deepEqual(daemon.sent, []);
  assert.equal((await waiting("a1"))?.resumeAfter, inHours(48));
});

test("at a known reset, an old or failed reading does not hold the agent", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("old", { status: "idle" });
  daemon.add("failed", { status: "idle", provider: "codex", model: "gpt-6-sol" });
  const { guard, passHours } = await setup(t, {
    state: { waiting: [waitingAgent("old", { resetKnown: true }), waitingAgent("failed", { provider: "codex", resetKnown: true })] },
    daemon,
  });
  t.mock.method(daemon, "agentUsage", async (id: string) => {
    if (id === "failed") throw new Error("no reading");
    return [{ ...weeklyUsedUp(), status: "stale" as const }];
  });
  passHours(1);
  await guard.tick();
  assert.deepEqual(daemon.sent.map(({ agentId, text }) => [agentId, text]), [["old", RESUME_PROMPT], ["failed", RESUME_PROMPT]]);
});

test("one provider's agents on models of two vendors are judged by their own quotas", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("go", opencodeAgent);
  daemon.add("openai", { ...opencodeAgent, model: "openai/gpt-6-sol" });
  daemon.usage.set("go", [usedUp()]);
  daemon.usage.set("openai", [reading(codex)]);
  const known = { provider: "opencode", resetKnown: true };
  const { guard, passHours } = await setup(t, {
    state: { waiting: [waitingAgent("go", known), waitingAgent("openai", known)] },
    daemon,
  });
  passHours(1);
  await guard.tick();
  assert.deepEqual(daemon.sent.map(({ agentId }) => agentId), ["openai"]);
});

test("an agent put back to work while its usage is read again gets no resume", async (t) => {
  const { guard, daemon, passHours } = await setup(t);
  daemon.add("a1", opencodeAgent);
  await guard.onTurnEnded("a1", "opencode", "t1", limitFailure, []);
  t.mock.method(daemon, "agentUsage", async () => {
    daemon.change("a1", { status: "running" });
    return null;
  });
  passHours(1);
  await guard.tick();
  assert.deepEqual(daemon.sent, []);
});

test("a waiting agent without a resume time gets one an hour away", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("a1", { status: "idle" });
  const { guard, passHours, waiting } = await setup(t, {
    state: { waiting: [waitingAgent("a1", { resumeAfter: undefined })] },
    daemon,
  });
  assert.equal((await waiting("a1"))?.resumeAfter, inHours(1));
  assert.deepEqual(daemon.sent, []);
  passHours(1);
  await guard.tick();
  assert.equal(daemon.sent.length, 1);
});

test("a due agent that is running is skipped, not dropped", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("a1", { status: "running" });
  daemon.add("a2", { status: "initializing" });
  const due = { resumeAfter: inHours(-1) };
  const { saved } = await setup(t, { state: { waiting: [waitingAgent("a1", due), waitingAgent("a2", due)] }, daemon });
  assert.deepEqual(daemon.sent, []);
  assert.equal((await saved()).waiting.length, 2);
});

test("a reset that passed while the daemon was off resumes the agent once", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("a1", { status: "idle" });
  const { guard, saved } = await setup(t, {
    state: { waiting: [waitingAgent("a1", { resumeAfter: inHours(-5), retries: 2 })] },
    daemon,
  });
  await guard.tick();
  await guard.tick();
  assert.equal(daemon.sent.length, 1);
  const state = await saved();
  assert.deepEqual(state.waiting, []);
  assert.deepEqual(state.lastResumes, { a1: { at: inHours(0), retries: 2 } });
});

test("a resume that cannot be sent leaves the agent waiting", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("a1", { status: "idle" });
  const send = t.mock.method(daemon, "send", async () => { throw new Error("offline"); });
  const { guard, waiting } = await setup(t, { state: { waiting: [waitingAgent("a1", { resumeAfter: inHours(-1) })] }, daemon });
  assert.ok(await waiting("a1"));
  send.mock.restore();
  await guard.tick();
  assert.equal(daemon.sent.length, 1);
  assert.equal(await waiting("a1"), undefined);
});

test("a resumed turn that hits a limit before the send returns keeps the agent waiting", async (t) => {
  const { guard, daemon, waiting, passHours } = await setup(t);
  daemon.add("a1", { status: "idle" });
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  t.mock.method(daemon, "send", async () => {
    await guard.onTurnStarted("a1", "t2");
    await guard.onTurnEnded("a1", "claude", "t2", limitFailure, []);
  });
  passHours(1);
  await guard.tick();
  const entry = await waiting("a1");
  assert.equal(entry?.retries, 1);
  assert.equal(entry?.resumeAfter, inHours(3));
});

test("resume records older than a day are deleted", async (t) => {
  const recent = { at: inHours(-23), retries: 1 };
  const { saved } = await setup(t, { state: { lastResumes: { old: { at: inHours(-25), retries: 3 }, recent } } });
  assert.deepEqual((await saved()).lastResumes, { recent });
});

test("agents moved to another provider by hand, archived or gone are dropped without a message", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("moved", { status: "idle", provider: "opencode" });
  daemon.add("archived", { status: "idle", archivedAt: inHours(-1) });
  const due = { resumeAfter: inHours(-1) };
  const { guard } = await setup(t, {
    state: { waiting: ["moved", "archived", "gone"].map((id) => waitingAgent(id, due)) },
    daemon,
  });
  assert.deepEqual(daemon.sent, []);
  assert.deepEqual((await guard.snapshot()).status.waitingAgents, []);
});

test("shows an agent as waiting only once it has stopped, with its title and resume time", async (t) => {
  const { guard, daemon } = await setup(t);
  daemon.add("a1", { title: "Fix login page" });
  daemon.usage.set("a1", [nearLimit()]);
  await guard.tick();
  assert.equal(daemon.sent.length, 1, "asked to pause");
  assert.deepEqual((await guard.snapshot()).status.waitingAgents, [], "it still works");

  daemon.change("a1", { status: "idle" });
  await guard.onTurnEnded("a1", "claude", "t1", completed, []);
  const stopped = [{ agentId: "a1", title: "Fix login page", resumeAfter: "2026-12-25T17:40:00.000Z" }];
  assert.deepEqual((await guard.snapshot()).status.waitingAgents, stopped);

  daemon.change("a1", { status: "running" });
  assert.deepEqual((await guard.snapshot()).status.waitingAgents, [], "someone put it to work");
});

test("an agent that cannot be read shows as waiting by what the guard last knew", async (t) => {
  const daemon = new FakeDaemon();
  for (const id of ["stopped", "working"]) daemon.add(id);
  const { guard } = await setup(t, {
    state: { waiting: [waitingAgent("stopped"), waitingAgent("working", { phase: "pausing" })] },
    daemon,
  });
  const expected = [{ agentId: "stopped", title: null, resumeAfter: inHours(1) }];
  daemon.agent = async () => { throw new Error("offline"); };
  assert.deepEqual((await guard.snapshot()).status.waitingAgents, expected);
  assert.equal((await guard.snapshot()).status.lastError, null, "reading the status is not a guard error");
  daemon.closed = true;
  assert.deepEqual((await guard.snapshot()).status.waitingAgents, expected);
});

test("a turn hook that removes a waiting agent while a tick is awaiting is respected", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("a1", { status: "idle" });
  const { guard, passHours, waiting } = await setup(t, { state: { waiting: [waitingAgent("a1")] }, daemon });
  passHours(1);
  const agent = daemon.agent.bind(daemon);
  let reads = 0;
  t.mock.method(daemon, "agent", async (agentId: string) => {
    reads += 1;
    // The second read is the one before the resume.
    if (reads === 2) await guard.onTurnEnded("a1", "claude", "t2", completed, [user("continue")]);
    return agent(agentId);
  });
  await guard.tick();
  assert.equal(reads, 2);
  assert.deepEqual(daemon.sent, []);
  assert.equal(await waiting("a1"), undefined);
});

// Limit stops

test("a limit-stopped agent whose user put it back to work is not told to resume", async (t) => {
  const { guard, daemon, waiting, passHours } = await setup(t);
  daemon.add("a1", { status: "idle" });
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  await guard.onTurnEnded("a1", "claude", "t2", completed, [user("I switched you to Opus. Finish the parser and commit.")]);
  assert.equal(await waiting("a1"), undefined);
  passHours(121);
  await guard.tick();
  assert.deepEqual(daemon.sent, []);
});

test("work from another agent also ends the wait of a limit-stopped agent", async (t) => {
  const { guard, daemon, waiting } = await setup(t);
  daemon.add("a1", { status: "idle" });
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  await guard.onTurnEnded("a1", "claude", "t2", completed, [fromAgent("message", "Finish the parser.")]);
  assert.equal(await waiting("a1"), undefined);
});

test("a limit-stopped agent keeps waiting after turns that did not put it back to work", async (t) => {
  const { guard, daemon, waiting } = await setup(t);
  daemon.add("a1", { status: "idle" });
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  const work = [user("Finish the parser.")];
  const turns: Array<[PluginTurnOutcome, TimelineItem[]]> = [
    [completed, []],
    [completed, [{ type: "assistant_message", text: "done" }]],
    [completed, [user("<paseo-system>Agent finished.</paseo-system>")]],
    [completed, [fromAgent("finished", "Finished.")]],
    // Queued by the guard or by compact_self before the limit stop.
    [completed, [user("Usage limit guard: You reached the configured 90% threshold (Session 95%). Pause now.")]],
    [completed, [user("/compact the plan")]],
    [{ kind: "canceled", reason: "stopped" }, work],
    [{ kind: "failed", error: { message: "network" } }, work],
  ];
  for (const [index, [outcome, timeline]] of turns.entries()) {
    await guard.onTurnEnded("a1", "claude", `t${index + 2}`, outcome, timeline);
    assert.ok(await waiting("a1"), `turn ${index}`);
  }
  await guard.onTurnEnded("a1", "claude", "t20", limitFailure, work);
  assert.equal((await waiting("a1"))?.reason, "limit");
});

test("an early pause ends only with an explicit message to continue", async (t) => {
  const daemon = new FakeDaemon();
  daemon.add("a1", { status: "idle" });
  const { guard, waiting } = await setup(t, { state: { waiting: [waitingAgent("a1", { reason: "early" })] }, daemon });
  await guard.onTurnEnded("a1", "claude", "t1", completed, [user("What is the current status?")]);
  assert.ok(await waiting("a1"));
  await guard.onTurnEnded("a1", "claude", "t2", completed, [user("continue")]);
  assert.equal(await waiting("a1"), undefined);
});

test("a resume whose answer was lost is not sent twice once its turn completed", async (t) => {
  for (const reason of ["early", "limit"] as const) {
    const daemon = new FakeDaemon();
    daemon.add("a1", { status: "idle" });
    const send = daemon.send.bind(daemon);
    t.mock.method(daemon, "send", async (...args: Parameters<FakeDaemon["send"]>) => {
      await send(...args);
      throw new DaemonConnectionError("Connection lost", "DAEMON_CONNECTION_LOST", { outcome: "unknown" });
    });
    const { guard, waiting } = await setup(t, {
      state: { waiting: [waitingAgent("a1", { reason, resumeAfter: inHours(-1) })] },
      daemon,
    });
    assert.ok(await waiting("a1"), "kept while nothing shows that it arrived");
    await guard.onTurnEnded("a1", "claude", "t2", completed, [user(daemon.sent[0].text)]);
    assert.equal(await waiting("a1"), undefined);
    await guard.tick();
    assert.equal(daemon.sent.length, 1, reason);
  }
});

test("a resumed turn that completes before the send returns ends the wait once", async (t) => {
  const { guard, daemon, waiting, passHours, events } = await setup(t);
  daemon.add("a1", { status: "idle" });
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  const send = daemon.send.bind(daemon);
  t.mock.method(daemon, "send", async (...args: Parameters<FakeDaemon["send"]>) => {
    await send(...args);
    await guard.onTurnEnded("a1", "claude", "t2", completed, [user(args[1])]);
  });
  passHours(1);
  await guard.tick();
  await guard.tick();
  assert.equal(await waiting("a1"), undefined);
  assert.equal(daemon.sent.length, 1);
  assert.deepEqual(events, ["limit_stop a1", "resume a1"]);
});

test("a second stop soon after a resume backs off", async (t) => {
  const { guard, daemon, waiting, passHours } = await setup(t);
  daemon.add("a1", { status: "idle" });
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  assert.equal((await waiting("a1"))?.resumeAfter, inHours(1));
  passHours(1);
  await guard.tick();
  assert.equal(daemon.sent.length, 1);
  await guard.onTurnEnded("a1", "claude", "t2", limitFailure, []);
  assert.equal((await waiting("a1"))?.resumeAfter, inHours(3));
});

test("after the last retry it notifies once and stops waiting", async (t) => {
  const { guard, daemon, waiting, passHours, notices } = await setup(t);
  daemon.add("a1", { status: "idle" });
  for (const hours of [1, 2, 4, 4, 4, 4, 4]) {
    await guard.onTurnEnded("a1", "claude", null, limitFailure, []);
    assert.deepEqual(notices, []);
    passHours(hours);
    await guard.tick();
  }
  assert.equal(daemon.sent.length, 7);
  await guard.onTurnEnded("a1", "claude", null, limitFailure, []);
  assert.deepEqual(notices, ["a1"]);
  assert.equal(await waiting("a1"), undefined);
  passHours(24);
  await guard.tick();
  assert.deepEqual(notices, ["a1"]);
  assert.equal(daemon.sent.length, 7);
});

test("a limit stop is tracked without a reading", async (t) => {
  const { guard, daemon, waiting } = await setup(t);
  daemon.add("a1", { status: "error" });
  t.mock.method(daemon, "agent", async () => { throw new Error("offline"); });
  t.mock.method(daemon, "agentUsage", async () => { throw new Error("offline"); });
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  assert.equal((await waiting("a1"))?.resumeAfter, inHours(1));
});

test("the outcome alone is enough to track a limit stop, run a handoff and end a pause", async (t) => {
  const { guard, daemon, waiting } = await setup(t);
  const message = "You've hit your session limit. Session limit resets 8pm (UTC)";
  await guard.onTurnEnded("a1", "claude", "t1", { kind: "failed", error: { message } }, []);
  assert.equal((await waiting("a1"))?.resumeAfter, inHours(6));

  daemon.add("a2", { status: "idle" });
  await guard.requestHandOff("a2", { provider: kimi, note: "Go on." });
  await guard.onTurnEnded("a2", "claude", "t1", completed, []);
  assert.equal(daemon.switches.length, 1);

  daemon.add("a3");
  daemon.usage.set("a3", [nearLimit()]);
  await guard.tick();
  await guard.onTurnEnded("a3", "claude", "t1", completed, []);
  assert.equal((await waiting("a3"))?.phase, "paused");
});

test("a limit stop during pausing becomes a limit stop", async (t) => {
  const { guard, daemon, waiting } = await setup(t);
  daemon.add("a1");
  daemon.usage.set("a1", [nearLimit()]);
  await guard.tick();
  assert.equal((await waiting("a1"))?.phase, "pausing");
  daemon.change("a1", { status: "error" });
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  const entry = await waiting("a1");
  assert.equal(entry?.reason, "limit");
  assert.equal(entry?.phase, "paused");
  daemon.host = [reading(claude)];
  await guard.tick();
  assert.equal(daemon.sent.length, 1, "only the pause");
});

test("a turn that ends normally is not a limit stop", async (t) => {
  const { guard, waiting } = await setup(t);
  await guard.onTurnEnded("a1", "claude", "t1", completed, [{ type: "assistant_message", text: "usage limit reached" }]);
  assert.equal(await waiting("a1"), undefined);
});

// Handoffs

test("an agent's handoff switches it after the turn ends", async (t) => {
  const { guard, daemon, saved, events } = await setup(t, { config: withHandoff({ continueOn: kimi, mode: "build", effort: "low" }) });
  daemon.add("a1");
  daemon.usage.set("a1", [nearLimit()]);
  daemon.host = [reading(openCodeGo)];
  const answer = await guard.requestHandOff("a1", { provider: kimi, note: "Run the tests.", effort: "high" });
  assert.match(answer, /^Handoff queued to opencode\/opencode-go\/kimi-k3\.1-pro/);
  assert.doesNotMatch(answer, /unknown|account/);
  assert.deepEqual(daemon.switches, []);

  daemon.change("a1", { status: "idle" });
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  assert.deepEqual(daemon.switches, [{
    agentId: "a1",
    target: { ...kimiTarget, modeId: "build", effort: "high" },
    text: "Run the tests.",
  }]);
  const state = await saved();
  assert.deepEqual(state.waiting, []);
  assert.deepEqual(state.handoffs, [{
    fromAgentId: "a1", toAgentId: "a1", fromProvider: "claude", toProvider: "opencode", at: inHours(0),
  }]);
  assert.equal(state.decisions[0].outcome, `handed off to ${kimi}`);
  assert.deepEqual(events, ["agent_handoff a1"]);
});

test("a requested handoff passes no mode or effort that belongs to another provider", async (t) => {
  const { guard, daemon } = await setup(t, {
    config: { handoff: { handOffStopped: false, continueOn: "cursor/composer", mode: "plan", effort: "low" } },
  });
  daemon.add("a1");
  await guard.requestHandOff("a1", { provider: kimi, note: "Go on." });
  daemon.change("a1", { status: "idle" });
  await guard.onTurnEnded("a1", "claude", "t1", completed, []);
  assert.deepEqual(daemon.switches[0].target, kimiTarget);
});

test("a handoff request is answered with the refusal, or says that the headroom is unknown", async (t) => {
  const { guard, daemon } = await setup(t);
  daemon.add("a1");
  daemon.usage.set("a1", [reading(claude)]);
  assert.match(await guard.requestHandOff("a1", { provider: "opencode", note: "" }), /provider\/model/);
  assert.match(await guard.requestHandOff("a1", { provider: kimi, note: "" }), /^Not queued: no window of yours/);
  assert.match(await guard.requestHandOff("nobody", { provider: kimi, note: "" }), /^Not queued/);
  daemon.usage.set("a1", [nearLimit()]);
  assert.match(await guard.requestHandOff("a1", { provider: kimi, note: "" }), /headroom there is unknown/);
});

test("a handoff request is kept while the agent is still running", async (t) => {
  const { guard, daemon, naps } = await setup(t);
  daemon.add("a1");
  await guard.requestHandOff("a1", { provider: kimi, note: "Go on." });
  await guard.tick();
  assert.equal(naps.count, 0, "a tick does not wait for a running agent");
  await guard.onTurnEnded("a1", "claude", "t1", completed, []);
  assert.ok(naps.count > 0);
  assert.deepEqual(daemon.switches, []);
  daemon.change("a1", { status: "idle" });
  await guard.tick();
  await guard.tick();
  assert.equal(daemon.switches.length, 1);
});

test("a handoff waits for the agent to go idle, also when only the switch says it is running", async (t) => {
  const { guard, daemon, naps } = await setup(t);
  daemon.add("a1");
  await guard.requestHandOff("a1", { provider: kimi, note: "Go on." });
  const refusal = t.mock.method(daemon, "switchProvider", async () => {
    throw new Error("Cannot switch provider while agent a1 is running");
  });
  naps.during = () => {
    if (naps.count === 1) daemon.change("a1", { status: "idle" });
    if (naps.count === 2) refusal.mock.restore();
  };
  await guard.onTurnEnded("a1", "claude", "t1", completed, []);
  assert.equal(naps.count, 2);
  assert.equal(daemon.switches.length, 1);
});

test("Stop cancels what the agent queued, and a failed turn does not", async (t) => {
  const { guard, daemon, saved, events } = await setup(t);
  const stopped: PluginTurnOutcome = { kind: "canceled", reason: "Interrupted" };
  daemon.commandNames = ["compact"];
  for (const id of ["a1", "a2", "a3"]) daemon.add(id, { status: "idle" });
  await guard.requestHandOff("a1", { provider: kimi, note: "Go on." });
  await guard.requestCompact("a2", "the plan", false);
  await guard.onTurnEnded("a1", "claude", "t1", stopped, []);
  await guard.onTurnEnded("a2", "claude", "t1", stopped, []);
  await guard.tick();
  assert.deepEqual([daemon.switches, daemon.sent, events], [[], [], []]);
  assert.deepEqual((await saved()).decisions.map(({ agentId, kind, outcome }) => [agentId, kind, outcome]), [
    ["a2", "compact", "canceled: the turn was stopped"],
    ["a1", "handoff", "canceled: the turn was stopped"],
  ]);
  await guard.requestHandOff("a3", { provider: kimi, note: "Go on." });
  await guard.onTurnEnded("a3", "claude", "t1", { kind: "failed", error: { message: "network" } }, []);
  assert.deepEqual(daemon.switches.map(({ agentId }) => agentId), ["a3"]);
});

test("a request still being checked when the user presses Stop is not queued", async (t) => {
  const { guard, daemon } = await setup(t);
  daemon.commandNames = ["compact"];
  daemon.add("a1", { status: "idle" });
  const stop = () => guard.onTurnEnded("a1", "claude", "t1", { kind: "canceled", reason: "Interrupted" }, []);
  t.mock.method(daemon, "hostUsage", async () => { await stop(); return { fetchedAt: inHours(0), providers: [] }; });
  t.mock.method(daemon, "runningAgents", async () => { await stop(); return []; });
  assert.match(await guard.requestHandOff("a1", { provider: kimi, note: "Go on." }), /^Not queued: .*stopped/);
  assert.match(await guard.requestCompact("a1", "the plan", false), /^Not queued: .*stopped/);
  t.mock.restoreAll();
  t.mock.method(console, "log", () => {});
  await guard.onTurnEnded("a1", "claude", "t2", completed, []);
  assert.deepEqual([daemon.switches, daemon.sent], [[], []]);
});

test("a request is not queued when the user presses Stop while the guard checks whether to stand back", async (t) => {
  let whileChecking = async () => {};
  const { guard, daemon } = await setup(t, { standBack: async () => { await whileChecking(); return false; } });
  daemon.commandNames = ["compact"];
  daemon.add("a1", { status: "idle" });
  whileChecking = () => guard.onTurnEnded("a1", "claude", "t1", { kind: "canceled", reason: "Interrupted" }, []);
  assert.match(await guard.requestHandOff("a1", { provider: kimi, note: "Go on." }), /^Not queued: .*stopped/);
  assert.match(await guard.requestCompact("a1", "the plan", false), /^Not queued: .*stopped/);
  whileChecking = async () => {};
  await guard.onTurnEnded("a1", "claude", "t2", completed, []);
  assert.deepEqual([daemon.switches, daemon.sent], [[], []]);
});

test("a requested handoff that fails is reported, and the turn's limit stop is still tracked", async (t) => {
  const { guard, daemon, notices, saved, waiting, events } = await setup(t);
  daemon.add("a1", { status: "idle" });
  await guard.requestHandOff("a1", { provider: kimi, note: "Go on." });
  t.mock.method(daemon, "switchProvider", async () => { throw new Error("login expired"); });
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  assert.deepEqual(notices, ["a1"]);
  assert.match((await saved()).decisions[0].outcome, /failed: login expired/);
  assert.equal((await waiting("a1"))?.reason, "limit");
  assert.deepEqual(events, ["limit_stop a1"]);
});

test("automatic handoff needs Continue on", async (t) => {
  const { guard, daemon, waiting } = await setup(t, { config: withHandoff({ continueOn: "" }) });
  daemon.add("a1", { status: "idle" });
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  await guard.tick();
  assert.deepEqual(daemon.switches, []);
  assert.ok(await waiting("a1"));
});

test("automatic handoff moves an agent after a limit stop", async (t) => {
  const { guard, daemon, waiting, events } = await setup(t, { config: withHandoff({ continueOn: kimi, mode: "build", effort: "high" }) });
  daemon.add("a1", { status: "idle" });
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  await guard.tick();
  assert.deepEqual(daemon.switches, [{
    agentId: "a1",
    target: { ...kimiTarget, modeId: "build", effort: "high" },
    text: "Continue the task from the last completed step.",
  }]);
  assert.equal(await waiting("a1"), undefined);
  assert.deepEqual(events, ["limit_stop a1", "auto_handoff a1"]);
});

test("automatic handoff also moves an agent that was paused early", async (t) => {
  const { guard, daemon } = await setup(t, { config: withHandoff({ continueOn: kimi }) });
  daemon.add("a1");
  daemon.usage.set("a1", [nearLimit()]);
  await guard.tick();
  assert.deepEqual(daemon.switches, [], "not while it is pausing");
  daemon.change("a1", { status: "idle" });
  await guard.onTurnEnded("a1", "claude", "t1", completed, []);
  assert.equal(daemon.switches.length, 1);
});

test("an automatic handoff that fails or is refused leaves the agent waiting", async (t) => {
  const { guard, daemon, waiting, notices } = await setup(t, { config: withHandoff({ continueOn: kimi }) });
  daemon.add("a1", { status: "idle" });
  const failing = t.mock.method(daemon, "switchProvider", async () => { throw new Error("login expired"); });
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  assert.ok(await waiting("a1"));
  assert.match((await guard.snapshot()).status.lastError ?? "", /login expired/);
  assert.deepEqual(notices, []);
  failing.mock.restore();
  daemon.usable = ["claude"];
  await guard.tick();
  assert.deepEqual(daemon.switches, []);
  assert.ok(await waiting("a1"));
});

/** Paseo moves the agent, then the switch call fails. */
function failAfterMove(t: TestContext, daemon: FakeDaemon, status: "idle" | "running" | "initializing") {
  return t.mock.method(daemon, "switchProvider", async (agentId: string) => {
    daemon.change(agentId, { ...kimiTarget, status });
    throw new Error("first turn rejected");
  });
}

test("an automatic handoff that moves the agent but starts no turn counts as moved, and tells the user", async (t) => {
  const { guard, daemon, waiting, saved, events, notices, noticeTexts } = await setup(t, { config: withHandoff({ continueOn: kimi }) });
  daemon.add("a1", { status: "idle" });
  const switching = failAfterMove(t, daemon, "idle");
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  await guard.tick();
  assert.equal(switching.mock.callCount(), 1);
  assert.equal(await waiting("a1"), undefined);
  assert.deepEqual((await saved()).handoffs.map(({ fromProvider, toProvider }) => [fromProvider, toProvider]), [["claude", "opencode"]]);
  assert.deepEqual(notices, ["a1"]);
  assert.match(noticeTexts[0], /is now on opencode.*has not started.*Send it a message/);
  assert.deepEqual(events, ["limit_stop a1", "auto_handoff a1"]);
});

test("a requested handoff that moves the agent but starts no turn counts as moved, and tells the user once", async (t) => {
  const { guard, daemon, waiting, saved, events, notices, noticeTexts } = await setup(t);
  daemon.add("a1", { status: "idle" });
  await guard.requestHandOff("a1", { provider: kimi, note: "Go on." });
  const switching = failAfterMove(t, daemon, "idle");
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  await guard.tick();
  assert.equal(switching.mock.callCount(), 1);
  assert.equal(await waiting("a1"), undefined, "nothing else runs for that turn");
  const state = await saved();
  assert.equal(state.handoffs.length, 1);
  assert.match(state.decisions[0].outcome, /did not start: first turn rejected/);
  assert.deepEqual(notices, ["a1"]);
  assert.match(noticeTexts[0], /has not started/);
  assert.deepEqual(events, ["agent_handoff a1"]);
});

test("a switch whose answer was lost needs no notice when the agent already runs on the target", async (t) => {
  const { guard, daemon, waiting, saved, notices } = await setup(t, { config: withHandoff({ continueOn: kimi }) });
  daemon.add("a1", { status: "idle" });
  failAfterMove(t, daemon, "running");
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  assert.equal(await waiting("a1"), undefined);
  assert.equal((await saved()).handoffs.length, 1);
  assert.deepEqual(notices, []);
});

test("an agent that is still starting on the target after a failed switch counts as started", async (t) => {
  const { guard, daemon, saved, notices } = await setup(t, { config: withHandoff({ continueOn: kimi }) });
  daemon.add("a1", { status: "idle" });
  failAfterMove(t, daemon, "initializing");
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  assert.equal((await saved()).handoffs.length, 1);
  assert.deepEqual(notices, []);
});

test("an agent that cannot be read after a failed switch keeps waiting", async (t) => {
  const { guard, daemon, waiting, saved, notices } = await setup(t, { config: withHandoff({ continueOn: kimi }) });
  daemon.add("a1", { status: "idle" });
  t.mock.method(daemon, "switchProvider", async () => {
    t.mock.method(daemon, "agent", async () => { throw new Error("offline"); });
    throw new Error("connection lost");
  });
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  assert.ok(await waiting("a1"));
  assert.deepEqual((await saved()).handoffs, []);
  assert.deepEqual(notices, []);
  assert.match((await guard.snapshot()).status.lastError ?? "", /connection lost/);
});

test("an agent being handed off gets no resume from a tick", async (t) => {
  const { guard, daemon, passHours } = await setup(t, { config: withHandoff({ continueOn: kimi }) });
  daemon.add("a1", { status: "idle" });
  const switchProvider = daemon.switchProvider.bind(daemon);
  t.mock.method(daemon, "switchProvider", async (...args: Parameters<FakeDaemon["switchProvider"]>) => {
    passHours(2);
    await guard.tick();
    await switchProvider(...args);
  });
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  assert.deepEqual(daemon.sent, []);
  assert.equal(daemon.switches.length, 1);
});

// The agent's permissions after a handoff

/** A requested handoff of an agent in this mode, run to the end of its turn. */
async function handOffIn(t: TestContext, currentModeId: string | null, config: Partial<AutomationConfig> = {}, provider = kimi) {
  const context = await setup(t, { config });
  context.daemon.add("a1", { currentModeId });
  context.daemon.usable = ["claude", "codex", "opencode", "pi"];
  const answer = await context.guard.requestHandOff("a1", { provider, note: "Go on." });
  context.daemon.change("a1", { status: "idle" });
  await context.guard.onTurnEnded("a1", "claude", "t1", completed, []);
  return { ...context, answer };
}

const modesSwitchedTo = (daemon: FakeDaemon) => daemon.switches.map(({ target }) => target.modeId);

test("a requested handoff keeps within the agent's permissions", async (t) => {
  assert.deepEqual(modesSwitchedTo((await handOffIn(t, "plan")).daemon), ["plan"]);
  assert.deepEqual(modesSwitchedTo((await handOffIn(t, "acceptEdits")).daemon), ["build"]);
  assert.deepEqual(modesSwitchedTo((await handOffIn(t, "bypassPermissions")).daemon), [undefined]);
});

test("the Mode the user set for the target is used as it is, without reading any modes", async (t) => {
  const chosen = { handoff: { ...defaultAutomationConfig.handoff, continueOn: kimi, mode: "build" } };
  const daemon = new FakeDaemon();
  t.mock.method(daemon, "modes", async () => { throw new Error("offline"); });
  const context = await setup(t, { config: chosen, daemon });
  daemon.add("a1", { currentModeId: "plan", status: "idle" });
  await context.guard.requestHandOff("a1", { provider: kimi, note: "Go on." });
  await context.guard.onTurnEnded("a1", "claude", "t1", completed, []);
  assert.deepEqual(modesSwitchedTo(daemon), ["build"]);
});

test("a handoff to a provider with no mode that keeps within the permissions is refused", async (t) => {
  const { answer, daemon } = await handOffIn(t, "plan", {}, "pi/openai/gpt-5.6");
  assert.match(answer, /^Not queued: pi has no permission modes/);
  assert.match(answer, /"Continue on".*"Mode"/);
  assert.match(answer, /another provider, or pause/);
  assert.deepEqual(daemon.switches, []);
});

test("a handoff is refused when the permission modes cannot be read", async (t) => {
  for (const unreadable of ["claude", "opencode"]) {
    const daemon = new FakeDaemon();
    const read = daemon.modes.bind(daemon);
    t.mock.method(daemon, "modes", async (provider: string) => {
      if (provider === unreadable) throw new Error("Provider is not available");
      return read(provider);
    });
    const { guard } = await setup(t, { daemon });
    daemon.add("a1", { currentModeId: "acceptEdits", status: "idle" });
    assert.match(
      await guard.requestHandOff("a1", { provider: kimi, note: "Go on." }),
      /^Not queued: .*could not be read.*Provider is not available/s,
    );
    await guard.onTurnEnded("a1", "claude", "t1", completed, []);
    assert.deepEqual(daemon.switches, []);
  }
});

test("the modes are those of the agent's folder", async (t) => {
  const { guard, daemon } = await setup(t);
  const asked = t.mock.method(daemon, "modes");
  daemon.add("a1", { currentModeId: "acceptEdits", cwd: "/projects/shop", status: "idle" });
  await guard.requestHandOff("a1", { provider: kimi, note: "Go on." });
  assert.deepEqual(asked.mock.calls.map(({ arguments: args }) => args), [["claude", "/projects/shop"], ["opencode", "/projects/shop"]]);
});

test("the agent's mode at the move decides, not the one at the request", async (t) => {
  const { guard, daemon } = await setup(t);
  daemon.add("a1", { currentModeId: "bypassPermissions" });
  await guard.requestHandOff("a1", { provider: kimi, note: "Go on." });
  daemon.change("a1", { status: "idle", currentModeId: "plan" });
  await guard.onTurnEnded("a1", "claude", "t1", completed, []);
  assert.deepEqual(modesSwitchedTo(daemon), ["plan"]);
});

const planSwitch = (value: boolean) => ({ features: [{ type: "toggle" as const, id: "plan_mode", label: "Plan", value }] });

test("the Plan switch as it is at the move decides", async (t) => {
  for (const currentModeId of ["auto", "full-access"]) {
    const { guard, daemon } = await setup(t);
    daemon.usable = ["codex", "claude"];
    daemon.add("a1", { provider: "codex", currentModeId, ...planSwitch(false) });
    await guard.requestHandOff("a1", { provider: "claude/claude-opus-5-6", note: "Go on." });
    daemon.change("a1", { status: "idle", ...planSwitch(true) });
    await guard.onTurnEnded("a1", "codex", "t1", completed, []);
    assert.deepEqual(modesSwitchedTo(daemon), ["plan"], currentModeId);
  }
});

/** A requested handoff of a Claude agent while the modes of one provider cannot be read. */
async function handOffWithout(t: TestContext, unreadable: string, agent: Parameters<FakeDaemon["add"]>[1]) {
  const daemon = new FakeDaemon();
  const read = daemon.modes.bind(daemon);
  t.mock.method(daemon, "modes", async (provider: string) => {
    if (provider === unreadable) throw new Error("Paseo did not answer in time.");
    return read(provider);
  });
  const { guard } = await setup(t, { daemon });
  daemon.add("a1", { status: "idle", ...agent });
  const answer = await guard.requestHandOff("a1", { provider: kimi, note: "Go on." });
  await guard.onTurnEnded("a1", "claude", "t1", completed, []);
  return { answer, modes: modesSwitchedTo(daemon) };
}

test("an agent already known to run unattended moves also when a list cannot be read", async (t) => {
  assert.deepEqual((await handOffWithout(t, "opencode", { currentModeId: "bypassPermissions" })).modes, [undefined]);
  const own = [{ id: "bypassPermissions", label: "Bypass", isUnattended: true }];
  assert.deepEqual((await handOffWithout(t, "claude", { currentModeId: "bypassPermissions", availableModes: own })).modes, [undefined]);
});

test("an agent that is not known to run unattended, or is planning, does not move without the lists", async (t) => {
  // Nothing but the source's list says that this agent runs unattended.
  const unknown = await handOffWithout(t, "claude", { currentModeId: "bypassPermissions" });
  assert.match(unknown.answer, /^Not queued: .*could not be read/s);
  assert.deepEqual(unknown.modes, []);
  const planning = await handOffWithout(t, "opencode", { currentModeId: "bypassPermissions", ...planSwitch(true) });
  assert.match(planning.answer, /^Not queued: .*could not be read/s);
  assert.deepEqual(planning.modes, []);
});

test("a queued handoff that no mode fits any more does not happen, and the user is told", async (t) => {
  const { guard, daemon, notices, noticeTexts, saved, waiting } = await setup(t);
  daemon.usable = ["claude", "codex"];
  daemon.add("a1", { currentModeId: "acceptEdits" });
  assert.match(await guard.requestHandOff("a1", { provider: "codex/gpt-5.6", note: "Go on." }), /^Handoff queued/);
  daemon.change("a1", { status: "idle", currentModeId: "plan" });
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  await guard.tick();
  assert.deepEqual(daemon.switches, []);
  assert.deepEqual(notices, ["a1"]);
  assert.match(noticeTexts[0], /^Handoff failed: .*codex.*"Continue on".*"Mode"/s);
  assert.match((await saved()).decisions[0].outcome, /^failed: /);
  assert.equal((await waiting("a1"))?.reason, "limit", "it is resumed as usual");
});

test("an automatic handoff with an empty Mode keeps within the agent's permissions", async (t) => {
  const { guard, daemon } = await setup(t, { config: withHandoff({ continueOn: kimi }) });
  daemon.add("a1", { currentModeId: "plan", status: "idle" });
  await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
  assert.deepEqual(modesSwitchedTo(daemon), ["plan"]);
});

test("an automatic handoff that no mode fits pauses and resumes the agent as usual", async (t) => {
  // Pi has no modes, and OpenCode's only mode that allows no more is for planning.
  for (const continueOn of ["pi/openai/gpt-5.6", kimi]) {
    const { guard, daemon, waiting, notices, passHours } = await setup(t, { config: withHandoff({ continueOn }) });
    daemon.usable = ["claude", "opencode", "pi"];
    daemon.add("a1", { currentModeId: "default", status: "idle" });
    await guard.onTurnEnded("a1", "claude", "t1", limitFailure, []);
    await guard.tick();
    assert.deepEqual(daemon.switches, [], continueOn);
    assert.ok(await waiting("a1"), continueOn);
    assert.deepEqual(notices, []);
    passHours(2);
    await guard.tick();
    assert.equal(daemon.sent.length, 1, continueOn);
  }
});

// The agent's own compaction

test("an agent's compaction is queued when its turn ends", async (t) => {
  const { guard, daemon, saved, events } = await setup(t);
  daemon.commandNames = ["compact"];
  daemon.add("a1");
  daemon.add("child", { labels: { "paseo.parent-agent-id": "a1" } });
  assert.match(await guard.requestCompact("a1", "the plan", false), /^Not queued: 1 of your subagents/);
  assert.match(await guard.requestCompact("a1", "the plan", true), /^Compaction queued/);
  await guard.onTurnEnded("a1", "claude", "t1", completed, []);
  await guard.onTurnEnded("a1", "claude", "t2", completed, []);
  assert.deepEqual(daemon.sent, [{ agentId: "a1", text: "/compact the plan", delivery: "queue" }]);
  assert.equal((await saved()).decisions[0].outcome, "compact sent");
  assert.deepEqual(events, ["agent_compact a1"]);
});

test("a compaction is refused at once where the provider cannot compact", async (t) => {
  const { guard, daemon } = await setup(t);
  daemon.add("a1", { provider: "cursor" });
  daemon.add("x1", { provider: "codex" });
  assert.match(await guard.requestCompact("a1", "the plan", true), /^Not queued: cursor has no \/compact/);
  assert.match(await guard.requestCompact("nobody", "the plan", true), /^Not queued/);
  assert.match(await guard.requestCompact("x1", "the plan", true), /^Compaction queued/);
  await guard.onTurnEnded("a1", "cursor", "t1", completed, []);
  await guard.onTurnEnded("x1", "codex", "t1", completed, []);
  assert.deepEqual(daemon.sent.map(({ agentId }) => agentId), ["x1"]);
});

// The loop

test("start does not wait for the first tick, and a tick never overlaps itself", async (t) => {
  const daemon = new FakeDaemon();
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let enter = () => {};
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const running = t.mock.method(daemon, "runningAgents", async () => {
    enter();
    await held;
    return [];
  });
  const directory = await mkdtemp(join(tmpdir(), "guard-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const guard = new UsageAutomation({
    daemon, state: new StateFile(join(directory, "automation.json")), recordEvent: () => {}, notify: async () => {},
  });
  await guard.start();
  assert.equal((await guard.snapshot()).status.lastCheckAt, null);
  const ticks = [guard.tick(), guard.tick()];
  await entered;
  const stopping = guard.stop();
  release();
  await Promise.all([...ticks, stopping]);
  assert.equal(running.mock.callCount(), 1);
  assert.ok((await guard.snapshot()).status.lastCheckAt, "stop waited for the tick");
  assert.equal(daemon.closed, true);
  await guard.tick();
  assert.equal(running.mock.callCount(), 1);
});

test("stop ends a tick that still waits for a connection", async (t) => {
  t.mock.method(console, "error", () => {});
  const directory = await mkdtemp(join(tmpdir(), "guard-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const daemon = new FakeDaemon();
  // Like the real client, which keeps trying until it is closed.
  let giveUp = (_error: Error) => {};
  const connect = t.mock.method(daemon, "connect", () => new Promise<void>((_resolve, reject) => { giveUp = reject; }));
  t.mock.method(daemon, "connected", () => false);
  t.mock.method(daemon, "close", async () => giveUp(new Error("Daemon client closed")));
  const guard = new UsageAutomation({
    daemon, state: new StateFile(join(directory, "automation.json")), recordEvent: () => {}, notify: async () => {},
  });
  await guard.start();
  while (connect.mock.callCount() === 0) await new Promise((resolve) => setImmediate(resolve));
  await guard.stop();
  assert.ok((await guard.snapshot()).status.lastCheckAt, "the tick ended");
});

test("a guard stopped before it started leaves the saved file alone", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "guard-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "automation.json");
  await writeFile(path, "kept");
  await new UsageAutomation({
    daemon: new FakeDaemon(), state: new StateFile(path), recordEvent: () => {}, notify: async () => {},
  }).stop();
  assert.equal(await readFile(path, "utf8"), "kept");
});

test("an unreadable state file is shown, kept, and replaced only by saving the settings", async (t) => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  const directory = await mkdtemp(join(tmpdir(), "guard-"));
  const path = join(directory, "automation.json");
  await writeFile(path, "{");
  const state = new StateFile(path);
  const guard = new UsageAutomation({ daemon: new FakeDaemon(), state, recordEvent: () => {}, notify: async () => {} });
  t.after(async () => {
    await guard.stop();
    await rm(directory, { recursive: true, force: true });
  });
  await guard.start();
  await guard.tick();
  assert.ok(state.blocked);
  assert.ok((await guard.snapshot()).status.lastError?.includes(state.blocked));
  assert.equal(await readFile(path, "utf8"), "{");
  const snapshot = await guard.saveConfig({ ...defaultAutomationConfig, thresholdPct: 70 });
  assert.equal(snapshot.status.lastError, null);
  assert.equal(JSON.parse(await readFile(path, "utf8")).config.thresholdPct, 70);
});

test("a service that is down is part of the last error until it recovers", async (t) => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  const directory = await mkdtemp(join(tmpdir(), "guard-"));
  const failures = ["The tools server is down."];
  const daemon = new FakeDaemon();
  const guard = new UsageAutomation({
    daemon, state: new StateFile(join(directory, "automation.json")), recordEvent: () => {}, notify: async () => {},
    serviceFailures: () => failures,
  });
  t.after(async () => {
    await guard.stop();
    await rm(directory, { recursive: true, force: true });
  });
  await guard.start();
  await guard.tick();
  assert.equal((await guard.snapshot()).status.lastError, "The tools server is down.");
  const reading = t.mock.method(daemon, "runningAgents", async () => { throw new Error("offline"); });
  await guard.tick();
  assert.equal((await guard.snapshot()).status.lastError, "offline\nThe tools server is down.");
  reading.mock.restore();
  failures.length = 0;
  await guard.tick();
  assert.equal((await guard.snapshot()).status.lastError, null);
});

test("usedBy names the providers of the running agents behind each report", async (t) => {
  const { guard, daemon } = await setup(t);
  daemon.add("a1");
  daemon.add("a2");
  daemon.add("o1", { provider: "opencode" });
  daemon.add("o2", { provider: "opencode" });
  daemon.add("unknown", { provider: "cursor" });
  daemon.add("idle", { provider: "pi", status: "idle" });
  daemon.usage.set("a1", [reading(claude)]);
  daemon.usage.set("a2", [reading(claude)]);
  daemon.usage.set("o1", [reading(openCodeGo)]);
  daemon.usage.set("o2", [reading(claude)]);
  daemon.usage.set("idle", [reading(claude)]);
  assert.deepEqual(await guard.usedBy(), { claude: ["claude", "opencode"], "opencode-go": ["opencode"] });
  assert.deepEqual(await guard.ownUsage("unknown"), []);
});
