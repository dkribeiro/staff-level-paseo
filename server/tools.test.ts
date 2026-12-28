import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import type { AgentToolContext, PluginSessionOpenCapabilities, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { HandoffInput } from "./automation.ts";
import { claude, codex, tokenCard } from "./fixtures/reports.ts";
import { UsageMcpServer } from "./mcp.ts";
import { toSnapshot } from "./native-usage.ts";
import { EVIDENCE_RULE, sessionInstructions } from "./rules.ts";
import { createTools, openWith, PACING_INSTRUCTIONS, toolsFor, type ToolDeps, type UsageTool } from "./tools.ts";

const ALL = ["get_provider_usage", "get_spare_capacity", "get_front_cost", "get_pace_signals", "compact_self", "hand_off_self"];
const BASIC = ALL.slice(0, 3);
const AGENT = "11111111-2222-3333-4444-555555555555";
const TOKEN = "fake-token";
const snapshot = () => toSnapshot([claude, tokenCard, codex], "2026-12-25T14:40:00.000Z");
const mcpConfig = { type: "http" as const, url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer x" } };

function setup({ pacing = true, automation = {}, spend = {} }: {
  pacing?: boolean;
  automation?: Partial<ToolDeps["automation"]>;
  spend?: Partial<ToolDeps["spend"]>;
} = {}) {
  const handOffs: HandoffInput[] = [];
  const deps: ToolDeps = {
    automation: {
      usage: async () => snapshot(),
      usedBy: async () => ({ claude: ["claude", "opencode"] }),
      pacingEnabled: () => pacing,
      requestCompact: async (agentId, focus, force) => `compact ${agentId} ${focus} ${force}`,
      requestHandOff: async (agentId, input) => {
        handOffs.push(input);
        return `hand off ${agentId}`;
      },
      ...automation,
    },
    spend: {
      agentPace: async () => null,
      frontRate: async () => ({ usdPerHour: null, usdPerFront: null, fronts: 0 }),
      costByAccount: async () => new Map(),
      ...spend,
    },
    signals: { read: async (agentId, detail) => `signals ${agentId} ${detail}` },
  };
  return { tools: createTools(deps), handOffs };
}

const names = (tools: readonly { name: string }[]) => tools.map((tool) => tool.name);

function named(tools: readonly UsageTool[], name: string): UsageTool {
  const tool = tools.find((candidate) => candidate.name === name);
  assert.ok(tool, name);
  return tool;
}

function openRequest(
  changes: Partial<PluginSessionOpenRequest> = {},
  capabilities: Partial<PluginSessionOpenCapabilities> = {},
): PluginSessionOpenRequest {
  return {
    agentId: AGENT,
    workspaceId: null,
    provider: "claude",
    cwd: "/work",
    reason: "create",
    purpose: "interactive",
    title: null,
    background: false,
    labels: {},
    metadata: { "staff-level-paseo.tools": "native" },
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true, ...capabilities },
    tools: [],
    env: {},
    mcpServers: {},
    ...changes,
  };
}

test("lite agents get three tools, normal agents six, and pacing off leaves three", () => {
  const { tools } = setup();
  assert.deepEqual(names(toolsFor(tools, { lite: true, pacing: true })), BASIC);
  assert.deepEqual(names(toolsFor(tools, { lite: false, pacing: true })), ALL);
  assert.deepEqual(names(toolsFor(tools, { lite: false, pacing: false })), BASIC);
});

test("the pacing text does not steer a new agent to a wrong provider or a full quota", () => {
  const spawning = PACING_INSTRUCTIONS.split("\n\n").find((paragraph) => paragraph.startsWith("Before you create")) ?? "";
  for (const words of [
    /quota, not a provider id/, /choosing-a-model/, /list_providers/, /list_models/, /available/, /only when its models suit/,
    /any window that applies to the model/i, /used up/, /100%/, /unless .*15 minutes/,
    /usedBy/, /empty/, /none was seen/,
  ]) assert.match(spawning, words);
  assert.match(PACING_INSTRUCTIONS, /refuses an earlier handoff only when .*reading/);
});

test("hand_off_self says when an early handoff is refused", () => {
  const { description } = named(setup().tools, "hand_off_self");
  assert.match(description, /refused earlier, but only when Paseo has a reading of your quota/);
});

test("null for an optional argument counts as left out, and the listed schema stays simple", async () => {
  const { tools, handOffs } = setup();
  const signals = named(tools, "get_pace_signals");
  const compact = named(tools, "compact_self");
  const handOff = named(tools, "hand_off_self");
  assert.equal((await signals.run({ detail: null }, AGENT)).text, `signals ${AGENT} false`);
  assert.equal((await compact.run({ focus: "plan", force: null }, AGENT)).text, `compact ${AGENT} plan false`);
  await handOff.run({ provider: "opencode/kimi", note: "n", effort: null }, AGENT);
  assert.equal(handOffs[0].effort, undefined);
  assert.ok(!compact.input.safeParse({ focus: null }).success, "a required argument still is");
  assert.ok(!signals.input.safeParse({ detail: "yes" }).success);
  // Paseo derives the native tool's schema itself, for either direction.
  for (const io of ["input", "output"] as const) {
    const { properties, required } = z.toJSONSchema(compact.input, { io });
    assert.deepEqual(properties?.force, { type: "boolean", description: "Compact even while your subagents run. Default false." });
    assert.deepEqual(required, ["focus"]);
  }
});

test("a tool of a group is offered to that group only", () => {
  const { tools } = setup();
  const grouped = [...tools, { ...tools[0], name: "light_grep", group: "light-grep" }];
  assert.deepEqual(names(toolsFor(grouped, { lite: false, pacing: true })), ALL);
  assert.deepEqual(names(toolsFor(grouped, { lite: false, pacing: true, groups: ["light-grep"] })), [...ALL, "light_grep"]);
});

const withConfig = () => mcpConfig;

test("openWith attaches native tools and the texts, keeping what the request has", () => {
  const { tools } = setup();
  const other = { name: "other", description: "", input: tools[0].input, execute: () => ({}) };
  const opened = openWith(openRequest({ tools: [other], appendSystemPrompt: ["first"] }), tools, ["rule", "pace"], withConfig);
  assert.deepEqual(names(opened.tools), ["other", ...ALL]);
  assert.deepEqual(opened.appendSystemPrompt, ["first", "rule", "pace"]);
  assert.deepEqual(opened.mcpServers, {});
  assert.equal(openWith(openRequest(), tools, [], withConfig).appendSystemPrompt, undefined);
});

test("openWith uses the server for exactly what the session cannot take", () => {
  const { tools } = setup();
  const own = { type: "http" as const, url: "http://127.0.0.1:2/mcp" };
  const cases = [
    { capabilities: { tools: false }, parts: { tools: true, instructions: false }, prompt: ["rule"], native: 0 },
    { capabilities: { appendSystemPrompt: false }, parts: { tools: false, instructions: true }, prompt: undefined, native: 6 },
    { capabilities: { tools: false, appendSystemPrompt: false }, parts: { tools: true, instructions: true }, prompt: undefined, native: 0 },
  ];
  for (const { capabilities, parts, prompt, native } of cases) {
    const asked: unknown[] = [];
    const opened = openWith(openRequest({ mcpServers: { own } }, capabilities), tools, ["rule"], (needed) => {
      asked.push(needed);
      return mcpConfig;
    });
    assert.deepEqual(asked, [parts]);
    assert.deepEqual(opened.mcpServers, { own, staff_level_paseo: mcpConfig });
    assert.deepEqual(opened.appendSystemPrompt, prompt);
    assert.equal(opened.tools.length, native);
  }
});

test("a session that takes neither tools nor servers still gets the text, env and wrap", () => {
  const { tools } = setup();
  const launch = { env: { KEEP: "1" }, wrap: ["/bin/sandbox"] as const };
  const opened = openWith(openRequest(launch, { tools: false, mcpServers: false }), tools, ["rule"], withConfig);
  assert.deepEqual(opened.appendSystemPrompt, ["rule"]);
  assert.deepEqual(opened.env, launch.env);
  assert.deepEqual(opened.wrap, launch.wrap);
  assert.deepEqual(opened.mcpServers, {});
});

test("openWith builds the server's config only when it is needed, and opens without one it cannot build", (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const { tools } = setup();
  const unreadable = () => { throw new Error("EACCES"); };
  assert.deepEqual(names(openWith(openRequest(), tools, ["rule"], unreadable).tools), ALL);
  assert.equal(logged.mock.callCount(), 0);
  const opened = openWith(openRequest({}, { tools: false }), tools, ["rule"], unreadable);
  assert.deepEqual([opened.appendSystemPrompt, opened.mcpServers], [["rule"], {}]);
  assert.match(String(logged.mock.calls[0].arguments[0]), /EACCES/);
});

test("a native tool call acts for the calling agent", async () => {
  const { tools } = setup();
  const opened = openWith(openRequest(), tools, [], withConfig);
  const compact = opened.tools.find((tool) => tool.name === "compact_self");
  const context = { agent: { id: AGENT } } as AgentToolContext;
  assert.deepEqual(await compact?.execute({ focus: "plan" }, context), { text: `compact ${AGENT} plan false` });
});

test("hand_off_self requires provider and note, and accepts effort", async () => {
  const { tools, handOffs } = setup();
  const tool = named(tools, "hand_off_self");
  assert.ok(!tool.input.safeParse({ note: "n" }).success);
  assert.ok(!tool.input.safeParse({ provider: "opencode/kimi" }).success);
  assert.ok(tool.input.safeParse({ provider: "opencode/kimi", note: "n" }).success);
  await tool.run({ provider: "opencode/kimi", note: "n", effort: "high" }, AGENT);
  assert.deepEqual(handOffs, [{ provider: "opencode/kimi", note: "n", effort: "high" }]);
});

test("a tool that acts on the agent is not queued without an agent id", async () => {
  const { tools, handOffs } = setup();
  const { text } = await named(tools, "hand_off_self").run({ provider: "opencode/kimi", note: "n" }, null);
  assert.match(text, /^Not queued: .*agent id/);
  assert.deepEqual(handOffs, []);
});

test("get_front_cost reads the tree of a Paseo agent id only", async () => {
  const { tools } = setup();
  const tool = named(tools, "get_front_cost");
  assert.equal((await tool.run({ agentId: "nope" }, null)).text, "agentId must be a Paseo agent id.");
  assert.equal((await tool.run({ agentId: AGENT }, null)).text, "No Paseo agent with that id.");
});

test("get_front_cost and the instructions say that a price is not a bill", async () => {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 7, costUsd: 12, unpricedCalls: 1 };
  const { tools } = setup({
    spend: {
      agentPace: async () => ({
        own: usage,
        tree: usage,
        descendants: 2,
        burn: { m5: usage, m15: usage, m60: usage },
        context: { lastCompactionAt: null, callsSinceCompaction: 0, growthPerCall: null },
        recordedThrough: null,
      }),
    },
  });
  assert.equal(
    (await named(tools, "get_front_cost").run({ agentId: AGENT }, null)).text,
    "$12.00+ (API-equivalent, not a bill) across the agent and 2 agents under it, 7 model calls.",
  );
  assert.match(PACING_INSTRUCTIONS, /They are not a bill: never report them as money spent\./);
});

