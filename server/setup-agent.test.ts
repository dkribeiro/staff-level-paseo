import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PaseoAgentCreateOptions } from "@getpaseo/client";
import { SetupAgent, SETUP_TOOLS, type SavedRequest, type SetupAgentDeps } from "./setup-agent.ts";

const choice = { provider: "claude", model: "small", effort: "low" };
const HOUR = 3_600_000;
const completed = { kind: "completed" } as const;

interface FakeAgent { status: string; archivedAt: string | null; lastError?: string }

async function setup(t: TestContext, { profiles = {}, ...changes }: Partial<SetupAgentDeps> & { profiles?: object } = {}) {
  t.mock.method(console, "error", () => {});
  const dataDir = await mkdtemp(join(tmpdir(), "setup-agent-"));
  const opened: SetupAgent[] = [];
  t.after(async () => {
    await Promise.all(opened.map((agent) => agent.stop()));
    await rm(dataDir, { recursive: true });
  });
  const agents = new Map<string, FakeAgent>();
  const created: PaseoAgentCreateOptions[] = [];
  const answered: string[] = [];
  const sent: unknown[][] = [];
  const clock = { now: Date.parse("2026-12-27T00:00:00Z"), completed: false };
  /** What Paseo waits for before it answers a look at an agent. */
  const paseoIs = { ready: Promise.resolve() };
  /** What the agent asks permission for in its next turn. */
  const asks: object[] = [];
  const ref = (id: string) => ({
    id,
    send: async (...args: unknown[]) => { sent.push([id, ...args]); },
    refresh: async () => {
      await paseoIs.ready;
      return agents.has(id) ? { agent: { id, ...agents.get(id) } } : null;
    },
    archive: async () => { agents.get(id)!.archivedAt = "now"; return { archivedAt: "now" }; },
    waitForFinish: async () => (asks.length > 0
      ? { status: "permission", final: { pendingPermissions: asks.slice(0, 1) } }
      : { status: "idle", final: null }),
    respondToPermission: async ({ response }: { response: { behavior: string; message?: string } }) => {
      asks.shift();
      answered.push(`${response.behavior} ${response.message ?? ""}`.trim());
    },
  });
  const paseo = {
    config: { get: async () => ({ config: { providers: profiles } }) },
    providers: { listModes: async () => ({ modes: [] }) },
    agents: {
      ref,
      async create(options: PaseoAgentCreateOptions) {
        created.push(options);
        const id = `agent-${created.length}`;
        agents.set(id, { status: "running", archivedAt: null });
        return ref(id);
      },
    },
  } as unknown as SetupAgentDeps["paseo"];
  const open = async () => {
    const agent = new SetupAgent({
      paseo, dataDir, completed: async () => clock.completed, now: () => clock.now, archiveDelayMs: 5,
      providers: async () => [
        { provider: "claude", label: "Claude", models: [{ id: "small", label: "Small", efforts: ["low"] }] },
        { provider: "gem", label: "Gem", models: [{ id: "g", label: "G" }] },
      ],
      ...changes,
    });
    opened.push(agent);
    await agent.load();
    return agent;
  };
  return { open, agents, created, answered, sent, asks, clock, paseoIs };
}

async function until(done: () => boolean): Promise<void> {
  while (!done()) await new Promise((resolve) => setTimeout(resolve, 2));
}

/** The agent asks its first question, and the developer answers it. */
async function firstAnswer(agent: SetupAgent): Promise<void> {
  await agent.admits("agent-1");
  await agent.onTurnEnded("agent-1", completed);
  await agent.onTurnStarted("agent-1");
}

test("nothing starts before the developer asks for it", async (t) => {
  const { open, created } = await setup(t);
  assert.equal(await (await open()).read(), null);
  assert.equal(created.length, 0);
});

test("the agent is hidden, limited to the setup tools and beside no files", async (t) => {
  const { open, created } = await setup(t);
  const status = await (await open()).start(choice);
  assert.deepEqual(status, { agentId: "agent-1", state: "active", message: null, saves: 0, requests: [] });
  const [{ config, background, metadata, cwd, prompt }] = created as [PaseoAgentCreateOptions];
  assert.equal(config.provider, "claude/small");
  assert.equal(config.thinkingOptionId, "low");
  assert.equal(config.toolPolicy?.unmatched, "deny");
  assert.deepEqual(config.toolPolicy?.preapproved.map((grant) => grant.kind === "mcp" && grant.tool), [...SETUP_TOOLS]);
  assert.match(config.toolPolicy?.denyMessage ?? "", /write it in the chat/);
  assert.deepEqual([background, metadata], [true, { "staff-level-paseo.job": "setup" }]);
  assert.match(cwd, /setup-agent$/);
  for (const tool of SETUP_TOOLS) assert.match(prompt ?? "", new RegExp(tool));
});

