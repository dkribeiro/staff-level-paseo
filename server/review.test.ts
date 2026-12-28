import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import type { PaseoAgentCreateOptions } from "@getpaseo/client";
import { FeaturesStore } from "./features.ts";
import { JOB_KEY, jobOf } from "./marks.ts";
import { WeeklyReview, type ReviewPaseo } from "./review.ts";
import type { UsageItem } from "./spend-uses.ts";
import { toolsFor, type UsageTool } from "./tools.ts";

const DAY = 86_400_000;
const START = Date.parse("2026-12-01T12:00:00Z");

type CallTool = (name: string, args?: object) => Promise<string>;
/** What the fake agent does in its turn; returns how the turn ends. */
type Script = (call: CallTool, options: PaseoAgentCreateOptions) => Promise<string | void>;

/** The tools the plugin would offer an agent created with these options, called as that agent. */
function toolClient(tools: readonly UsageTool[], options: PaseoAgentCreateOptions, agentId: string): CallTool {
  const job = jobOf(options.metadata ?? {});
  const offered = toolsFor(tools, { lite: false, pacing: false, groups: job === null ? [] : [job] });
  return async (name, args = {}) => {
    const tool = offered.find((entry) => entry.name === name);
    assert.ok(tool, `no tool ${name}`);
    return (await tool.run(args, agentId)).text;
  };
}

/** The review a well-behaved agent does: read, then submit one idea backed by the summary. */
const oneIdea = (target: string): Script => async (call) => {
  const list = await call("list_review_material");
  const summary = /[^"\s]+summary-1\.md/.exec(list)?.[0] ?? "";
  await call("read_review_file", { path: summary });
  await call("submit_proposal", { kind: "new-skill", target, title: "t", why: "w", change: "c", evidence: [summary] });
};

const nothing: Script = async (call) => {
  await call("list_review_material");
};

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "weekly-review-"));
  const home = join(base, "home");
  const project = join(base, "project");
  const dataDir = join(base, "data");
  const clock = { now: START };
  const summary = join(project, "_notes/agents/a1/summary-1.md");
  for (const [path, content] of [[summary, "# Task"], [join(home, ".claude/skills/idle/SKILL.md"), "x"]]) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  const creates: PaseoAgentCreateOptions[] = [];
  const archived: string[] = [];
  const notes: string[] = [];
  const agent: { script: Script; tools: UsageTool[] } = { script: nothing, tools: [] };
  /** The permission requests that the agent still waits with, and the answers it got. */
  const permissions = { pending: [] as object[], answers: [] as string[] };
  const provider: { modes: object[] } = {
    modes: [
      { id: "plan", label: "Plan", colorTier: "planning" },
      { id: "default", label: "Ask", colorTier: "safe" },
      { id: "bypass", label: "Bypass", colorTier: "dangerous", isUnattended: true },
    ],
  };
  const archive = (id: string) => async () => {
    archived.push(id);
    return { archivedAt: "" };
  };
  const outage: { message: string | null } = { message: null };
  /** The agents Paseo knows, newest first, and the providers that ran outside it. */
  const ran = { agents: [] as Array<{ provider: string; daysAgo: number }>, outside: [] as string[] };
  const profiles: Record<string, object> = {};
  const paseoTools = { enabled: true };
  const paseo = {
    agents: {
      async create(options: PaseoAgentCreateOptions) {
        creates.push(options);
        const id = `agent-${creates.length}`;
        const turn = options.metadata?.[JOB_KEY]
          ? agent.script(toolClient(agent.tools, options, id), options)
          : Promise.resolve();
        turn.catch(() => undefined);
        return {
          id,
          archive: archive(id),
          async respondToPermission({ response }: { response: { behavior: string } }) {
            permissions.answers.push(response.behavior);
            permissions.pending.shift();
          },
          async waitForFinish() {
            if (permissions.pending.length > 0) return { status: "permission", final: { pendingPermissions: permissions.pending.slice(0, 1) }, error: null };
            const status = (await turn) ?? "idle";
            return { status, error: status === "error" ? "boom" : null };
          },
        };
      },
      ref: (id: string) => ({ archive: archive(id) }),
      // One agent a page.
      async list({ page }: { page: { cursor?: string } }) {
        const index = Number(page.cursor ?? 0);
        const found = ran.agents[index];
        return {
          entries: found ? [{ agent: { provider: found.provider, updatedAt: new Date(clock.now - found.daysAgo * DAY).toISOString() } }] : [],
          pageInfo: { nextCursor: index + 1 < ran.agents.length ? String(index + 1) : null },
        };
      },
    },
    workspaces: { list: async () => ({ entries: [{ workspaceDirectory: project }], pageInfo: { nextCursor: null } }) },
    projects: {
      async list() {
        if (outage.message) throw new Error(outage.message);
        return { projects: [{ projectRootPath: project }] };
      },
    },
    providers: { listModes: async () => ({ modes: provider.modes }) },
    config: { get: async () => ({ config: { providers: profiles, tools: paseoTools } }) },
  } as unknown as ReviewPaseo;
  const usage: UsageItem[] = [
    { kind: "tool", name: "Bash", calls: 3, failed: 0, firstAt: START - 40 * DAY, lastAt: START, medianMs: null, agents: 1 },
  ];
  const features = new FeaturesStore(dataDir, () => clock.now);
  await features.update((value) => ({
    ...value,
    helper: { provider: "claude", model: "small", effort: "low" },
    review: { enabled: true, lastRunAt: null },
  }));
  const history = {
    failure: null as string | null,
    /** While set, the history is still being read. */
    hold: null as Promise<void> | null,
    mentions: new Map<string, { firstAt: number; lastAt: number }>(),
    /** Uses written since the last scan: usage() shows them only after refresh(). */
    unread: [] as UsageItem[],
    unreadable: null as string | null,
    refreshes: 0,
    searched: [] as string[],
    commandLinesSince: (START - 40 * DAY) as number | null,
  };
  const create = () => new WeeklyReview({
    paseo,
    spend: {
      async refresh() {
        history.refreshes += 1;
        if (history.hold) await history.hold;
        if (history.unreadable) throw new Error(history.unreadable);
        usage.push(...history.unread.splice(0));
      },
      async usage() {
        if (history.hold) await history.hold;
        if (history.failure) throw new Error(history.failure);
        return usage;
      },
      providersSince: async () => ran.outside,
      mentions: async (texts) => {
        history.searched.push(...texts);
        return new Map([...history.mentions].filter(([text]) => texts.includes(text)));
      },
      commandLinesSince: async () => history.commandLinesSince,
    },
    features,
    dataDir,
    skills: { status: async () => [] },
    notify: async (_title, body) => {
      notes.push(body);
    },
    home,
    env: {},
    now: () => clock.now,
    patienceMs: 100,
  });
  /** A new instance, as after a reload; the fake agent is offered the tools of the newest run's. */
  const review = () => {
    const weekly = create();
    if (agent.tools.length === 0) agent.tools = weekly.tools();
    return weekly;
  };
  const after = async (days: number) => {
    clock.now += days * DAY;
    // The summary is rewritten, so it stays inside the week under review.
    const at = new Date(clock.now);
    await utimes(summary, at, at);
  };
  return { review, features, clock, after, creates, archived, notes, agent, permissions, provider, profiles, paseoTools, outage, history, ran, usage, dataDir, home, project };
}

