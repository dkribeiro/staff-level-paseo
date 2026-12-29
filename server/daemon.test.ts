import type { PaseoAgent } from "@getpaseo/client";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import test from "node:test";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import { daemonClient, outcomeUnknown, PaseoDaemon, type DaemonCalls } from "./daemon.ts";
import { claude, tokenCard } from "./fixtures/reports.ts";

async function unexpected(): Promise<never> {
  throw new Error("unexpected daemon call");
}

function fakeClient(overrides: Partial<DaemonCalls>): DaemonCalls {
  return {
    connect: unexpected,
    close: unexpected,
    getConnectionState: () => ({ status: "connected" }),
    listUsageReports: unexpected,
    fetchAgent: unexpected,
    fetchAgents: unexpected,
    listCommands: unexpected,
    sendMessage: unexpected,
    switchAgentProvider: unexpected,
    getProvidersSnapshot: unexpected,
    listPlugins: unexpected,
    listProviderModes: unexpected,
    scheduleList: unexpected,
    scheduleUpdate: unexpected,
    ...overrides,
  };
}

test("usage reads never force a refresh and never include our own token card", async () => {
  const asked: unknown[] = [];
  const daemon = new PaseoDaemon(fakeClient({
    listUsageReports: async (options) => {
      asked.push(options);
      return { requestId: "r", reports: [claude, tokenCard, { ...tokenCard, sourceId: "staff-level-paseo" }] };
    },
  }));
  assert.deepEqual((await daemon.hostUsage()).providers.map((p) => p.id), ["claude"]);
  assert.deepEqual((await daemon.agentUsage("a1"))?.map((p) => p.id), ["claude"]);
  assert.deepEqual(asked, [{}, { agentId: "a1" }]);
});

test("an agent Paseo does not know has no reading, and other failures surface", async () => {
  const failing = (message: string) => new PaseoDaemon(fakeClient({
    listUsageReports: async () => { throw new Error(message); },
  }));
  assert.equal(await failing("Unknown agent: a1").agentUsage("a1"), null);
  await assert.rejects(failing("Update the host to see usage.").agentUsage("a1"), /Update the host/);
  await assert.rejects(failing("Unknown agent: a1").hostUsage(), /Unknown agent/);
});

test("send passes the delivery as the active turn behavior", async () => {
  const sent: unknown[] = [];
  const daemon = new PaseoDaemon(fakeClient({
    sendMessage: async (...args) => {
      sent.push(args);
      return {};
    },
  }));
  await daemon.send("a1", "pause", "steer");
  await daemon.send("a1", "resume", "queue");
  assert.deepEqual(sent, [
    ["a1", "pause", { activeTurnBehavior: "steer" }],
    ["a1", "resume", { activeTurnBehavior: "queue" }],
  ]);
});

test("a switch passes effort as the thinking option, a mode only when set, and no turn behavior", async () => {
  const switched: unknown[] = [];
  const daemon = new PaseoDaemon(fakeClient({
    switchAgentProvider: async (...args) => {
      switched.push(args);
      return {};
    },
  }));
  await daemon.switchProvider("a1", { provider: "codex", model: "gpt", modeId: "auto", effort: "high" }, "go");
  await daemon.switchProvider("a1", { provider: "codex", model: "gpt", modeId: "" }, "go");
  assert.deepStrictEqual(switched, [
    ["a1", { provider: "codex", model: "gpt", modeId: "auto", thinkingOptionId: "high", text: "go" }],
    ["a1", { provider: "codex", model: "gpt", text: "go" }],
  ]);
});

test("a provider's modes are read for a folder, and Paseo's error is not taken for no modes", async () => {
  const asked: unknown[] = [];
  let error: string | null = null;
  const daemon = new PaseoDaemon(fakeClient({
    listProviderModes: async (...args) => {
      asked.push(args);
      const fetchedAt = "2026-12-25T14:00:00.000Z";
      return { provider: "codex", requestId: "r1", fetchedAt, error, ...(error ? {} : { modes: [{ id: "auto", label: "Auto" }] }) };
    },
  }));
  assert.deepEqual(await daemon.modes("codex", "/work"), [{ id: "auto", label: "Auto" }]);
  assert.deepEqual(asked, [["codex", { cwd: "/work" }]]);
  error = "Provider codex is not available";
  await assert.rejects(daemon.modes("codex", "/work"), /codex is not available/);
});