test("only a listed provider, model and effort can start it", async (t) => {
  const { open, created } = await setup(t);
  const agent = await open();
  await assert.rejects(agent.start({ ...choice, provider: "other" }), /not available/);
  await assert.rejects(agent.start({ ...choice, model: "big" }), /not available/);
  await assert.rejects(agent.start({ ...choice, effort: "max" }), /effort/);
  assert.equal(created.length, 0);
});

test("there is one at a time, also for two presses at once", async (t) => {
  const { open, created } = await setup(t);
  const agent = await open();
  const [one, two] = await Promise.all([agent.start(choice), agent.start(choice)]);
  assert.equal(one.agentId, two.agentId);
  assert.equal((await agent.start(choice)).agentId, one.agentId);
  assert.equal(created.length, 1);
});

test("a reload of the plugin finds it again, and its tools still work", async (t) => {
  const { open, agents } = await setup(t);
  const first = await open();
  await first.start(choice);
  await first.stop();
  assert.equal(agents.get("agent-1")?.archivedAt, null);
  const second = await open();
  assert.equal(second.atWork(), "agent-1");
  assert.equal((await second.read())?.state, "active");
  assert.equal(await second.admits("agent-1"), true);
});

test("the tools answer only the agent at work", async (t) => {
  const { open } = await setup(t);
  const agent = await open();
  assert.equal(await agent.admits("agent-1"), false);
  await agent.start(choice);
  assert.equal(await agent.admits("agent-1"), true);
  assert.equal(await agent.admits("other"), false);
  assert.equal(await agent.admits(null), false);
  await agent.end("closed");
  assert.equal(await agent.admits("agent-1"), false);
});

test("it ends after the turn with its summary, not during it", async (t) => {
  const { open, agents, clock } = await setup(t);
  const agent = await open();
  await agent.start(choice);
  await firstAnswer(agent);
  clock.completed = true;
  agent.finish();
  assert.equal((await agent.read())?.state, "active");
  await agent.onTurnEnded("agent-1", completed);
  assert.equal((await agent.read())?.state, "finished");
  await until(() => agents.get("agent-1")?.archivedAt === "now");
});

test("a turn that ends with a question leaves the chat open, also when no setup question is open any more", async (t) => {
  const { open, agents, clock } = await setup(t);
  const agent = await open();
  await agent.start(choice);
  await firstAnswer(agent);
  clock.completed = true;
  agents.get("agent-1")!.status = "idle";
  for (let turn = 0; turn < 2; turn += 1) {
    await agent.onTurnEnded("agent-1", completed);
    assert.equal((await agent.read())?.state, "active");
    assert.equal(await agent.admits("agent-1"), true);
    await agent.onTurnStarted("agent-1");
  }
  assert.equal(agents.get("agent-1")?.archivedAt, null);
});

test("when the form answers the last question, the agent still waits, to give its summary", async (t) => {
  const { open, agents, clock } = await setup(t);
  const agent = await open();
  await agent.start(choice);
  await firstAnswer(agent);
  await agent.onTurnEnded("agent-1", completed);
  agents.get("agent-1")!.status = "idle";
  clock.completed = true;
  assert.equal((await agent.read())?.state, "active");
  clock.now += 25 * HOUR;
  const status = await agent.read();
  assert.equal(status?.state, "ended", "but not for ever");
  assert.doesNotMatch(status?.message ?? "", /start again/, "nothing is open");
  assert.match(status?.message ?? "", /saved/);
});

test("a developer who writes on after the agent finished keeps the chat", async (t) => {
  const { open, agents } = await setup(t);
  const agent = await open();
  await agent.start(choice);
  await firstAnswer(agent);
  agents.get("agent-1")!.status = "idle";
  agent.finish();
  await agent.onTurnEnded("agent-1", { kind: "canceled", reason: "user" });
  assert.equal((await agent.read())?.state, "active");
  await agent.onTurnStarted("agent-1");
  await agent.onTurnEnded("agent-1", completed);
  assert.equal((await agent.read())?.state, "active");
});

test("the start of a turn that is handled late does not undo that turn's finish", async (t) => {
  const { open, paseoIs } = await setup(t);
  const agent = await open();
  await agent.start(choice);
  await firstAnswer(agent);
  await agent.onTurnEnded("agent-1", completed);
  let answer = () => {};
  paseoIs.ready = new Promise((resolve) => { answer = resolve; });
  const reading = agent.read();
  const started = agent.onTurnStarted("agent-1");
  agent.finish();
  answer();
  await Promise.all([reading, started]);
  await agent.onTurnEnded("agent-1", completed);
  assert.equal((await agent.read())?.state, "finished");
});

