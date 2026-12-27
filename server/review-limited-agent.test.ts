import assert from "node:assert/strict";
import test from "node:test";

import {
  acceptAsks,
  helperSupport,
  ownAgentConfig,
  skillRecorder,
  whyNoOwnAgent,
  type LimitPaseo,
} from "./review-limited-agent.ts";

function paseoWith(providers: Record<string, unknown> = {}, modes: object[] = [], settings: object = {}): LimitPaseo {
  return {
    config: { get: async () => ({ config: { providers, ...settings } }) },
    providers: { listModes: async () => ({ modes }) },
  } as unknown as LimitPaseo;
}

const CLAUDE_MODES = [
  { id: "default", colorTier: "safe" },
  { id: "bypass", colorTier: "dangerous", isUnattended: true },
];

function helper(provider: string, effort = "") {
  return { provider, model: "small", effort };
}

test("Claude: no settings of the user's, no built-in tools, and only Paseo's tools, of which these are approved", async () => {
  const config = await ownAgentConfig(paseoWith({}, CLAUDE_MODES), helper("claude", "low"), ["read_usage"]);

  assert.deepEqual(config, {
    provider: "claude/small",
    modeId: "default",
    thinkingOptionId: "low",
    options: {
      extraArgs: { "setting-sources": "", "strict-mcp-config": null, tools: "" },
      allowedTools: [],
      settings: { permissions: { allow: [] } },
    },
    toolPolicy: { preapproved: [{ kind: "mcp", server: "paseo", tool: "read_usage" }], unmatched: "deny" },
  });
});

test("OpenCode: everything else is denied outright", async () => {
  const config = await ownAgentConfig(paseoWith(), helper("opencode"), ["read_usage"]);

  assert.deepEqual(config.options, { permission: "deny", auto_accept: false });
  assert.equal(config.toolPolicy?.unmatched, "deny");
});

test("a custom provider is limited as the one it extends", async () => {
  const profiles = { zai: { extends: "claude", env: { ANTHROPIC_BASE_URL: "https://z.test" } }, again: { extends: "zai" } };

  const config = await ownAgentConfig(paseoWith(profiles, CLAUDE_MODES), helper("again"), []);

  assert.equal(config.provider, "again/small");
  assert.deepEqual((config.options as { extraArgs: object }).extraArgs, { "setting-sources": "", "strict-mcp-config": null, tools: "" });
});

const USAGE_TOOL = { kind: "mcp", server: "paseo", tool: "read_usage" };

test("Codex: no writes, no network and no web search; Paseo refuses what it asks for", async () => {
  const modes = [{ id: "auto", colorTier: "moderate" }, { id: "full-access", colorTier: "dangerous", isUnattended: true }];

  for (const provider of ["codex", "work"]) {
    const config = await ownAgentConfig(paseoWith({ work: { extends: "codex" } }, modes), helper(provider), ["read_usage"]);

    assert.equal(config.modeId, "auto");
    assert.deepEqual(config.options, { sandbox_mode: "read-only", web_search: "disabled" });
    assert.deepEqual(config.toolPolicy, { preapproved: [USAGE_TOOL], unmatched: "deny" });
  }
});

test("where Paseo cannot recognise the plugin's tools in a request, the plugin gets it to answer", async () => {
  const paseo = paseoWith({ gem: { extends: "acp", command: ["gemini"] } }, [{ id: "ask", colorTier: "safe" }]);
  const unmatched = async (provider: string) => (await ownAgentConfig(paseo, helper(provider), ["read_usage"])).toolPolicy;

  for (const provider of ["omp", "gem", "from-a-plugin"]) {
    assert.deepEqual(await unmatched(provider), { preapproved: [USAGE_TOOL], unmatched: "ask" }, provider);
  }
  for (const provider of ["copilot", "pi"]) assert.equal((await unmatched(provider))?.unmatched, "deny", provider);
});