function agent(id: string): PaseoAgent {
  return {
    id,
    provider: "claude",
    cwd: "/work",
    model: null,
    createdAt: "2026-12-25T12:00:00.000Z",
    updatedAt: "2026-12-25T12:00:00.000Z",
    lastUserMessageAt: null,
    status: "running",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: null,
    labels: {},
  };
}

test("running agents are read across every page", async () => {
  const cursors: Array<string | undefined> = [];
  const page = (id: string, nextCursor: string | null) => ({
    requestId: "r",
    entries: [{ agent: agent(id), project: null }],
    pageInfo: { nextCursor, prevCursor: null, hasMore: nextCursor !== null },
  });
  const daemon = new PaseoDaemon(fakeClient({
    fetchAgents: async (options) => {
      cursors.push(options.page?.cursor);
      return options.page?.cursor ? page("a2", null) : page("a1", "next");
    },
  }));
  assert.deepEqual((await daemon.runningAgents()).map((a) => a.id), ["a1", "a2"]);
  assert.deepEqual(cursors, [undefined, "next"]);
});

test("a provider is usable when enabled and not unavailable", async () => {
  const daemon = new PaseoDaemon(fakeClient({
    getProvidersSnapshot: async () => ({
      requestId: "r",
      generatedAt: "2026-12-25T12:00:00.000Z",
      entries: [
        { provider: "claude", label: "Claude", enabled: true, status: "ready" },
        { provider: "codex", enabled: true, status: "unavailable" },
        { provider: "goose", label: "Goose", enabled: false, status: "ready" },
      ],
    }),
  }));
  assert.deepEqual(await daemon.providers(), [
    { id: "claude", label: "Claude", usable: true },
    { id: "codex", label: "codex", usable: false },
    { id: "goose", label: "Goose", usable: false },
  ]);
});

test("a failed call's outcome is unknown only when the request may have arrived", () => {
  assert.equal(outcomeUnknown(new DaemonConnectionError("Connection lost", "DAEMON_CONNECTION_LOST", { outcome: "unknown" })), true);
  assert.equal(outcomeUnknown(new DaemonConnectionError("No response", "DAEMON_REQUEST_TIMEOUT")), true);
  assert.equal(outcomeUnknown(new DaemonConnectionError("Transport not connected")), false);
  assert.equal(outcomeUnknown(new Error("sendAgentMessage rejected")), false);
});

test("without an answer from the daemon, connecting and listing plugins end in time", async () => {
  const never = () => new Promise<never>(() => {});
  const offline = new PaseoDaemon(fakeClient({ connect: never, getConnectionState: () => ({ status: "connecting", attempt: 0 }) }), 5);
  await assert.rejects(offline.connect(), /did not answer in time/);
  await assert.rejects(offline.plugins(), /did not answer in time/);
  const mute = new PaseoDaemon(fakeClient({ listPlugins: never, listProviderModes: never }), 5);
  await assert.rejects(mute.plugins(), /did not answer in time/);
  await assert.rejects(mute.modes("claude", "/work"), /did not answer in time/);
});

test("the real client gives up in time on a server that accepts and never answers", async (t) => {
  const server = createServer(() => {});
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const before = process.env.PASEO_DAEMON_URL;
  process.env.PASEO_DAEMON_URL = `ws://127.0.0.1:${address.port}/ws`;
  const daemon = new PaseoDaemon(daemonClient(), 200);
  t.after(async () => {
    if (before === undefined) delete process.env.PASEO_DAEMON_URL;
    else process.env.PASEO_DAEMON_URL = before;
    await daemon.close();
    server.close();
  });
  await assert.rejects(daemon.plugins(), /did not answer in time/);
});