test("with pacing off, a pacing tool an open agent still has says so", async () => {
  const { tools, handOffs } = setup({ pacing: false });
  const { text } = await named(tools, "hand_off_self").run({ provider: "opencode/kimi", note: "n" }, AGENT);
  assert.equal(text, "Agent pacing is off in Settings → Plugins → Staff Level Paseo → Agent pacing. Continue at your current pace.");
  assert.deepEqual(handOffs, []);
});

test("get_provider_usage returns the snapshot with pace fields and usedBy, and no spend entry", async () => {
  const { tools } = setup();
  const { text, structuredContent } = await named(tools, "get_provider_usage").run({}, AGENT);
  assert.deepEqual(JSON.parse(text), structuredContent);
  const { providers } = JSON.parse(text);
  assert.deepEqual(providers.map((provider: { id: string }) => provider.id), ["claude", "codex"]);
  assert.deepEqual(Object.keys(providers[0]).sort(), [
    "balances", "error", "id", "label", "observedAt", "planLabel", "status", "usedBy", "windows",
  ]);
  assert.deepEqual(providers.map((provider: { usedBy: string[] }) => provider.usedBy), [["claude", "opencode"], []]);
  for (const key of ["minutesToReset", "forecastPctAtReset", "runsOutAt", "usedPct", "durationMinutes"]) {
    assert.ok(key in providers[0].windows[0], key);
  }
});