test("the agent has heard the developer only once a turn started after its first one", async (t) => {
  const { open, agents } = await setup(t);
  const first = await open();
  await first.start(choice);
  await first.onTurnStarted("agent-1");
  await first.admits("agent-1");
  assert.equal(first.heardDeveloper(), false);
  await first.stop();
  // The first turn ends while the plugin reloads.
  agents.get("agent-1")!.status = "idle";
  const second = await open();
  await second.read();
  assert.equal(second.heardDeveloper(), false);
  await second.onTurnStarted("agent-1");
  assert.equal(second.heardDeveloper(), true);
  await second.stop();
  assert.equal((await open()).heardDeveloper(), true);
});

test("the screen hears of the end before Paseo closes the agent, and a stop of the plugin does not leave it open", async (t) => {
  const { open, agents } = await setup(t, { archiveDelayMs: 60_000 });
  const agent = await open();
  await agent.start(choice);
  await firstAnswer(agent);
  agent.finish();
  await agent.onTurnEnded("agent-1", completed);
  assert.deepEqual([(await agent.read())?.state, agents.get("agent-1")?.archivedAt], ["finished", null]);
  assert.equal(await agent.admits("agent-1"), false);
  await agent.stop();
  assert.equal(agents.get("agent-1")?.archivedAt, "now");
});

test("the chat that the developer ends is closed at once, and says what is saved", async (t) => {
  const { open, agents, clock } = await setup(t);
  const agent = await open();
  await agent.start(choice);
  assert.match((await agent.end("closed"))?.message ?? "", /start again/);
  assert.equal(agents.get("agent-1")?.archivedAt, "now");
  await agent.start(choice);
  clock.completed = true;
  assert.doesNotMatch((await agent.end("closed"))?.message ?? "", /start again/);
});

test("a failed turn, or an agent in error, ends with its reason, and a new one can start", async (t) => {
  const { open, agents, created } = await setup(t);
  const agent = await open();
  await agent.start(choice);
  await agent.onTurnEnded("agent-1", { kind: "failed", error: { message: "no login" } });
  const failed = await agent.read();
  assert.equal(failed?.state, "failed");
  assert.match(failed?.message ?? "", /no login/);
  await until(() => agents.get("agent-1")?.archivedAt === "now");
  await agent.start(choice);
  Object.assign(agents.get("agent-2")!, { status: "error", lastError: "crashed" });
  assert.match((await agent.read())?.message ?? "", /crashed/);
  assert.equal((await agent.start(choice)).agentId, "agent-3");
  assert.equal(created.length, 3);
});

test("an agent that never got its tools says so instead of talking without effect", async (t) => {
  const { open } = await setup(t);
  const agent = await open();
  await agent.start(choice);
  await agent.onTurnEnded("agent-1", completed);
  const status = await agent.read();
  assert.equal(status?.state, "failed");
  assert.match(status?.message ?? "", /another model/);
});

test("a turn that the developer stops does not end the chat", async (t) => {
  const { open } = await setup(t);
  const agent = await open();
  await agent.start(choice);
  await agent.onTurnEnded("agent-1", { kind: "canceled", reason: "user" });
  assert.equal((await agent.read())?.state, "active");
});

test("one that somebody archived has ended", async (t) => {
  const { open, agents } = await setup(t);
  const agent = await open();
  await agent.start(choice);
  agents.get("agent-1")!.archivedAt = "now";
  assert.equal((await agent.read())?.state, "ended");
});

test("one that nobody answers for a day ends", async (t) => {
  const { open, agents, clock } = await setup(t);
  const agent = await open();
  await agent.start(choice);
  await agent.admits("agent-1");
  clock.now += 20 * HOUR;
  await agent.onTurnEnded("agent-1", completed);
  agents.get("agent-1")!.status = "idle";
  clock.now += 20 * HOUR;
  assert.equal((await agent.read())?.state, "active");
  clock.now += 5 * HOUR;
  const status = await agent.read();
  assert.equal(status?.state, "ended");
  assert.match(status?.message ?? "", /day/);
  await until(() => agents.get("agent-1")?.archivedAt === "now");
});

const forbidden = (id: string) => ({ id, provider: "gem", name: "execute", kind: "tool", title: "ls" });