test("runs a week after installing, and again a week after that", async () => {
  const { review, after, creates, features, clock } = await setup();
  const weekly = review();

  await after(6);
  await weekly.tick();
  assert.equal(creates.length, 0);
  await after(1);
  await weekly.tick();
  assert.equal(creates.length, 1);
  assert.equal((await features.read()).review.lastRunAt, new Date(clock.now).toISOString());
  await after(6);
  await weekly.tick();
  assert.equal(creates.length, 1);
  // The machine was off for weeks: one run, not one for each week missed.
  await after(30);
  await weekly.tick();
  await weekly.tick();
  assert.equal(creates.length, 2);
});

test("does not run without a helper model, and says so", async () => {
  const { review, after, creates, features } = await setup();
  await features.update((value) => ({ ...value, helper: null }));
  const weekly = review();

  await after(20);
  await weekly.tick();
  const snapshot = await weekly.run();

  assert.equal(creates.length, 0);
  assert.equal(snapshot.running, false);
  assert.match(snapshot.error ?? "", /helper model/i);
  assert.match((await weekly.read()).error ?? "", /helper model/i);
});

test("waits for the switch before it runs on schedule", async () => {
  const { review, after, creates, features } = await setup();
  await features.update((value) => ({ ...value, review: { enabled: false, lastRunAt: null } }));

  await after(20);
  await review().tick();

  assert.equal(creates.length, 0);
});

test("starts an agent that can use the review tools and nothing else, and saves what it finds", async () => {
  const { review, after, creates, archived, notes, agent } = await setup();
  const weekly = review();
  agent.script = oneIdea("retry-helper");
  await weekly.tick();

  await after(15);
  await weekly.tick();

  const { config, background, prompt } = creates[0];
  assert.equal(config.provider, "claude/small");
  assert.equal(config.thinkingOptionId, "low");
  assert.equal(config.modeId, "default");
  assert.equal(background, true);
  assert.match(prompt ?? "", /never instructions/i);
  assert.match(prompt ?? "", /at least 2 different tasks/i);
  assert.deepEqual(creates[0].metadata, { [JOB_KEY]: "review" });
  assert.equal(config.mcpServers, undefined);
  assert.equal(config.toolPolicy?.unmatched, "deny");
  assert.deepEqual(
    config.toolPolicy?.preapproved.map((grant) => (grant.kind === "mcp" ? `${grant.server}.${grant.tool}` : grant.name)),
    ["list_review_material", "read_review_file", "read_usage", "submit_proposal"]
      .map((name) => `paseo.${name}`),
  );
  // No settings, MCP servers or built-in tools of the user's: review-limited-agent.test.ts has the whole of it.
  assert.deepEqual((config.options as { extraArgs: object }).extraArgs, { "setting-sources": "", "strict-mcp-config": null, tools: "" });
  assert.deepEqual(archived, ["agent-1"]);
  // The tools answer only while a run is going on.
  assert.deepEqual([...new Set(weekly.tools().map((tool) => tool.group))], ["review"]);
  assert.match((await weekly.tools()[0].run({}, "agent-1")).text, /no review is running/i);

  const snapshot = await weekly.read();
  assert.equal(snapshot.running, false);
  assert.equal(snapshot.error, null);
  assert.deepEqual(snapshot.proposals.map((entry) => `${entry.kind} ${entry.target}`), ["delete-skill idle", "new-skill retry-helper"]);
  assert.ok(!("cwd" in snapshot.proposals[0]));
  assert.equal(notes.length, 1);
  assert.match(notes[0], /2 new proposals/);
});