test("get_provider_usage keeps both logins of one source, and answers when usedBy cannot be read", async (t) => {
  t.mock.method(console, "error", () => {});
  const { tools } = setup({
    automation: {
      usage: async () => toSnapshot([claude, claude], "2026-12-25T14:40:00.000Z"),
      usedBy: async () => { throw new Error("offline"); },
    },
  });
  const { text } = await named(tools, "get_provider_usage").run({}, null);
  const { providers } = JSON.parse(text);
  assert.equal(providers.length, 2);
  assert.ok(!("usedBy" in providers[0]));
});

interface ServerSetup { pacing?: boolean; auth?: { token?: string; tokenPath?: string; jobSecret?: string } }

async function server(t: TestContext, { pacing = true, auth = { token: TOKEN, jobSecret: "made up" } }: ServerSetup = {}) {
  const { tools } = setup({ pacing });
  const grep = { ...tools[0], name: "light_grep", group: "light-grep" };
  const review = { ...tools[0], name: "propose", group: "review" };
  const setUp = { ...tools[0], name: "save", group: "setup" };
  const mcp = new UsageMcpServer([...tools, grep, review, setUp], () => pacing, { port: 0, lightGrep: "read first lines first", ...auth });
  await mcp.start();
  t.after(() => mcp.stop());
  const address = mcp.address();
  assert.ok(address);
  const call = async (method: string, params: object = {}, { query = `agent=${AGENT}`, token = TOKEN } = {}) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/mcp?${query}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return { status: response.status, body: await response.json() };
  };
  return { mcp, address, call };
}