test("an ACP agent does not inherit a setting that accepts everything", async () => {
  const paseo = paseoWith({ gem: { extends: "acp", options: { auto_accept: true } } });

  for (const provider of ["copilot", "gem"]) {
    assert.deepEqual((await ownAgentConfig(paseo, helper(provider), [])).options, { auto_accept: false }, provider);
  }
  // Options that a provider does not know can make Paseo refuse the agent.
  for (const provider of ["pi", "omp", "from-a-plugin"]) {
    assert.equal("options" in await ownAgentConfig(paseo, helper(provider), []), false, provider);
  }
});

const GOOSE_MODES = [
  { id: "auto", label: "auto", description: "Automatically approve tool calls" },
  { id: "approve", label: "approve", description: "Ask before every tool call" },
  { id: "smart_approve", label: "smart_approve", description: "Ask only for sensitive tool calls" },
];

test("an ACP agent starts in the mode that is known to ask before each tool, and else in its own default", async () => {
  const start = async (modes: object[]) => (await ownAgentConfig(paseoWith({ acp: { extends: "acp" } }, modes), helper("acp"), [])).modeId;

  assert.equal(await start(GOOSE_MODES), "approve");
  // The same name elsewhere can mean that everything is approved.
  assert.equal(await start([{ id: "approve", label: "Approve", description: "Approve all" }]), undefined);
  assert.equal(await start([{ id: "default", label: "Default", description: "Prompts for approval" }]), undefined);
});

test("a provider with its own command or extra arguments still gets every limit that Paseo can pass on", async () => {
  const profiles = {
    wrapped: { extends: "claude", command: ["wrapper", "claude"] },
    flagged: { extends: "claude", options: { extraArgs: { "mcp-config": "x" } } },
  };
  const paseo = paseoWith(profiles, CLAUDE_MODES);
  const { options, toolPolicy } = await ownAgentConfig(paseo, helper("claude"), ["read_usage"]);

  for (const provider of ["wrapped", "flagged"]) {
    const config = await ownAgentConfig(paseo, helper(provider), ["read_usage"]);
    assert.deepEqual({ options: config.options, toolPolicy: config.toolPolicy }, { options, toolPolicy }, provider);
  }
});