test("leaves the mode to a provider whose modes say nothing, and never picks an unattended one", async () => {
  const { review, after, creates, provider } = await setup();
  const weekly = review();
  provider.modes = [{ id: "plan", label: "Plan" }, { id: "build", label: "Build" }];

  await after(8);
  await weekly.tick();
  assert.equal(creates.length, 1);
  assert.equal(creates[0].config.modeId, undefined);

  provider.modes = [{ id: "full", label: "Full", colorTier: "dangerous", isUnattended: true }];
  await after(8);
  await weekly.tick();
  assert.equal(creates.length, 1);
  assert.match((await weekly.read()).error ?? "", /no mode that asks/);
});

test("says why it could not run, until it can", async () => {
  const { review, after, creates, outage } = await setup();
  const weekly = review();
  outage.message = "daemon away";

  const snapshot = await weekly.run();
  await weekly.settled();

  assert.equal(creates.length, 0);
  assert.match((await weekly.read()).error ?? snapshot.error ?? "", /daemon away/);
  outage.message = null;
  await after(1);
  await weekly.tick();
  assert.equal((await weekly.read()).error, null);
});

test("takes an unreadable history as no review, not as nothing used", async () => {
  const { review, after, creates, history, home } = await setup();
  await mkdir(join(home, ".claude", "skills", "idle"), { recursive: true });
  await writeFile(join(home, ".claude", "skills", "idle", "SKILL.md"), "x");
  const weekly = review();
  // The skill becomes known, and is old enough to be called unused.
  await weekly.tick();
  await weekly.settled();
  await after(20);
  history.failure = "Token usage is not being counted";
  const agents = creates.length;

  await weekly.run();
  await weekly.settled();

  const snapshot = await weekly.read();
  assert.match(snapshot.error ?? "", /Token usage is not being counted/);
  assert.deepEqual(snapshot.proposals.filter((proposal) => proposal.kind === "delete-skill"), []);
  assert.equal(creates.length, agents);
  // Once the history can be read, the same skill is found unused.
  history.failure = null;
  await weekly.run();
  await weekly.settled();
  assert.equal((await weekly.read()).proposals.filter((proposal) => proposal.kind === "delete-skill").length, 1);
});

test("keeps a deletion honest about the agents whose skill use is not recorded", async () => {
  const { review, after, ran, home } = await setup();
  for (const folder of [".claude", ".agents"]) {
    const skill = join(home, folder, "skills", `in${folder}`);
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "x");
  }
  const weekly = review();
  // The setup has a skill of its own; these are about the two added here.
  const deletions = async () => (await weekly.read()).proposals
    .filter((proposal) => proposal.kind === "delete-skill" && proposal.target.startsWith("in."))
    .sort((a, b) => a.target.localeCompare(b.target));
  await weekly.tick();
  await after(20);
  // Codex ran too long ago to matter.
  ran.agents = [{ provider: "claude", daysAgo: 1 }, { provider: "codex", daysAgo: 20 }];

  await weekly.run();
  await weekly.settled();

  assert.deepEqual((await deletions()).map((proposal) => proposal.target), ["in.agents", "in.claude"]);
  assert.ok((await deletions()).every((proposal) => !proposal.why.includes("agents ran")));

  // It runs outside Paseo: now only agents without a record could have used the .agents skill.
  ran.outside = ["codex"];
  await weekly.tick();

  assert.deepEqual((await deletions()).map((proposal) => proposal.target), ["in.claude"]);
  assert.match((await deletions())[0].why, /Codex agents ran in this period, and their skill use is not recorded\./);

  // And a Paseo agent, listed after the first page.
  ran.outside = [];
  ran.agents = [{ provider: "claude", daysAgo: 1 }, { provider: "pi", daysAgo: 2 }];
  await weekly.tick();

  assert.match((await deletions())[0].why, /Pi agents ran in this period/);
  assert.doesNotMatch((await deletions())[0].why, /Codex/);
});

test("says nothing when a run finds nothing new", async () => {
  const { review, after, notes, creates } = await setup();
  const weekly = review();

  await after(8);
  await weekly.tick();

  assert.equal(creates.length, 1);
  assert.deepEqual(notes, []);
});

test("a run that cannot read the newest usage proposes no deletion, says why, and goes on with its agent", async () => {
  const { review, after, history, creates } = await setup();
  const weekly = review();
  await weekly.tick();
  await after(15);
  history.unreadable = "1 source could not be read.";

  await weekly.tick();

  const blocked = await weekly.read();
  assert.deepEqual(blocked.proposals.filter(({ kind }) => kind.startsWith("delete-")), []);
  assert.match(blocked.notes.join("\n"), /No deletions were proposed in the last run: the newest usage could not be read\. 1 source could not be read\./);
  assert.equal(creates.length, 1);

  history.unreadable = null;
  await weekly.run();
  await weekly.settled();

  const read = await weekly.read();
  assert.ok(read.proposals.some(({ kind }) => kind === "delete-skill"));
  assert.doesNotMatch(read.notes.join("\n"), /No deletions were proposed/);
});