test("the HTTP server lists the same names and schemas", async (t) => {
  const { address, call } = await server(t);
  assert.equal(address.address, "127.0.0.1");
  assert.equal((await call("tools/list", {}, { token: "wrong" })).status, 401);
  const listed = (await call("tools/list")).body.result.tools;
  assert.deepEqual(names(listed), ALL);
  const handOff = listed.at(-1).inputSchema;
  assert.equal(handOff.type, "object");
  assert.deepEqual(handOff.required, ["provider", "note"]);
  assert.deepEqual(Object.keys(handOff.properties), ["provider", "note", "effort"]);
  assert.equal(listed[4].inputSchema.required.join(), "focus");
  assert.equal(listed[3].inputSchema.required, undefined);
  assert.deepEqual(names((await call("tools/list", {}, { query: "lite=1" })).body.result.tools), BASIC);
});

test("the HTTP server checks the token before anything else", async (t) => {
  const { address } = await server(t);
  const get = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, init);
    return [response.status, await response.json()];
  };
  const refused = [401, { error: "unauthorized" }];
  assert.deepEqual(await get("/mcp", { method: "POST", body: "{}" }), refused, "no header at all");
  assert.deepEqual(await get("/health"), refused);
  assert.deepEqual(await get("/anything"), refused);
  const headers = { authorization: `Bearer ${TOKEN}` };
  assert.deepEqual(await get("/health", { headers }), [404, { error: "not found" }]);
});

