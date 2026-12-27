// What the plugin's own agents may do, set by their provider's settings and not by their prompt.
import type { PaseoAgentConfig, PaseoApi } from "@getpaseo/client";
import type { Helper, HelperSupport } from "../shared/features.ts";

export type LimitPaseo = Pick<PaseoApi, "providers" | "config">;
type PaseoAgentMode = NonNullable<Awaited<ReturnType<PaseoApi["providers"]["listModes"]>>["modes"]>[number];

/** The server under which Paseo hands plugin tools to an agent, as a tool policy names it. */
const PASEO_SERVER = "paseo";
const BUILT_IN = new Set(["claude", "codex", "copilot", "opencode", "pi", "omp"]);
/** Variables that move a harness's settings and transcripts to where the plugin does not look. */
const MOVES_HOME = ["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "PI_CODING_AGENT_DIR"];

/** A provider's entry in Paseo's settings. */
export interface ProviderProfile {
  extends?: string;
  command?: readonly string[];
  env?: Record<string, string>;
  options?: Record<string, unknown>;
  params?: Record<string, unknown>;
  paseoTools?: { enabled?: boolean };
}

export type ProviderProfiles = Readonly<Record<string, ProviderProfile | undefined>>;

interface Adapter {
  /** The built-in provider it runs on, or null when that cannot be told. */
  base: string | null;
  /** The entry itself and those it extends. */
  chain: ProviderProfile[];
}

function adapterOf(provider: string, profiles: ProviderProfiles): Adapter {
  const chain: ProviderProfile[] = [];
  const seen = new Set<string>();
  let id = provider;
  while (!seen.has(id)) {
    seen.add(id);
    const profile = profiles[id];
    if (profile) chain.push(profile);
    if (!profile?.extends) return { base: BUILT_IN.has(id) ? id : null, chain };
    id = profile.extends;
  }
  return { base: null, chain };
}

/** Whether a command is something else than the provider's own binary. */
function replacesBinary(base: string, chain: readonly ProviderProfile[]): boolean {
  return chain.some(({ command }) => command && !(command.length === 1 && command[0].split(/[\\/]/).at(-1) === base));
}

/** Claude's `extraArgs` can add an MCP server or skip permissions, past anything set for one agent. */
function addsFlags(chain: readonly ProviderProfile[]): boolean {
  return chain.some(({ options, params }) => (options ?? params)?.extraArgs !== undefined);
}

/**
 * Whose skill use the transcripts of a provider's agents show: the built-in provider it runs on. Null when
 * that cannot be told, or its transcripts may be where the plugin does not look.
 */
export function skillRecorder(provider: string, profiles: ProviderProfiles): string | null {
  const { base, chain } = adapterOf(provider, profiles);
  if (base === null || replacesBinary(base, chain)) return null;
  return chain.some(({ env }) => MOVES_HOME.some((name) => env?.[name] !== undefined)) ? null : base;
}

export async function providerProfiles(paseo: Pick<PaseoApi, "config">): Promise<ProviderProfiles> {
  const { config } = await paseo.config.get();
  return config.providers as ProviderProfiles;
}

/** The adapters that name the MCP server and tool in each request, or never ask: there Paseo's tool policy is enough. */
const POLICY_KNOWS_TOOLS = new Set(["claude", "opencode", "codex", "copilot", "pi"]);

const isAcp = ({ base, chain }: Adapter) => base === "copilot" || chain.some((profile) => profile.extends === "acp");

/** The most that a provider lets Paseo take away from one agent. Undefined where there is no such option. */
function carefulOptions(adapter: Adapter): PaseoAgentConfig["options"] {
  // OpenCode takes the last rule that matches; Paseo appends the approved tools after this one.
  if (adapter.base === "opencode") return { permission: "deny", auto_accept: false };
  if (adapter.base === "claude") {
    return {
      // No settings of the user's, so none of their allow rules or hooks; none of their MCP servers;
      // and no tools of Claude's own.
      extraArgs: { "setting-sources": "", "strict-mcp-config": null, tools: "" },
      // These replace what a custom provider's own options allow.
      allowedTools: [],
      settings: { permissions: { allow: [] } },
    };
  }
  // The MCP servers in the user's Codex settings stay: no option switches them all off.
  if (adapter.base === "codex") return { sandbox_mode: "read-only", web_search: "disabled" };
  return isAcp(adapter) ? { auto_accept: false } : undefined;
}

/** Whether `carefulOptions` leaves nothing but the plugin's tools. Not known for a command or arguments of the user's own. */
function isLimited({ base, chain }: Adapter): boolean {
  if (base === null || replacesBinary(base, chain)) return false;
  return base === "opencode" || (base === "claude" && !addsFlags(chain));
}

const REFUSES = "The plugin refuses every permission request that is not for its own tools.";

/** What an agent with `carefulOptions` can still do without asking anybody, or null for nothing. */
function unaskedNote(adapter: Adapter, modes: readonly PaseoAgentMode[]): string | null {
  const { base, chain } = adapter;
  if (isLimited(adapter)) return null;
  const known = base !== null && !replacesBinary(base, chain) && !addsFlags(chain);
  if (known && base === "codex") {
    return "Without asking, the agent can read any of your files, run commands that change nothing, "
      + "run any command that your Codex rules allow, with your full rights, "
      + `and use tools of the MCP servers in your Codex settings that need no approval. ${REFUSES}`;
  }
  if (known && base === "copilot") {
    return `Without asking, the agent can read files, run commands that only read, and do what you always allow in Copilot. ${REFUSES}`;
  }
  if (known && base === "omp") {
    return `Without asking, the agent can read any of your files and open web pages, and do what your Oh My Pi settings allow. ${REFUSES}`;
  }
  if (known && base === "pi") {
    return "Pi never asks for permission, so there is nothing that the plugin could refuse: the agent can run any command and change any file, as you can.";
  }
  if (base === null && modes.some(asksForEachTool)) {
    return `The agent asks before every tool call, except for tools that you always allow in this provider's own settings. ${REFUSES}`;
  }
  if (base === null && !chosenMode(modes)) {
    return "The agent starts in this provider's own default mode, which may not ask at all: it may run commands and change files. "
      + REFUSES;
  }
  return `The plugin cannot tell what the agent does here without asking: it may run commands and change files. ${REFUSES}`;
}

/** Why an agent of this provider could not reach the plugin's tools, and the way out. Null when it can. */
function whyNoTools(provider: string, profiles: ProviderProfiles, paseoTools: boolean): string | null {
  const place = "in Paseo's settings";
  if (!paseoTools) return `Paseo's tools are off, so the plugin's own agents cannot work. Turn on Enable tools ${place}, under Tools & prompts.`;
  if (profiles[provider]?.paseoTools?.enabled === false) {
    return `Paseo's tools are off for this provider, so the plugin's own agents cannot work on it. Turn them on ${place}, or choose another provider.`;
  }
  const adapter = adapterOf(provider, profiles);
  const set = adapter.chain.map(({ options, params }) => (options ?? params)?.supportsMcpServers).find((value) => value !== undefined);
  if (isAcp(adapter) && set === false) {
    return "This provider takes no MCP servers, so the plugin's own agents could not use the plugin's tools. Choose another provider.";
  }
  return null;
}

async function agentSettings(paseo: Pick<PaseoApi, "config">): Promise<{ profiles: ProviderProfiles; paseoTools: boolean }> {
  const { config } = await paseo.config.get();
  return {
    profiles: config.providers as ProviderProfiles,
    paseoTools: config.tools?.enabled ?? config.mcp?.injectIntoAgents ?? true,
  };
}

/** Why the plugin starts no agent of its own on this provider, or null when it does. */
export async function whyNoOwnAgent(paseo: Pick<PaseoApi, "config">, provider: string): Promise<string | null> {
  const { profiles, paseoTools } = await agentSettings(paseo);
  return whyNoTools(provider, profiles, paseoTools);
}

/** What to say about each provider before it is chosen. */
export async function helperSupport(paseo: Pick<PaseoApi, "providers" | "config">): Promise<HelperSupport[]> {
  const [{ profiles, paseoTools }, { entries }] = await Promise.all([agentSettings(paseo), paseo.providers.snapshot()]);
  return entries.map(({ provider, modes }) => ({
    provider,
    note: whyNoTools(provider, profiles, paseoTools) ?? unaskedNote(adapterOf(provider, profiles), modes ?? []),
  }));
}

/**
 * Modes of ACP agents, which Paseo passes on without how much they ask. Listed only when the agent's source
 * shows that each tool call asks, and with its description, because an ID can mean something else elsewhere.
 */
const ASKS_FOR_EACH_TOOL = [
  // Goose: oi-kit-provider-types/src/goose_mode.rs and goose/src/permission/permission_inspector.rs.
  { id: "approve", description: "Ask before every tool call" },
];

function asksForEachTool({ id, description }: PaseoAgentMode): boolean {
  return ASKS_FOR_EACH_TOOL.some((known) => known.id === id && known.description === description);
}

function chosenMode(modes: readonly PaseoAgentMode[]): PaseoAgentMode | undefined {
  const attended = modes.filter((mode) => !mode.isUnattended);
  return attended.find((mode) => mode.colorTier === "safe")
    ?? attended.find((mode) => mode.colorTier === "moderate")
    ?? attended.find(asksForEachTool);
}

/**
 * The provider's normal asking mode: its safe one, else its first moderate one, else one known to ask.
 * Undefined is the provider's own default, for one without modes or whose modes do not say how much they ask.
 */
export async function askingMode(paseo: Pick<PaseoApi, "providers">, provider: string): Promise<string | undefined> {
  const { modes, error } = await paseo.providers.listModes(provider);
  if (error) throw new Error(`Cannot read the modes of ${provider}: ${error}`);
  if (!modes?.length) return undefined;
  const mode = chosenMode(modes);
  if (mode) return mode.id;
  if (modes.some((entry) => !entry.isUnattended && entry.colorTier === undefined)) return undefined;
  throw new Error(`${provider} has no mode that asks before it acts.`);
}

/** The helper's model and effort in its normal asking mode, as for any agent the user starts. */
export async function helperConfig(paseo: Pick<PaseoApi, "providers">, helper: Helper): Promise<PaseoAgentConfig> {
  const modeId = await askingMode(paseo, helper.provider);
  return {
    provider: `${helper.provider}/${helper.model}`,
    ...(modeId ? { modeId } : {}),
    ...(helper.effort ? { thinkingOptionId: helper.effort } : {}),
  };
}

/**
 * The whole `config` of an agent for these tools of the plugin. Paseo refuses its other requests, or leaves
 * them to `finishOwnAgent` where it would not recognise the tools. Rejects, in words for the user, when the
 * agent could not reach the tools at all. `refusal` is what a refused agent is told; without it, Paseo
 * says that nobody is there.
 */
export async function ownAgentConfig(
  paseo: LimitPaseo,
  helper: Helper,
  tools: readonly string[],
  refusal?: string,
): Promise<PaseoAgentConfig> {
  const { profiles, paseoTools } = await agentSettings(paseo);
  const problem = whyNoTools(helper.provider, profiles, paseoTools);
  if (problem) throw new Error(problem);
  const adapter = adapterOf(helper.provider, profiles);
  const options = carefulOptions(adapter);
  return {
    ...(await helperConfig(paseo, helper)),
    ...(options ? { options } : {}),
    toolPolicy: {
      preapproved: tools.map((tool) => ({ kind: "mcp", server: PASEO_SERVER, tool })),
      unmatched: adapter.base !== null && POLICY_KNOWS_TOOLS.has(adapter.base) ? "deny" : "ask",
      ...(refusal ? { denyMessage: refusal } : {}),
    },
  };
}

/** Whether the agent an Accept starts asks before it changes anything, with `acceptOptions`. */
export async function acceptAsks(paseo: Pick<PaseoApi, "config">, provider: string): Promise<boolean> {
  return isLimited(adapterOf(provider, await providerProfiles(paseo)));
}

/** OpenCode allows most actions unless told otherwise. */
export async function acceptOptions(paseo: Pick<PaseoApi, "config">, provider: string): Promise<PaseoAgentConfig["options"]> {
  const { base } = adapterOf(provider, await providerProfiles(paseo));
  return base === "opencode" ? { permission: "ask", auto_accept: false } : undefined;
}