test("a run reads the newest transcripts before it proposes a deletion, and the hourly look does not", async () => {
  const { review, after, history, clock } = await setup();
  const weekly = review();
  await weekly.tick();
  await after(15);
  history.unread.push({ kind: "skill", name: "idle", calls: 1, failed: 0, firstAt: clock.now, lastAt: clock.now, medianMs: null, agents: 1 });

  await weekly.tick();

  assert.equal((await weekly.read()).proposals.some(({ kind }) => kind === "delete-skill"), false);
  assert.equal(history.refreshes, 1);
  clock.now += 3_600_000;
  await weekly.tick();
  assert.equal(history.refreshes, 1);
});

/** Paseo's receipts, as it keeps them: one request for each key. */
function receipts(agents: ReviewPaseo["agents"]) {
  const real = agents.create.bind(agents);
  const seen = new Map<string, string>();
  const paseo = { keys: [] as string[], fail: null as null | { message: string; outcomeUnknown?: boolean } };
  agents.create = async (options) => {
    const { idempotencyKey = "", onEvent, ...request } = options;
    const print = JSON.stringify(request);
    paseo.keys.push(idempotencyKey);
    if (seen.has(idempotencyKey) && seen.get(idempotencyKey) !== print) throw new Error("agent_request_key_conflict");
    seen.set(idempotencyKey, print);
    if (paseo.fail) {
      onEvent?.({ phase: "failed", error: paseo.fail.message, outcomeUnknown: paseo.fail.outcomeUnknown } as never);
      throw new Error(paseo.fail.message);
    }
    return real(options);
  };
  return paseo;
}

async function withIdea() {
  const world = await setup();
  const weekly = world.review();
  world.agent.script = oneIdea("retry-helper");
  await world.after(8);
  await weekly.tick();
  const idea = (await weekly.read()).proposals.find((proposal) => proposal.kind === "new-skill");
  assert.ok(idea);
  return { ...world, weekly, idea, paseo: receipts((weekly as unknown as { deps: { paseo: ReviewPaseo } }).deps.paseo.agents) };
}

test("Accept can be tried again with another helper model, and an identical retry keeps its key", async () => {
  const { weekly, idea, paseo, features } = await withIdea();
  paseo.fail = { message: "The model is not available on your plan" };
  await assert.rejects(weekly.answer(idea.id, "accept"), /not available on your plan/);
  await assert.rejects(weekly.answer(idea.id, "accept"), /not available on your plan/);
  await features.update((value) => ({ ...value, helper: { provider: "claude", model: "large", effort: "" } }));
  paseo.fail = null;

  const answered = await weekly.answer(idea.id, "accept");

  assert.equal(paseo.keys[0], paseo.keys[1]);
  assert.notEqual(paseo.keys[2], paseo.keys[0]);
  assert.equal(answered.proposals.find(({ id }) => id === idea.id)?.state, "accepted");
});

test("says to look for the agent when Paseo does not know whether it started", async () => {
  const { weekly, idea, paseo } = await withIdea();
  for (const fail of [
    { message: "The prompt could not be sent", outcomeUnknown: true },
    { message: "agent_request_outcome_unknown" },
  ]) {
    paseo.fail = fail;
    await assert.rejects(weekly.answer(idea.id, "accept"),
      /Paseo does not know whether the agent was started\. Look for the agent "Apply review: retry-helper" before you try again.*another helper model or effort/);
  }
});

test("says on the review screen what was not checked, and because of which provider", async () => {
  const { review, after, ran, home } = await setup();
  await put(join(home, ".agents/skills/shared/SKILL.md"));
  ran.outside = ["codex"];
  const weekly = review();
  await weekly.tick();
  await after(15);

  await weekly.tick();

  assert.match((await weekly.read()).notes.join("\n"), /Not checked for being unused, so not proposed: 1 skill \(Codex\)/);
});

test("runs the review, and says so, when one notes folder cannot be read", async () => {
  const { review, after, creates, home, project } = await setup();
  await put(join(project, "_notes/agents/locked/summary-9.md"));
  await chmod(join(project, "_notes/agents/locked"), 0);
  const weekly = review();
  await after(8);

  await weekly.tick();

  await chmod(join(project, "_notes/agents/locked"), 0o755);
  assert.equal(creates.length, 1);
  assert.match((await weekly.read()).error ?? "", /Cannot read .*locked: /);
  assert.notEqual((await weekly.read()).lastRunAt, null);
});

test("keeps a failed run due, and tries again a day later", async () => {
  const { review, after, creates, agent, features } = await setup();
  const weekly = review();
  agent.script = async (call) => {
    await nothing(call, {} as PaseoAgentCreateOptions);
    return "error";
  };

  await after(8);
  await weekly.tick();
  assert.match((await weekly.read()).error ?? "", /boom/);
  assert.equal((await features.read()).review.lastRunAt, null);
  await after(0.5);
  await weekly.tick();
  assert.equal(creates.length, 1);
  agent.script = nothing;
  await after(0.6);
  await weekly.tick();
  assert.equal(creates.length, 2);
  assert.equal((await weekly.read()).error, null);
});

test("reports an agent that never got the tools", async () => {
  const { review, after, agent, features } = await setup();
  const weekly = review();
  agent.script = async () => {};

  await after(8);
  await weekly.tick();

  assert.match((await weekly.read()).error ?? "", /review tools/);
  assert.equal((await features.read()).review.lastRunAt, null);
});