test("where Paseo cannot refuse for the plugin, the plugin does, in each turn and after a reload", async (t) => {
  const { open, asks, answered } = await setup(t, { profiles: { gem: { extends: "acp" } } });
  asks.push(forbidden("1"), { ...forbidden("2"), name: "read_setup", title: "read_setup" });
  const first = await open();
  await first.start({ provider: "gem", model: "g", effort: "" });
  await until(() => asks.length === 0);
  assert.match(answered[0]!, /^deny .*write it in the chat/);
  assert.equal(answered[1], "allow");
  asks.push(forbidden("3"));
  first.onTurnStarted("agent-1");
  await until(() => asks.length === 0);
  await first.stop();
  asks.push(forbidden("4"));
  await open();
  await until(() => asks.length === 0);
  assert.equal(answered.length, 4);
});

test("the form learns of each choice the agent saves", async (t) => {
  const { open } = await setup(t);
  const agent = await open();
  await agent.start(choice);
  agent.noteSave();
  assert.equal((await agent.read())?.saves, 1);
});

test("a call that comes before Paseo has given the agent's id waits for it", async (t) => {
  const { open } = await setup(t, { providers: async () => [{ provider: "claude", label: "Claude", models: [{ id: "small", label: "Small", efforts: ["low"] }] }] });
  const agent = await open();
  // The agent's first tool call comes while Paseo still answers the plugin's request to create it.
  let early: Promise<boolean[]> | undefined;
  const { paseo } = (agent as unknown as { deps: SetupAgentDeps }).deps;
  const create = paseo.agents.create.bind(paseo.agents);
  t.mock.method(paseo.agents, "create", async (options: PaseoAgentCreateOptions) => {
    early = Promise.all([agent.admits("agent-1"), agent.admits("other"), agent.admits(null)]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    return create(options);
  });
  await agent.start(choice);
  assert.deepEqual(await early, [true, false, false]);
});

test("an agent that Paseo cannot create leaves no call waiting", async (t) => {
  const { open } = await setup(t);
  const agent = await open();
  const { paseo } = (agent as unknown as { deps: SetupAgentDeps }).deps;
  let early: Promise<boolean> | undefined;
  t.mock.method(paseo.agents, "create", async () => {
    early = agent.admits("agent-1");
    throw new Error("no room");
  });
  await assert.rejects(agent.start(choice), /no room/);
  assert.equal(await early, false);
});

const wanted: SavedRequest = {
  id: "r1", state: "asked", question: "superpowers", answer: "install:claude", open: true,
  change: { kind: "superpowers", provider: "claude", command: "do it" },
};

test("what waits for a button is on the screen, outlives a reload, and ends with the chat", async (t) => {
  const { open } = await setup(t);
  const first = await open();
  first.saveRequests([wanted]);
  assert.deepEqual(first.requests(), [], "no chat, no request");
  await first.start(choice);
  first.saveRequests([wanted]);
  assert.deepEqual((await first.read())?.requests, [{ id: "r1", state: "asked", change: wanted.change }]);
  await first.stop();
  const second = await open();
  assert.deepEqual(second.requests(), [wanted]);
  assert.deepEqual((await second.end("closed"))?.requests, []);
  await second.start(choice);
  assert.deepEqual(second.requests(), []);
});

test("a message of the plugin waits for the end of a turn, and goes only to the agent it is for", async (t) => {
  const { open, sent } = await setup(t);
  const agent = await open();
  await agent.start(choice);
  await agent.tell("agent-0", "for one that has ended");
  await agent.tell("agent-1", "done");
  assert.deepEqual(sent, [["agent-1", "done", { activeTurnBehavior: "queue" }]]);
});

test("a message that Paseo does not answer is waited for only a short time", { timeout: 2_000 }, async (t) => {
  const { open } = await setup(t, { sendWaitMs: 5 });
  const agent = await open();
  await agent.start(choice);
  const { paseo } = (agent as unknown as { deps: SetupAgentDeps }).deps;
  t.mock.method(paseo.agents, "ref", () => ({ send: () => new Promise(() => {}) }));
  await agent.tell("agent-1", "done");
});

test("a call does not wait for ever for an agent that Paseo never names", { timeout: 2_000 }, async (t) => {
  const { open } = await setup(t, { agentWaitMs: 5 });
  const agent = await open();
  const { paseo } = (agent as unknown as { deps: SetupAgentDeps }).deps;
  let giveUp = () => {};
  let early: Promise<boolean> | undefined;
  t.mock.method(paseo.agents, "create", () => {
    early = agent.admits("agent-1");
    return new Promise((_resolve, reject) => { giveUp = () => reject(new Error("no answer")); });
  });
  const starting = agent.start(choice);
  await until(() => early !== undefined);
  assert.equal(await early, false);
  giveUp();
  await assert.rejects(starting, /no answer/);
});