test("starts nothing where the agent could not reach the plugin's tools, and says what to do", async () => {
  const cases: Array<[string, LimitPaseo, RegExp]> = [
    ["claude", paseoWith({}, [], { tools: { enabled: false } }), /Paseo's tools are off.*Enable tools/s],
    ["pi", paseoWith({}, [], { mcp: { injectIntoAgents: false } }), /Paseo's tools are off.*Enable tools/s],
    ["codex", paseoWith({ codex: { paseoTools: { enabled: false } } }), /Paseo's tools are off for this provider/],
    ["gem", paseoWith({ gem: { extends: "acp", options: { supportsMcpServers: false } } }), /takes no MCP servers/],
    ["again", paseoWith({ gem: { extends: "acp", params: { supportsMcpServers: false } }, again: { extends: "gem" } }), /takes no MCP servers/],
  ];

  for (const [provider, paseo, why] of cases) {
    await assert.rejects(ownAgentConfig(paseo, helper(provider), []), why, provider);
    assert.match(await whyNoOwnAgent(paseo, provider) ?? "", why, provider);
  }
  // Newer daemons send both settings, and the older one can be out of date.
  assert.equal(await whyNoOwnAgent(paseoWith({}, [], { tools: { enabled: true }, mcp: { injectIntoAgents: false } }), "claude"), null);
  // Paseo reads this one from the provider's own entry only.
  const base = paseoWith({ codex: { paseoTools: { enabled: false } }, work: { extends: "codex" } });
  assert.equal(await whyNoOwnAgent(base, "work"), null);
  for (const provider of ["claude", "opencode", "codex", "copilot", "pi", "omp", "nobody"]) {
    assert.equal(await whyNoOwnAgent(paseoWith(), provider), null, provider);
  }
});

test("knows whose skill use a provider's transcripts show", () => {
  const profiles = {
    work: { extends: "codex" },
    zai: { extends: "claude" },
    elsewhere: { extends: "claude", env: { CLAUDE_CONFIG_DIR: "/other" } },
    wrapped: { extends: "claude", command: ["docker", "run", "claude"] },
    gem: { extends: "acp", command: ["gemini"] },
    omp: { env: { HOME: "/other" } },
  };
  const of = (provider: string) => skillRecorder(provider, profiles);

  assert.deepEqual(["claude", "zai", "work", "copilot"].map(of), ["claude", "claude", "codex", "copilot"]);
  // Its transcripts may be where the plugin does not look, or it is not known at all.
  assert.deepEqual(["elsewhere", "wrapped", "gem", "nobody", "omp"].map(of), [null, null, null, null, null]);
});

test("says whether the agent of an Accept asks before it changes something", async () => {
  const paseo = paseoWith({ work: { extends: "codex" }, flagged: { extends: "claude", options: { extraArgs: {} } } });
  const asks = (provider: string) => acceptAsks(paseo, provider);

  assert.deepEqual(await Promise.all(["claude", "opencode", "codex", "work", "pi", "flagged", "nobody"].map(asks)),
    [true, true, false, false, false, false, false]);
});

test("says for every provider, before it is chosen, what the plugin's own agents could do there without asking", async () => {
  const profiles = {
    claude: { command: ["/opt/bin/claude"] },
    work: { extends: "codex" },
    gem: { extends: "acp", command: ["gemini"] },
    goose: { extends: "acp", command: ["goose", "acp"] },
    flagged: { extends: "claude", options: { extraArgs: {} } },
    wrapped: { extends: "codex", command: ["wrapper", "codex"] },
    toolless: { extends: "acp", options: { supportsMcpServers: false } },
  };
  const names = ["claude", "opencode", "codex", "work", "pi", "omp", "copilot", "gem", "goose", "flagged", "wrapped", "loner", "toolless"];
  const modes: Record<string, object[]> = { goose: GOOSE_MODES, flagged: CLAUDE_MODES, wrapped: CLAUDE_MODES };
  const entries = names.map((provider) => ({ provider, modes: modes[provider] }));
  const paseo = { config: { get: async () => ({ config: { providers: profiles } }) }, providers: { snapshot: async () => ({ entries }) } };

  const support = await helperSupport(paseo as unknown as LimitPaseo);

  assert.deepEqual(support.map(({ provider }) => provider), names);
  const note = (name: string) => support.find(({ provider }) => provider === name)?.note ?? "";
  // Limited to the plugin's own tools: nothing to agree to.
  assert.deepEqual(support.filter((entry) => entry.note === null).map(({ provider }) => provider), ["claude", "opencode"]);
  for (const name of names.slice(2, -1)) assert.match(note(name), /refuse/, name);
  for (const name of ["codex", "work"]) assert.match(note(name), /read any of your files.*any command that your Codex rules allow, with your full rights.*MCP servers in your Codex settings/s, name);
  assert.match(note("pi"), /never asks.*nothing that the plugin could refuse.*run any command and change any file/s);
  assert.match(note("omp"), /read any of your files and open web pages/);
  assert.match(note("copilot"), /run commands that only read/);
  for (const name of ["flagged", "wrapped"]) assert.match(note(name), /cannot tell.*run commands and change files/s, name);
  for (const name of ["gem", "loner"]) assert.match(note(name), /own default mode, which may not ask at all.*run commands and change files/s, name);
  assert.match(note("goose"), /asks before every tool call, except/);
  assert.match(note("toolless"), /takes no MCP servers/);
});

test("an agent that a person talks to is limited the same, and is told how to ask", async () => {
  const paseo = paseoWith({}, CLAUDE_MODES);
  const alone = await ownAgentConfig(paseo, helper("claude"), ["read_usage"]);
  const attended = await ownAgentConfig(paseo, helper("claude"), ["read_usage"], "Ask in the chat.");
  assert.deepEqual(attended, { ...alone, toolPolicy: { ...alone.toolPolicy, denyMessage: "Ask in the chat." } });
});