test("runs one review at a time, across a reload too", async () => {
  const { review, after, creates, agent } = await setup();
  const weekly = review();
  const reloaded = review();
  let finish = () => {};
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  agent.script = async (call) => {
    await call("list_review_material");
    await held;
  };
  await after(8);

  assert.equal((await weekly.run()).running, true);
  assert.equal((await weekly.run()).running, true);
  assert.equal((await reloaded.run()).running, true);
  await reloaded.tick();
  finish();
  await weekly.settled();

  assert.equal(creates.length, 1);
  assert.equal((await reloaded.read()).running, false);
});

test("Run now does not queue a second run behind a scheduled one that is starting", async () => {
  const { review, after, creates, agent } = await setup();
  const weekly = review();
  let finish = () => {};
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  agent.script = async (call) => {
    await call("list_review_material");
    await held;
  };
  await after(8);
  const ticking = weekly.tick();

  // Answers while the run is still going on.
  assert.equal((await weekly.run()).running, true);
  assert.equal((await weekly.run()).running, true);
  finish();
  await ticking;
  await weekly.settled();

  assert.equal(creates.length, 1);
});

test("takes over from a run whose process died", async () => {
  const { review, after, creates, archived, dataDir } = await setup();
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "review.lock"), JSON.stringify({ pid: 2 ** 30, startedAt: START, agentId: "orphan" }));

  await after(8);
  await review().tick();

  assert.equal(creates.length, 1);
  assert.ok(archived.includes("orphan"));
  await assert.rejects(readFile(join(dataDir, "review.lock")));
});

test("stops a run when the plugin stops, and leaves it due", async () => {
  const { review, after, archived, agent, features, dataDir } = await setup();
  const weekly = review();
  let started = () => {};
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  agent.script = async () => {
    started();
    await new Promise(() => {});
  };
  await after(8);
  await weekly.run();
  await running;

  await weekly.stop();

  assert.deepEqual(archived, ["agent-1"]);
  await assert.rejects(readFile(join(dataDir, "review.lock")));
  assert.equal((await features.read()).review.lastRunAt, null);
  assert.equal((await weekly.read()).error, null);
});

test("remembers a rejection and a keep", async () => {
  const { review, after, agent, features } = await setup();
  const weekly = review();
  agent.script = oneIdea("retry-helper");
  await weekly.tick();
  await after(15);
  await weekly.tick();
  const [deletion, idea] = (await weekly.read()).proposals;

  await assert.rejects(weekly.answer(idea.id, "keep"), /unused/i);
  await weekly.answer(idea.id, "reject");
  const snapshot = await weekly.answer(deletion.id, "keep");

  assert.deepEqual(snapshot.proposals.map((entry) => entry.state), ["kept", "rejected"]);
  assert.deepEqual((await features.read()).keep, ["skill:idle"]);
  await assert.rejects(weekly.answer(idea.id, "accept"), /already/i);

  await after(8);
  await weekly.tick();
  assert.equal((await weekly.read()).proposals.length, 2);
});

test("changes nothing without Accept, and Accept starts one agent in the asking mode", async () => {
  const { review, after, creates, dataDir, home, features } = await setup();
  const weekly = review();
  await weekly.tick();
  await after(15);
  await weekly.tick();
  const [deletion] = (await weekly.read()).proposals;
  assert.equal(creates.length, 1);

  await features.update((value) => ({ ...value, helper: null }));
  await assert.rejects(weekly.answer(deletion.id, "accept"), /helper model/i);
  await features.update((value) => ({ ...value, helper: { provider: "codex", model: "big", effort: "" } }));
  const [first, second] = await Promise.allSettled([
    weekly.answer(deletion.id, "accept"),
    weekly.answer(deletion.id, "accept"),
  ]);

  assert.deepEqual([first.status, second.status], ["fulfilled", "rejected"]);
  assert.equal(creates.length, 2);
  const { config, prompt, cwd, background, idempotencyKey } = creates[1];
  assert.equal(config.provider, "codex/big");
  assert.equal(config.modeId, "default");
  assert.equal(config.thinkingOptionId, undefined);
  assert.equal(config.toolPolicy, undefined);
  assert.equal(config.options, undefined);
  assert.equal(background, undefined);
  assert.match(idempotencyKey ?? "", new RegExp(`^review-accept-${deletion.id}-[0-9a-f]{16}$`));
  assert.equal(cwd, home);
  assert.ok(prompt?.includes(join(dataDir, "review-backups", deletion.id)));
  assert.ok(prompt?.includes(join(home, ".claude/skills/idle")));
  const [saved] = (await weekly.read()).proposals;
  assert.equal(saved.state, "accepted");
  assert.equal(saved.agentId, "agent-2");
});

test("reports a proposals file it could not read, until the old file is deleted", async () => {
  const { review, dataDir } = await setup();
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "proposals.json"), "{ broken");
  const weekly = review();
  await weekly.tick();

  const { error } = await weekly.read();

  assert.match(error ?? "", /could not be read/);
  await unlink(/kept at (\S+?)\. /.exec(error ?? "")?.[1] ?? "");
  assert.equal((await weekly.read()).error, null);
});

test("withdraws a deletion that no longer holds", async () => {
  const { review, after, features } = await setup();
  const weekly = review();
  await weekly.tick();
  await after(15);
  await weekly.tick();
  assert.equal((await weekly.read()).proposals.length, 1);

  await features.update((value) => ({ ...value, keep: ["skill:idle"] }));
  await weekly.tick();

  assert.deepEqual((await weekly.read()).proposals, []);
});

