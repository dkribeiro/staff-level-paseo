// What the plugin does when Paseo creates and opens an agent.
import type { PluginHookRequests, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { Features } from "../shared/features.ts";
import { isLiteTitle } from "../shared/lite.ts";
import type { UsageAutomation } from "./automation.ts";
import { isLite, isMarked, jobOf, withMarks } from "./marks.ts";
import type { UsageMcpServer } from "./mcp.ts";
import { requireModel, type ModelList } from "./model-gate.ts";
import { sessionInstructions } from "./rules.ts";
import { LIGHT_GREP_GROUP, MCP_SERVER_KEY, openWith, toolsFor, type UsageTool } from "./tools.ts";

type CreateRequest = PluginHookRequests["agent.create.before"];

/** What the plugin's programs add to the launch of one agent: light grep, and the rule for its subagents. */
export type LightGrepLaunch = Partial<Pick<PluginSessionOpenRequest, "env" | "wrap">>;

export interface LightGrepHook {
  instructions: string;
  /** With light grep not `enabled`, this is only what gives the agent's own subagents the evidence rule. */
  launch(request: PluginSessionOpenRequest, options: { enabled: boolean }): Promise<LightGrepLaunch>;
}

interface HookDeps {
  automation: Pick<UsageAutomation, "start" | "liteConfig" | "pacingEnabled">;
  features: {
    read(): Promise<Pick<Features, "lightGrep">>;
    /** Asked also while the plugin is not active. */
    requiresModel(): Promise<boolean>;
  };
  tools: readonly UsageTool[];
  mcp: Pick<UsageMcpServer, "config" | "start">;
  lightGrep: LightGrepHook | null;
  /** False while the plugin must leave agents alone: before its data is there, or while its old version runs. */
  active(): Promise<boolean>;
}

/** The server's names, in the config of agents saved before Paseo delivered tools. */
const SAVED_SERVER_KEYS = new Set([MCP_SERVER_KEY, "usage_limits"]);

/** Claude's flag that switches skills off, which only lite agents get. */
const NO_SKILLS = "disable-slash-commands";

function withoutSavedServer(config: CreateRequest["config"]): CreateRequest["config"] {
  const saved = Object.entries(config.mcpServers ?? {});
  const kept = saved.filter(([name]) => !SAVED_SERVER_KEYS.has(name));
  return kept.length === saved.length ? config : { ...config, mcpServers: Object.fromEntries(kept) };
}

/**
 * Whether Paseo creates a lite agent again from its record, which has no title. The mark alone does not
 * say so, because a new agent can carry marks copied from another one.
 */
function wasLite({ config, metadata }: CreateRequest): boolean {
  const extraArgs = config.providerOptions?.extraArgs;
  return isLite(metadata ?? {}) && typeof extraArgs === "object" && extraArgs !== null && NO_SKILLS in extraArgs;
}

function markAgent(request: CreateRequest, liteConfig: ReturnType<HookDeps["automation"]["liteConfig"]>): CreateRequest {
  const config = withoutSavedServer(request.config);
  const again = wasLite(request);
  const lite = again || (config.provider === "claude" && isLiteTitle(config.title));
  const metadata = withMarks(request.metadata, lite);
  if (!lite) return { ...request, config, metadata };
  const extraArgs = config.providerOptions?.extraArgs;
  return {
    ...request,
    metadata,
    env: { ...request.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
    config: {
      ...config,
      ...(liteConfig.bypassPermissions && !again ? { modeId: "bypassPermissions" } : {}),
      providerOptions: {
        ...config.providerOptions,
        extraArgs: {
          ...(typeof extraArgs === "object" && extraArgs !== null ? extraArgs : {}),
          "setting-sources": "user",
          [NO_SKILLS]: null,
          "strict-mcp-config": null,
          tools: liteConfig.tools,
        },
      },
    },
  };
}

/** Paseo fails the agent when a hook throws, which a fault of this plugin must not do. */
async function onFault<T, F>(what: string, fallback: F, run: () => Promise<T>): Promise<T | F> {
  try {
    return await run();
  } catch (error) {
    console.error(`[staff-level-paseo] ${what}: ${error instanceof Error ? error.message : String(error)}`);
    return fallback;
  }
}

/** Adds what light grep needs. Paseo allows one wrap for a launch, so one that is already there stays. */
function withLaunch(request: PluginSessionOpenRequest, { env, wrap }: LightGrepLaunch): PluginSessionOpenRequest {
  return {
    ...request,
    ...(env ? { env: { ...request.env, ...env } } : {}),
    ...(wrap && !request.wrap ? { wrap } : {}),
  };
}

/**
 * Whether Paseo started this agent for itself, to write a title, a branch name or a commit message.
 * Those never reach the create hook and have no workspace. Any other agent without our mark is older
 * than the plugin.
 */
function isPaseoHelper({ metadata, reason, workspaceId }: PluginSessionOpenRequest): boolean {
  return !isMarked(metadata) && reason === "create" && workspaceId === null;
}

export function agentHooks({ automation, features, tools, mcp, lightGrep, active }: HookDeps) {
  async function open(request: PluginSessionOpenRequest): Promise<PluginSessionOpenRequest | undefined> {
    const { agentId, metadata, purpose, background } = request;
    if (isPaseoHelper(request) || purpose === "history" || !(await active())) return undefined;
    await automation.start();
    const marked = isMarked(metadata);
    const lite = marked ? isLite(metadata) : request.provider === "claude" && isLiteTitle(request.title);
    const job = jobOf(metadata);
    // An agent of one of the plugin's own jobs has that job's tools only: no skills, and no way to get a reviewer.
    const single = lite || job !== null;
    // Paseo's background agents get the rules, but no tools that steer their own turns. An agent from
    // before the plugin can have these tools from a server in its saved config, which a hook cannot see.
    const general = marked && !background && job === null;
    const pacing = general && !lite && automation.pacingEnabled();
    const wanted = !single && await onFault("an agent opens without light grep", false, async () => (
      (await features.read()).lightGrep.enabled
    ));
    const missing = wanted ? "an agent opens without light grep" : "an agent's subagents open without the evidence rule";
    const launch = await onFault(missing, null, async () => (
      lightGrep && job === null ? await lightGrep.launch(request, { enabled: wanted }) : null
    ));
    const grep = wanted && launch ? lightGrep : null;
    const groups = [...(grep ? [LIGHT_GREP_GROUP] : []), ...(job === null ? [] : [job])];
    const sessionTools = toolsFor(tools, { lite, pacing, groups, general });
    const instructions = sessionInstructions({ lite: single, pacing, lightGrep: grep?.instructions ?? null });
    const withSession = () => openWith(request, sessionTools, instructions, (parts) => (
      mcp.config(agentId, { lite: single, groups, general, parts })
    ));
    let opened = withSession();
    // openWith replaces the servers only when the session gets the server's address. The session
    // keeps that address, so the server must have its port first.
    if (opened.mcpServers !== request.mcpServers) {
      await mcp.start();
      opened = withSession();
    }
    return launch ? withLaunch(opened, launch) : opened;
  }

  return {
    /** The one deliberate refusal is outside the fault guard, so that it reaches whoever creates the agent. */
    async create(
      request: CreateRequest,
      listModels: (provider: string, options: { cwd: string }) => Promise<ModelList>,
    ): Promise<CreateRequest | undefined> {
      const { provider, cwd } = request.config;
      await requireModel(request, () => listModels(provider, { cwd }), () => features.requiresModel());
      return onFault("agent.create.before left the agent unchanged", undefined, async () => {
        if (!(await active())) return undefined;
        // The lite settings come from the saved state.
        await automation.start();
        return markAgent(request, automation.liteConfig());
      });
    },
    open: (request: PluginSessionOpenRequest) => (
      onFault("agent.open.before left the agent unchanged", undefined, () => open(request))
    ),
  };
}
