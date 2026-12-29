import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { PluginHookRequests, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { defaultAutomationConfig } from "../shared/automation.ts";
import { agentHooks, type LightGrepHook } from "./agent-hooks.ts";
import { EVIDENCE_RULE, sessionInstructions } from "./rules.ts";
import { createTools, type UsageTool } from "./tools.ts";

type CreateRequest = PluginHookRequests["agent.create.before"];

const AGENT = "11111111-2222-3333-4444-555555555555";
const unused = async () => { throw new Error("unused"); };

const wrap = ["/usr/bin/env", "sandbox"] as const;
/** What the launch gets without light grep: the evidence rule for the agent's own subagents. */
const SUBAGENTS = { SUBAGENTS: "1" };
const grepping: LightGrepHook = {
  instructions: "read first lines first",
  launch: async (_request, { enabled }) => (enabled ? { env: { LIGHT_GREP: "1" }, wrap } : { env: SUBAGENTS }),
};

interface Setup {
  pacing?: boolean;
  start?: () => Promise<void>;
  tokenReadable?: boolean;
  lightGrep?: LightGrepHook;
  readFeatures?: () => Promise<{ lightGrep: { enabled: boolean; folders: string[] } }>;
  active?: boolean;
  bypassLite?: boolean;
  modelRule?: () => boolean;
  /** Where the tools server ends up once it has started. */
  serverPort?: () => Promise<number>;
  models?: () => Promise<{ models?: unknown[]; error?: string | null }>;
}

function setup(t: TestContext, {
  pacing = true, start = async () => {}, tokenReadable = true, lightGrep = grepping, active = true, bypassLite = false,
  modelRule = () => true,
  serverPort,
  readFeatures = async () => ({ lightGrep: { enabled: false, folders: [] } }),
  models = async () => ({ models: [{ id: "one" }], error: null }),
}: Setup = {}) {
  const logged: string[] = [];
  t.mock.method(console, "error", (line: string) => logged.push(line));
  let loaded = false;
  const whenLoaded = <T>(value: T): T => {
    assert.ok(loaded, "settings read before they loaded");
    return value;
  };
  const tools = createTools({
    automation: {
      usage: unused, usedBy: unused, requestCompact: unused, requestHandOff: unused,
      pacingEnabled: () => pacing,
    },
    spend: { agentPace: unused, frontRate: unused, costByAccount: unused },
    signals: { read: unused },
  });
  let port: number | null = null;
  const hooks = agentHooks({
    automation: {
      start: async () => { await start(); loaded = true; },
      liteConfig: () => whenLoaded({ ...defaultAutomationConfig.lite, bypassPermissions: bypassLite }),
      pacingEnabled: () => whenLoaded(pacing),
    },
    tools: [...tools, grouped(tools[0], "light_grep", "light-grep"), grouped(tools[0], "propose", "review")],
    mcp: {
      start: async () => { port = await serverPort?.() ?? null; },
      config: (agentId, { lite, groups, general, parts }) => {
        if (!tokenReadable) throw new Error("token unreadable");
        return { type: "http", url: `http://mcp${port === null ? "" : `:${port}`}/${[agentId, lite, ...groups].join("/")}${general ? "" : "?general=0"}${parts.instructions ? "#text" : ""}`, headers: { Authorization: "Bearer x" } };
      },
    },
    features: { read: readFeatures, requiresModel: async () => modelRule() },
    lightGrep,
    active: async () => active,
  });
  return { hooks: { ...hooks, create: (request: CreateRequest) => hooks.create(request, models) }, logged };
}

function grouped(tool: UsageTool, name: string, group: string): UsageTool {
  return { ...tool, name, group };
}

function createRequest(config: Partial<CreateRequest["config"]> = {}, changes: Partial<CreateRequest> = {}): CreateRequest {
  return { config: { provider: "claude", cwd: "/work", model: "some-model", ...config }, workspaceId: null, metadata: {}, ...changes };
}

function openRequest(
  metadata: PluginSessionOpenRequest["metadata"],
  tools = true,
  changes: Partial<PluginSessionOpenRequest> = {},
): PluginSessionOpenRequest {
  return {
    agentId: AGENT,
    workspaceId: null,
    provider: "claude",
    cwd: "/work",
    reason: "resume",
    purpose: "interactive",
    title: "renamed",
    background: false,
    labels: {},
    metadata,
    capabilities: { tools, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
    tools: [],
    env: {},
    mcpServers: {},
    ...changes,
  };
}

const MARK = { "staff-level-paseo.tools": "native" };
const LITE = { ...MARK, "staff-level-paseo.lite": true };
const texts = (options: { pacing: boolean; lightGrep?: string }) => sessionInstructions({ lite: false, lightGrep: null, ...options });
const lightGrepIsOn = { readFeatures: async () => ({ lightGrep: { enabled: true, folders: [] } }) };

test("marks a new agent of any provider, keeping its metadata and adding no server", async (t) => {
  const { hooks } = setup(t);
  for (const provider of ["claude", "codex", "cursor", "pi"]) {
    const created = await hooks.create(createRequest({ provider, title: "work" }, { metadata: { other: 1 } }));
    assert.deepEqual(created, createRequest({ provider, title: "work" }, { metadata: { other: 1, ...MARK } }));
  }
});

test("removes this plugin's server copied from an older agent, under both names", async (t) => {
  const { hooks } = setup(t);
  const server = (url: string) => ({ type: "http" as const, url });
  const created = await hooks.create(createRequest({
    mcpServers: { own: server("http://own"), usage_limits: server("http://old"), staff_level_paseo: server("http://new") },
  }));
  assert.deepEqual(created?.config.mcpServers, { own: server("http://own") });
});

test("a lite Claude agent is marked lite and started lean", async (t) => {
  const { hooks } = setup(t);
  const created = await hooks.create(createRequest(
    { title: "lite: look", providerOptions: { extraArgs: { verbose: null } } },
    { env: { KEEP: "1" } },
  ));
  assert.deepEqual(created?.metadata, LITE);
  assert.deepEqual(created?.env, { KEEP: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
  assert.deepEqual(created?.config.providerOptions, {
    extraArgs: {
      verbose: null,
      "setting-sources": "user",
      "disable-slash-commands": null,
      "strict-mcp-config": null,
      tools: defaultAutomationConfig.lite.tools,
    },
  });
});

test("a lite agent keeps the mode it was asked for, unless the user chose bypass mode", async (t) => {
  assert.equal(defaultAutomationConfig.lite.bypassPermissions, false, "bypass mode is the user's choice");
  const modeOf = async (bypassLite: boolean, modeId?: string) => {
    const { hooks } = setup(t, { bypassLite });
    return (await hooks.create(createRequest({ title: "lite: look", ...(modeId ? { modeId } : {}) })))?.config.modeId;
  };
  assert.equal(await modeOf(false, "plan"), "plan");
  assert.equal(await modeOf(false), undefined);
  assert.equal(await modeOf(true, "plan"), "bypassPermissions");
  assert.equal(await modeOf(true), "bypassPermissions");
});

test("lite is Claude only, and copied marks do not survive", async (t) => {
  const { hooks } = setup(t);
  const other = await hooks.create(createRequest({ provider: "codex", title: "lite: look" }));
  assert.deepEqual(other, createRequest({ provider: "codex", title: "lite: look" }, { metadata: MARK }));
  const copied = { ...LITE, "usage-limits.tools": "native", "usage-limits.lite": true };
  assert.deepEqual((await hooks.create(createRequest({}, { metadata: copied })))?.metadata, MARK);
});

test("a new agent without a model is refused, whatever state the plugin is in", async (t) => {
  for (const options of [{}, { active: false }, { start: async () => { throw new Error("boom"); } }]) {
    const { hooks, logged } = setup(t, options);
    await assert.rejects(hooks.create(createRequest({ model: undefined })), /No model was chosen/);
    assert.deepEqual(logged, []);
  }
});

test("the model rule can be switched off and on while the plugin runs, also before anything else is set up", async (t) => {
  for (const active of [true, false]) {
    let on = false;
    const { hooks } = setup(t, { active, modelRule: () => on });
    await hooks.create(createRequest({ model: undefined }));
    on = true;
    await assert.rejects(hooks.create(createRequest({ model: undefined })), /No model was chosen/);
  }
});

test("a provider without any model needs none, but only when its list was read", async (t) => {
  const without = createRequest({ provider: "house", model: undefined });
  const none = setup(t, { models: async () => ({ models: [], error: null }) }).hooks;
  assert.deepEqual((await none.create(without))?.metadata, MARK);
  for (const models of [
    async () => ({ error: "not signed in" }),
    async () => ({ models: [], error: "not signed in" }),
    async () => ({ error: null }),
    async () => { throw new Error("offline"); },
  ]) {
    await assert.rejects(setup(t, { models }).hooks.create(without), /No model was chosen/);
  }
});

test("opening goes by the saved lite mark, not the title", async (t) => {
  const { hooks } = setup(t, lightGrepIsOn);
  const lite = await hooks.open(openRequest(LITE));
  assert.equal(lite?.tools.length, 3);
  assert.deepEqual(lite?.appendSystemPrompt, [EVIDENCE_RULE]);
  assert.deepEqual([lite?.env, lite?.wrap], [SUBAGENTS, undefined], "light grep is not for lite agents");
});

test("an agent saved under the old name gets the same as a new one", async (t) => {
  const { hooks } = setup(t);
  for (const name of ["staff-level-paseo", "usage-limits"]) {
    const normal = await hooks.open(openRequest({ [`${name}.tools`]: "native" }));
    assert.equal(normal?.tools.length, 6);
    assert.deepEqual(normal?.appendSystemPrompt, texts({ pacing: true }));
    const lite = await hooks.open(openRequest({ [`${name}.tools`]: "native", [`${name}.lite`]: true }));
    assert.deepEqual(lite?.appendSystemPrompt, [EVIDENCE_RULE]);
  }
});

test("with pacing off, an opening agent gets three tools and the rules", async (t) => {
  const { hooks } = setup(t, { pacing: false });
  const opened = await hooks.open(openRequest(MARK));
  assert.equal(opened?.tools.length, 3);
  assert.deepEqual(opened?.appendSystemPrompt, texts({ pacing: false }));
});

test("light grep adds its tool, text, env and wrap", async (t) => {
  const { hooks } = setup(t, lightGrepIsOn);
  const opened = await hooks.open(openRequest(MARK, true, { env: { KEEP: "1" } }));
  assert.equal(opened?.tools.at(-1)?.name, "light_grep");
  assert.deepEqual(opened?.appendSystemPrompt, texts({ pacing: true, lightGrep: "read first lines first" }));
  assert.deepEqual(opened?.env, { KEEP: "1", LIGHT_GREP: "1" });
  assert.deepEqual(opened?.wrap, wrap);
});

test("without light grep, an agent gets the launch that gives its subagents the evidence rule", async (t) => {
  for (const options of [{}, { readFeatures: async () => { throw new Error("damaged"); } }]) {
    const { hooks } = setup(t, options);
    for (const metadata of [MARK, {}]) {
      const opened = await hooks.open(openRequest(metadata, true, { env: { KEEP: "1" } }));
      assert.deepEqual(opened?.env, { KEEP: "1", ...SUBAGENTS });
      assert.ok(!opened?.appendSystemPrompt?.includes("read first lines first"));
    }
  }
  const broken = setup(t, { lightGrep: { instructions: "x", launch: async () => { throw new Error("broken"); } } });
  assert.deepEqual((await broken.hooks.open(openRequest(MARK)))?.appendSystemPrompt, texts({ pacing: true }));
  assert.match(broken.logged[0], /subagents.*broken/);
});

test("a wrap that another plugin chose stays", async (t) => {
  const { hooks } = setup(t, lightGrepIsOn);
  const chosen = ["/bin/other"] as const;
  assert.deepEqual((await hooks.open(openRequest(MARK, true, { wrap: chosen })))?.wrap, chosen);
});

test("a fault of light grep costs an agent light grep only", async (t) => {
  const broken = async () => { throw new Error("broken"); };
  for (const options of [
    { ...lightGrepIsOn, lightGrep: { instructions: "x", launch: broken } },
    { readFeatures: broken },
  ]) {
    const { hooks, logged } = setup(t, options);
    const opened = await hooks.open(openRequest(MARK));
    assert.equal(opened?.tools.length, 6);
    assert.deepEqual(opened?.appendSystemPrompt, texts({ pacing: true }));
    assert.match(logged[0], /without light grep.*broken/);
  }
});

test("a background agent gets the rules but no tools, except those of its job", async (t) => {
  const { hooks } = setup(t);
  const helper = await hooks.open(openRequest(MARK, true, { background: true }));
  assert.deepEqual(helper?.tools, []);
  assert.deepEqual(helper?.appendSystemPrompt, texts({ pacing: false }));
  const review = await hooks.open(openRequest({ ...MARK, "staff-level-paseo.job": "review" }, true, { background: true }));
  assert.deepEqual(review?.tools.map(({ name }) => name), ["propose"]);
});

test("an agent of the plugin's own job gets its tools and the evidence rule alone", async (t) => {
  const { hooks } = setup(t, lightGrepIsOn);
  const review = await hooks.open(openRequest({ ...MARK, "staff-level-paseo.job": "review" }));
  assert.deepEqual(review?.tools.map(({ name }) => name), ["propose"]);
  assert.deepEqual(review?.appendSystemPrompt, [EVIDENCE_RULE]);
  assert.deepEqual([review?.env, review?.wrap], [{}, undefined], "it cannot start subagents");
});

test("the fallback server carries the agent id, the lite mark and the groups", async (t) => {
  const { hooks } = setup(t, lightGrepIsOn);
  const url = async (metadata: PluginSessionOpenRequest["metadata"]) => (
    (await hooks.open(openRequest(metadata, false)))?.mcpServers.staff_level_paseo as { url: string }
  ).url;
  assert.equal(await url(LITE), `http://mcp/${AGENT}/true`);
  assert.equal(await url(MARK), `http://mcp/${AGENT}/false/light-grep`);
  assert.equal(await url({ ...MARK, "staff-level-paseo.job": "review" }), `http://mcp/${AGENT}/true/review?general=0`);
});

test("an unreadable token file costs an agent only the fallback server", async (t) => {
  const { hooks, logged } = setup(t, { tokenReadable: false });
  assert.equal((await hooks.open(openRequest(MARK)))?.tools.length, 6);
  assert.deepEqual(logged, []);
  const opened = await hooks.open(openRequest(MARK, false));
  assert.deepEqual([opened?.mcpServers, opened?.appendSystemPrompt], [{}, texts({ pacing: true })]);
  assert.match(logged[0], /token unreadable/);
});

test("an agent from before the plugin gets the rules, but not the tools its saved server may already give", async (t) => {
  const { hooks } = setup(t);
  for (const reason of ["resume", "refresh", "import"] as const) {
    const opened = await hooks.open(openRequest({}, true, { reason }));
    assert.deepEqual(opened?.tools, [], reason);
    assert.deepEqual(opened?.appendSystemPrompt, texts({ pacing: false }), reason);
    assert.deepEqual(opened?.mcpServers, {}, reason);
  }
  // A switch to another provider is a create too, in the agent's workspace.
  const switched = await hooks.open(openRequest({}, true, { reason: "create", workspaceId: "w" }));
  assert.deepEqual(switched?.appendSystemPrompt, texts({ pacing: false }));
  const lite = await hooks.open(openRequest({}, true, { title: "lite: look" }));
  assert.deepEqual(lite?.appendSystemPrompt, [EVIDENCE_RULE]);
});

test("an agent from before the plugin gets light grep with its tool", async (t) => {
  const { hooks } = setup(t, lightGrepIsOn);
  const opened = await hooks.open(openRequest({}));
  assert.deepEqual(opened?.tools.map(({ name }) => name), ["light_grep"]);
  assert.deepEqual(opened?.appendSystemPrompt, texts({ pacing: false, lightGrep: "read first lines first" }));
  assert.deepEqual([opened?.env, opened?.wrap], [{ LIGHT_GREP: "1" }, wrap]);
});

test("without added instructions, an agent from before the plugin gets the rules from the server", async (t) => {
  const { hooks } = setup(t);
  const capabilities = { tools: true, disabledTools: [], appendSystemPrompt: false, mcpServers: true };
  const opened = await hooks.open(openRequest({}, true, { capabilities }));
  assert.equal((opened?.mcpServers.staff_level_paseo as { url: string }).url, `http://mcp/${AGENT}/false?general=0#text`);
  const neither = await hooks.open(openRequest({}, true, { capabilities: { ...capabilities, mcpServers: false } }));
  assert.deepEqual([neither?.mcpServers, neither?.appendSystemPrompt], [{}, undefined]);
});

test("a session gets the server's address only after the server has its port", async (t) => {
  const { hooks } = setup(t, { serverPort: async () => 4321 });
  const capabilities = { tools: false, disabledTools: [], appendSystemPrompt: true, mcpServers: true };
  const opened = await hooks.open(openRequest(MARK, false, { capabilities }));
  assert.equal((opened?.mcpServers.staff_level_paseo as { url: string }).url, `http://mcp:4321/${AGENT}/false`);
});

test("a session that gets no address from the server does not wait for it", async (t) => {
  let waits = 0;
  const { hooks } = setup(t, { serverPort: async () => { waits += 1; return 4321; } });
  const direct = { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true };
  await hooks.open(openRequest(MARK, true, { capabilities: direct }));
  // Without tools of its own to carry, and with its instructions taken directly.
  await hooks.open(openRequest({}, false, { capabilities: { ...direct, tools: false } }));
  await hooks.open(openRequest(MARK, false, { capabilities: { ...direct, tools: false, mcpServers: false } }));
  assert.equal(waits, 0);
});

test("Paseo's own helpers, a history open and an inactive plugin change nothing", async (t) => {
  const { hooks } = setup(t);
  // The title writer and its like are created without a workspace, and never reach the create hook.
  assert.equal(await hooks.open(openRequest({}, true, { reason: "create", workspaceId: null })), undefined);
  assert.equal(await hooks.open(openRequest(MARK, true, { purpose: "history" })), undefined);
  const inactive = setup(t, { active: false }).hooks;
  assert.equal(await inactive.open(openRequest(MARK)), undefined);
  assert.equal(await inactive.create(createRequest()), undefined);
});

test("a fault of the plugin is logged and leaves the request as it is", async (t) => {
  const { hooks, logged } = setup(t, { start: async () => { throw new Error("boom"); } });
  assert.equal(await hooks.create(createRequest()), undefined);
  assert.equal(await hooks.open(openRequest(MARK)), undefined);
  assert.equal(logged.length, 2);
  assert.match(logged[0], /agent\.create\.before.*boom/);
});

test("a lite agent that Paseo creates again from its record stays lite, in the mode it has now", async (t) => {
  const { hooks } = setup(t, { ...lightGrepIsOn, bypassLite: true });
  const created = await hooks.create(createRequest({ title: "lite: look" }));
  // The record has no title in its config.
  const { title: _title, ...stored } = created!.config;
  const again = await hooks.create(createRequest({ ...stored, modeId: "default" }, { metadata: created!.metadata }));
  assert.deepEqual(again?.metadata, LITE);
  assert.equal(again?.config.modeId, "default");
  assert.deepEqual((await hooks.open(openRequest(again!.metadata!)))?.appendSystemPrompt, [EVIDENCE_RULE]);
});