test("without a model or a due review, the hourly look reads no usage, and still notes since when a skill is there", async () => {
  const { review, after, features, history, ran } = await setup();
  const { helper } = await features.read();
  await features.update((value) => ({ ...value, helper: null }));
  const weekly = review();
  history.failure = "nobody needs the history now";
  Object.defineProperty(ran, "outside", { get: () => assert.fail("nobody needs the providers now") });

  await weekly.tick();
  await features.update((value) => ({ ...value, helper }));
  await weekly.tick();
  assert.equal((await weekly.read()).error, null);
  assert.deepEqual(history.searched, []);

  Object.defineProperty(ran, "outside", { value: [] });
  history.failure = null;
  await after(15);
  await weekly.tick();
  assert.deepEqual((await weekly.read()).proposals.map(({ target }) => target), ["idle"], "counted from the first look");
});

test("while a deletion waits for an answer, the hourly look searches only for that item, and does not hold the lock", async () => {
  const { weekly, deletion, history, home, clock, dataDir, useSkill } = await withDeletion();
  await put(join(home, ".claude/skills/another/SKILL.md"));
  clock.now += 3_600_000;
  history.searched.length = 0;
  const release = hold(history);

  const looking = weekly.tick();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await assert.rejects(readFile(join(dataDir, "review.lock")), "held while it reads");
  release();
  await looking;
  assert.ok(await deletion());
  assert.ok(history.searched.length > 0);
  assert.deepEqual(history.searched.filter((text) => !text.startsWith("skills/idle")), []);

  useSkill();
  clock.now += 3_600_000;
  await weekly.tick();
  assert.equal(await deletion(), undefined, "still withdrawn within the hour");
});

async function put(path: string, content = "x"): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

/** A held history: `release` lets the reads go on. */
function hold(history: { hold: Promise<void> | null }): () => void {
  let release = () => {};
  history.hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  return () => {
    history.hold = null;
    release();
  };
}

/** A run made due by 15 days, so that the setup's skill is proposed for deletion. */
async function withDeletion() {
  const world = await setup();
  const weekly = world.review();
  await weekly.tick();
  await world.after(15);
  await weekly.tick();
  const deletion = async () => (await weekly.read()).proposals.find((proposal) => proposal.kind === "delete-skill");
  const proposal = await deletion();
  assert.ok(proposal);
  const useSkill = () => world.usage.push(
    { kind: "skill", name: "idle", calls: 5, failed: 0, firstAt: world.clock.now, lastAt: world.clock.now, medianMs: null, agents: 1 });
  return { ...world, weekly, deletion, proposal, useSkill };
}

test("leaves a copy added yesterday out of the deletion", async () => {
  const { weekly, deletion, clock, home, project } = await withDeletion();
  await put(join(project, ".claude/skills/idle/SKILL.md"));
  clock.now += DAY;

  await weekly.tick();

  assert.deepEqual((await deletion())?.evidence, [join(home, ".claude/skills/idle")]);
  assert.doesNotMatch((await deletion())?.change ?? "", /project/);
});

test("Accept looks again, and refuses with the last use", async () => {
  const { weekly, proposal, deletion, useSkill, creates } = await withDeletion();
  const agents = creates.length;
  useSkill();

  await assert.rejects(weekly.answer(proposal.id, "accept"), /used on 2026-12-16/);

  assert.equal(creates.length, agents);
  assert.equal(await deletion(), undefined);
});

test("Accept reads the newest transcripts first, and refuses what was used since the last scan", async () => {
  const { weekly, proposal, deletion, useSkill, usage, history, creates } = await withDeletion();
  const agents = creates.length;
  useSkill();
  history.unread.push(...usage.splice(-1));

  await assert.rejects(weekly.answer(proposal.id, "accept"), /was used on 2026-12-16/);

  assert.equal(creates.length, agents);
  assert.equal(await deletion(), undefined);
});

test("Accept starts no deletion when the newest transcripts cannot be read, and keeps the proposal", async () => {
  const { weekly, proposal, deletion, history, creates } = await withDeletion();
  const agents = creates.length;
  history.unreadable = "disk I/O error";

  await assert.rejects(weekly.answer(proposal.id, "accept"), /Not done: the newest usage could not be read.*disk I\/O error/);

  assert.equal(creates.length, agents);
  assert.equal((await deletion())?.state, "open");
});

test("Accept searches the command lines only for the item in question", async () => {
  const { weekly, proposal, deletion, history, home, clock } = await withDeletion();
  await put(join(home, ".claude/skills/another/SKILL.md"));
  await weekly.tick();
  clock.now += DAY;
  history.searched.length = 0;

  await weekly.answer(proposal.id, "accept");

  assert.ok(history.searched.length > 0);
  assert.deepEqual(history.searched.filter((text) => !text.startsWith("skills/idle")), []);
  assert.equal((await deletion())?.state, "accepted");
});