test("an unreadable token file refuses every request without naming the cause", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const directory = await mkdtemp(join(tmpdir(), "mcp-token-"));
  t.after(() => rm(directory, { recursive: true }));
  const { call } = await server(t, { auth: { tokenPath: directory } });
  assert.deepEqual(await call("tools/list"), { status: 500, body: { error: "the server's token cannot be read" } });
  assert.match(String(logged.mock.calls[0].arguments[0]), /EISDIR/);
});

test("a lite HTTP call runs a basic tool and answers a pacing tool with the off text", async (t) => {
  const { call } = await server(t);
  const query = `agent=${AGENT}&lite=1`;
  const cost = await call("tools/call", { name: "get_front_cost", arguments: { agentId: AGENT } }, { query });
  assert.equal(cost.body.result.content[0].text, "No Paseo agent with that id.");
  const pacing = await call("tools/call", { name: "get_pace_signals", arguments: {} }, { query });
  assert.match(pacing.body.result.content[0].text, /^Agent pacing is off/);
  const allowed = await call("tools/call", { name: "get_pace_signals", arguments: { detail: null } });
  assert.equal(allowed.body.result.content[0].text, `signals ${AGENT} false`);
});

test("the HTTP server carries the rules for every agent, and the pacing text for normal ones", async (t) => {
  const { call } = await server(t);
  const texts = async (query: string) => (await call("initialize", {}, { query })).body.result.instructions;
  assert.equal(await texts("text=1"), sessionInstructions({ lite: false, pacing: true, lightGrep: null }).join("\n\n"));
  assert.equal(await texts("lite=1&text=1"), EVIDENCE_RULE);
  assert.match(await texts("group=light-grep&text=1"), /read first lines first/);
  assert.equal(await texts("general=0&text=1"), sessionInstructions({ lite: false, pacing: false, lightGrep: null }).join("\n\n"));
  // The address an older agent saved has no marks. The open hook gives that agent the rules.
  assert.equal(await texts(`agent=${AGENT}`), PACING_INSTRUCTIONS);
  assert.equal(await texts("lite=1"), undefined);
  assert.equal(await texts("text=0"), undefined);
});

test("the HTTP server lists a group's tools to that group, and none when Paseo delivers them", async (t) => {
  const { call } = await server(t);
  const listed = async (query: string) => names((await call("tools/list", {}, { query })).body.result.tools);
  assert.deepEqual(await listed("group=light-grep"), [...ALL, "light_grep"]);
  assert.deepEqual(await listed("group=light-grep&general=0"), ["light_grep"]);
  assert.deepEqual(await listed("tools=0"), []);
  const refused = await call("tools/call", { name: "light_grep", arguments: {} });
  assert.equal(refused.body.result.content[0].text, "This tool is not offered to this agent.");
});

const OTHER = "99999999-2222-3333-4444-555555555555";
const JOB = { lite: true, groups: ["review"], general: false, parts: { tools: true, instructions: false } };
const queryOf = (mcp: UsageMcpServer, agentId = AGENT) => new URL(mcp.config(agentId, JOB).url).searchParams;

test("the tools of the plugin's own agents are only at the address that their agent got", async (t) => {
  const { mcp, call } = await server(t);
  const listed = async (query: URLSearchParams) => names((await call("tools/list", {}, { query: String(query) })).body.result.tools);
  const run = async (query: URLSearchParams) => (
    (await call("tools/call", { name: "propose", arguments: {} }, { query: String(query) })).body.result.content[0].text
  );
  const changed = (change: (query: URLSearchParams) => void) => {
    const query = queryOf(mcp);
    change(query);
    return query;
  };
  assert.deepEqual(await listed(queryOf(mcp)), ["propose"]);
  assert.doesNotMatch(await run(queryOf(mcp)), /not offered/);
  for (const [what, query] of [
    ["no key", changed((query) => query.delete("key"))],
    ["a made up key", changed((query) => query.set("key", "0".repeat(64)))],
    ["a key that is no key", changed((query) => query.set("key", "é".repeat(64)))],
    ["the token as the key", changed((query) => query.set("key", TOKEN))],
    ["another agent", changed((query) => query.set("agent", OTHER))],
    ["no agent", changed((query) => query.delete("agent"))],
    ["another job", changed((query) => query.set("group", "setup"))],
  ] as const) {
    assert.deepEqual(await listed(query), [], what);
    assert.match(await run(query), /not offered/, what);
  }
});