const NEW_AGENT = { provider: "claude", cwd: "/work", modeId: "plan", title: "SECRET title", systemPrompt: "SECRET rules" };
const schedule = (id: string, changes: object = {}) => ({
  id, name: "Nightly", prompt: "SECRET prompt", cadence: { type: "cron", expression: "0 3 * * *", timezone: "UTC" },
  target: { type: "new-agent", config: NEW_AGENT }, status: "active", createdAt: "a", updatedAt: "a",
  nextRunAt: "2026-12-28T03:00:00.000Z", lastRunAt: null, pausedAt: null, expiresAt: null, maxRuns: 5, ...changes,
});
type Calls = Partial<DaemonCalls>;

test("schedules that start an agent are read without their prompt and other texts", async () => {
  const schedules = [
    schedule("s1"),
    schedule("s2", { name: null, status: "paused", nextRunAt: null, target: { type: "new-agent", config: { ...NEW_AGENT, model: "small" } } }),
    schedule("done", { status: "completed" }),
    schedule("beat", { target: { type: "agent", agentId: "a1" } }),
  ];
  const daemon = new PaseoDaemon(fakeClient({ scheduleList: async () => ({ requestId: "r", schedules, error: null }) } as unknown as Calls));
  const found = await daemon.newAgentSchedules();
  assert.deepEqual(found, [
    { id: "s1", name: "Nightly", provider: "claude", model: null, paused: false, nextRunAt: "2026-12-28T03:00:00.000Z" },
    { id: "s2", name: null, provider: "claude", model: "small", paused: true, nextRunAt: null },
  ]);
  assert.doesNotMatch(JSON.stringify(found), /SECRET/);
});

test("setting a schedule's model leaves its prompt, cadence, folder, mode and the rest as they were", async () => {
  const saved = new Map([["s1", { ...schedule("s1"), runs: [] as unknown[] }]]);
  const sent: unknown[] = [];
  // As Paseo 0.22.4 does it: only a field that is sent changes (schedule/service.ts, update and applyNewAgentConfig).
  const scheduleUpdate = async (options: Record<string, unknown>) => {
    sent.push(options);
    const { id, newAgentConfig, ...fields } = options as { id: string; newAgentConfig?: object };
    const before = saved.get(id)!;
    const after = { ...before, ...fields, target: { ...before.target, config: { ...before.target.config, ...newAgentConfig } }, updatedAt: "b" };
    saved.set(id, after);
    return { requestId: "r", schedule: after, error: null };
  };
  const daemon = new PaseoDaemon(fakeClient({ scheduleUpdate } as unknown as Calls));
  const before = structuredClone(saved.get("s1")!);
  await daemon.setScheduleModel("s1", "small");
  assert.deepEqual(sent, [{ id: "s1", newAgentConfig: { model: "small" } }]);
  assert.deepEqual(saved.get("s1"), {
    ...before, target: { ...before.target, config: { ...before.target.config, model: "small" } }, updatedAt: "b",
  });
});

test("a schedule that cannot be read or changed says so, without what Paseo answered", async () => {
  const refused = async () => { throw new Error("bad SECRET prompt"); };
  const failing = new PaseoDaemon(fakeClient({ scheduleList: refused, scheduleUpdate: refused } as unknown as Calls));
  await assert.rejects(failing.newAgentSchedules(), (error: Error) => !/SECRET/.test(`${error.message} ${error.stack} ${String(error.cause)}`));
  await assert.rejects(failing.setScheduleModel("s1", "m"), (error: Error) => /paseo schedule update s1 --model m/.test(error.message) && !/SECRET/.test(error.message));
  const unchanged = new PaseoDaemon(fakeClient({ scheduleUpdate: async () => ({ requestId: "r", schedule: null, error: "no" }) } as unknown as Calls));
  await assert.rejects(unchanged.setScheduleModel("s1", "m"), /did not change the schedule/);
});