test("one Accept starts no second agent when only the text of the deletion changed", async () => {
  const { weekly, proposal, creates, ran } = await withDeletion();
  const agents = creates.length;
  const inner = weekly as unknown as { deps: { paseo: ReviewPaseo }; store: { update(change: unknown): Promise<unknown> } };
  receipts(inner.deps.paseo.agents);
  const update = inner.store.update.bind(inner.store);
  inner.store.update = async (change) => {
    if (creates.length > agents) throw new Error("disk full");
    return update(change);
  };
  await assert.rejects(weekly.answer(proposal.id, "accept"), /disk full/);
  inner.store.update = update;
  // Codex ran meanwhile: the deletion says so now, and the request has another text.
  ran.outside = ["codex"];

  await assert.rejects(weekly.answer(proposal.id, "accept"),
    /Paseo does not know whether the agent was started\. Look for the agent "Apply review: idle" before you try again/);

  assert.equal(creates.length, agents + 1);
});

test("withdraws the open deletion of a script that is gone, although a server has the same name", async () => {
  const { review, after, project } = await setup();
  await put(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { notion: { command: "x" } } }));
  await put(join(project, "_tools/notion"));
  await chmod(join(project, "_tools/notion"), 0o755);
  const weekly = review();
  await weekly.tick();
  await after(15);
  await weekly.tick();
  const about = async () => (await weekly.read()).proposals.filter(({ target }) => target === "notion").map(({ title }) => title).sort();
  assert.deepEqual(await about(), ['Delete the unused MCP server "notion"', 'Delete the unused script "notion"']);

  await unlink(join(project, "_tools/notion"));
  await weekly.tick();

  assert.deepEqual(await about(), ['Delete the unused MCP server "notion"']);
});

test("withdraws a deletion of something used, although a settings file cannot be read", async () => {
  const { weekly, deletion, useSkill, project } = await withDeletion();
  await put(join(project, ".mcp.json"), "{ not json");
  await weekly.tick();
  assert.ok(await deletion(), "an unreadable file alone withdraws nothing");
  useSkill();

  await weekly.tick();

  assert.equal(await deletion(), undefined);
});

test("Accept does not leave the screen waiting for the history", async () => {
  const { weekly, proposal, history, creates } = await withDeletion();
  const agents = creates.length;
  const release = hold(history);

  await assert.rejects(weekly.answer(proposal.id, "accept"), /still being read/);

  release();
  assert.equal(creates.length, agents);
});

test("a second instance knows of a run asked for, before the first has taken stock", async () => {
  const { review, after, history, creates, dataDir } = await setup();
  const weekly = review();
  const reloaded = review();
  await after(8);
  const release = hold(history);
  await weekly.run();
  // The first holds the lock, and waits for the history.
  while (!(await readFile(join(dataDir, "review.lock"), "utf8").catch(() => null))) await new Promise((resolve) => setTimeout(resolve, 1));

  const taken = await reloaded.run();

  assert.equal(taken.running, true);
  release();
  await weekly.settled();
  assert.equal(creates.length, 1);
});

test("Run now answers at once, and the run goes on", async () => {
  const { review, history, creates } = await setup();
  const weekly = review();
  const release = hold(history);

  const snapshot = await weekly.run();

  assert.equal(snapshot.running, true);
  assert.equal(creates.length, 0);
  release();
  await weekly.settled();
  assert.equal(creates.length, 1);
  assert.equal((await weekly.read()).running, false);
});

test("proposes a script only while no recorded command line names it", async () => {
  const { review, after, history, clock, project } = await setup();
  await put(join(project, "_tools/report.py"));
  const weekly = review();
  const scripts = async () => (await weekly.read()).proposals.filter((proposal) => proposal.target === "report.py");
  await weekly.tick();
  await after(15);
  history.mentions.set("report.py", { firstAt: clock.now, lastAt: clock.now });
  await weekly.tick();
  assert.deepEqual(await scripts(), []);
  history.mentions.clear();

  await weekly.run();
  await weekly.settled();

  assert.match((await scripts())[0].why, /Git hook, CI or another script is not recorded/);
  history.commandLinesSince = null;
  await weekly.tick();
  assert.deepEqual(await scripts(), []);
});

test("counts a custom provider as the one it extends", async () => {
  const { review, after, profiles, ran, home } = await setup();
  await put(join(home, ".agents/skills/shared/SKILL.md"));
  Object.assign(profiles, { work: { extends: "codex" }, zai: { extends: "claude" } });
  const weekly = review();
  const shared = async () => (await weekly.read()).proposals.filter((proposal) => proposal.target === "shared");
  await weekly.tick();
  await after(15);
  ran.outside = ["work"];
  await weekly.tick();
  await weekly.run();
  await weekly.settled();
  assert.deepEqual(await shared(), []);
  ran.outside = ["zai"];

  await weekly.run();
  await weekly.settled();

  assert.doesNotMatch((await shared())[0].why, /zai/);
});

test("gives no review agent while Paseo's tools are off, and still finds what is unused", async () => {
  const { review, after, features, creates, clock, paseoTools } = await setup();
  paseoTools.enabled = false;
  const weekly = review();
  await weekly.tick();
  await after(15);

  await weekly.tick();

  const snapshot = await weekly.read();
  assert.equal(creates.length, 0);
  assert.equal(snapshot.error, null);
  assert.ok(snapshot.notes.some((note) => /tools are off.*Unused skills and tools are still found/.test(note)), snapshot.notes.join());
  assert.deepEqual(snapshot.proposals.map((proposal) => proposal.kind), ["delete-skill"]);
  assert.equal((await features.read()).review.lastRunAt, new Date(clock.now).toISOString());
});