test("a normal agent that names a job in its address keeps its own tools and gets no more", async (t) => {
  const { call } = await server(t);
  const { tools } = (await call("tools/list", {}, { query: `agent=${AGENT}&text=1&group=review&group=light-grep` })).body.result;
  assert.deepEqual(names(tools), [...ALL, "light_grep"]);
});

test("the address of an own agent still works after a reload of the plugin, and in no other installation", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "mcp-secret-"));
  t.after(() => rm(directory, { recursive: true }));
  const auth = { token: TOKEN, tokenPath: join(directory, "mcp-token") };
  const before = await server(t, { auth });
  const query = String(queryOf(before.mcp));
  const listed = async ({ call }: typeof before) => names((await call("tools/list", {}, { query })).body.result.tools);
  assert.deepEqual(await listed(before), ["propose"]);
  assert.deepEqual(await listed(await server(t, { auth })), ["propose"]);
  assert.deepEqual(await listed(await server(t)), []);
  assert.equal((await stat(join(directory, "mcp-job-secret"))).mode & 0o777, 0o600);
});

test("HTTP calls run the tool for the agent in the URL, and report invalid input as a tool error", async (t) => {
  const { call } = await server(t);
  const ran = await call("tools/call", { name: "get_pace_signals", arguments: { detail: true } });
  assert.deepEqual(ran.body.result, { content: [{ type: "text", text: `signals ${AGENT} true` }] });
  const unexpanded = await call("tools/call", { name: "get_pace_signals" }, { query: "agent=${PASEO_AGENT_ID}" });
  assert.equal(unexpanded.body.result.content[0].text, "signals null false");
  const invalid = await call("tools/call", { name: "hand_off_self", arguments: { note: "n" } });
  assert.equal(invalid.status, 200);
  assert.equal(invalid.body.result.isError, true);
  assert.match(invalid.body.result.content[0].text, /provider/);
  assert.equal((await call("tools/call", { name: "nothing" })).body.error.code, -32602);
});

test("the HTTP server answers a lite or switched-off pacing call with the off text", async (t) => {
  const { call } = await server(t, { pacing: false });
  assert.deepEqual(names((await call("tools/list")).body.result.tools), BASIC);
  const off = await call("tools/call", { name: "compact_self", arguments: {} });
  assert.match(off.body.result.content[0].text, /^Agent pacing is off/);
});

test("the server config points at loopback with the token, and both port variables set the port", (t) => {
  const variables = ["PASEO_STAFF_LEVEL_PASEO_MCP_PORT", "PASEO_USAGE_LIMITS_MCP_PORT"];
  const before = variables.map((name) => process.env[name]);
  t.after(() => variables.forEach((name, index) => {
    const value = before[index];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }));
  const session = { lite: true, groups: ["light-grep"], general: true, parts: { tools: true, instructions: false } };
  process.env.PASEO_USAGE_LIMITS_MCP_PORT = "4321";
  delete process.env.PASEO_STAFF_LEVEL_PASEO_MCP_PORT;
  assert.deepEqual(new UsageMcpServer([], () => true, { token: TOKEN }).config(AGENT, session), {
    type: "http",
    url: `http://127.0.0.1:4321/mcp?agent=${AGENT}&lite=1&group=light-grep&text=0`,
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  process.env.PASEO_STAFF_LEVEL_PASEO_MCP_PORT = "4322";
  assert.match(new UsageMcpServer([], () => true, { token: TOKEN }).config(AGENT, session).url, /:4322\//);
  const text = new UsageMcpServer([], () => true, { token: TOKEN }).config(AGENT, { lite: false, groups: [], general: false, parts: { tools: false, instructions: true } });
  assert.match(text.url, /\?agent=[^&]+&general=0&tools=0&text=1$/);
});