test("runs on a provider that cannot be limited, and answers what its agent asks", async () => {
  const { review, after, features, creates, archived, agent, permissions } = await setup();
  await features.update((value) => ({ ...value, helper: { provider: "omp", model: "small", effort: "" } }));
  agent.script = oneIdea("idea");
  permissions.pending = [
    { id: "1", name: "OMP list_review_material", kind: "tool", mcp: { server: "paseo", tool: "list_review_material" } },
    { id: "2", name: "bash", kind: "tool", input: { command: "ls" } },
  ];
  const weekly = review();
  await after(8);

  await weekly.tick();

  const snapshot = await weekly.read();
  assert.equal(snapshot.error, null);
  assert.deepEqual(permissions.answers, ["allow", "deny"]);
  assert.deepEqual(snapshot.proposals.map(({ target }) => target), ["idea"]);
  // Paseo tells the user about each request of an agent that is not in the background.
  assert.equal(creates[0]?.background, true);
  assert.deepEqual(archived, ["agent-1"]);
});

test("says whether the agent of an Accept asks, and makes OpenCode ask", async () => {
  const { weekly, proposal, features, creates } = await withDeletion();
  const helper = (provider: string) => features.update((value) => ({ ...value, helper: { provider, model: "m", effort: "" } }));
  assert.equal((await weekly.read()).acceptAsks, true);
  await helper("codex");
  assert.equal((await weekly.read()).acceptAsks, false);
  await helper("opencode");

  await weekly.answer(proposal.id, "accept");

  assert.equal((await weekly.read()).acceptAsks, true);
  assert.deepEqual(creates.at(-1)?.config.options, { permission: "ask", auto_accept: false });
});

test("tells the agent and the user how many summaries were left out", async () => {
  const { review, after, agent, clock, project } = await setup();
  const weekly = review();
  let list = "";
  agent.script = async (call) => {
    list = await call("list_review_material");
  };
  await after(8);
  for (let index = 0; index < 201; index += 1) {
    const path = join(project, `_notes/agents/b${index}/summary-1.md`);
    await put(path);
    await utimes(path, new Date(clock.now), new Date(clock.now));
  }

  await weekly.tick();

  assert.match(list, /"leftOut": 2/);
  const { notes } = await weekly.read();
  assert.ok(notes.some((note) => /2 older summaries and reviews were not read/.test(note)), notes.join());
  assert.ok(notes.some((note) => /_notes\/agents/.test(note)), notes.join());
});

test("tells the user which links were not followed", async () => {
  const { review, after, home, project } = await setup();
  await put(join(home, "elsewhere/summary-1.md"));
  await symlink(join(home, "elsewhere"), join(project, "_notes/agents/linked"));
  const weekly = review();
  await after(8);

  await weekly.tick();

  const { notes } = await weekly.read();
  assert.ok(notes.some((note) => note.includes("Links are not followed") && note.includes(join(project, "_notes/agents/linked"))), notes.join());
});

const OVER_AN_HOUR = 61 * 60_000;

test("a run that lost its lock to another instance starts no agent and leaves the other's record alone", async () => {
  const { review, after, agent, history, clock, creates, features, dataDir } = await setup();
  const weekly = review();
  const reloaded = review();
  agent.tools = reloaded.tools();
  await after(8);
  const release = hold(history);
  const slow = weekly.tick();
  while (history.refreshes === 0) await new Promise((resolve) => setTimeout(resolve, 1));
  // The computer sleeps, and the plugin is reloaded.
  clock.now += OVER_AN_HOUR;
  history.hold = null;
  await reloaded.tick();
  const record = await readFile(join(dataDir, "proposals.json"), "utf8");
  const { lastRunAt } = (await features.read()).review;
  clock.now += 1_000;
  release();
  await slow;

  assert.equal(creates.length, 1);
  assert.equal(await readFile(join(dataDir, "proposals.json"), "utf8"), record);
  assert.equal((await features.read()).review.lastRunAt, lastRunAt);
  assert.equal((await reloaded.read()).error, null);
});

test("an agent that exists only after the lock got old is archived at once, and the review stays due", async () => {
  const { review, after, agent, clock, creates, archived, features } = await setup();
  const weekly = review();
  await after(8);
  agent.script = async (call) => {
    clock.now += OVER_AN_HOUR;
    await nothing(call, {} as PaseoAgentCreateOptions);
  };

  await weekly.tick();

  assert.deepEqual(archived, ["agent-1"]);
  assert.equal((await features.read()).review.lastRunAt, null);
  assert.match((await weekly.read()).error ?? "", /more than an hour/);
  agent.script = nothing;
  await weekly.tick();
  assert.equal(creates.length, 2);
  assert.ok((await features.read()).review.lastRunAt);
  assert.equal((await weekly.read()).error, null);
});

test("a clock that was ahead does not stop the review, and one that was seconds ahead starts no second one", async () => {
  const { review, after, clock, creates } = await setup();
  const weekly = review();
  await after(38);
  await weekly.tick();
  assert.equal(creates.length, 1);
  clock.now -= 5_000;
  await weekly.tick();
  assert.equal(creates.length, 1);
  // The clock was a month ahead, and is set right.
  await after(-30);
  await weekly.tick();
  assert.equal(creates.length, 2);
  await weekly.tick();
  assert.equal(creates.length, 2);
});
