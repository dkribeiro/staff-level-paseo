// The agent tools: one definition serves Paseo's native tools and the HTTP MCP server.
import { defineAgentTool, type AgentToolDefinition, type PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { z } from "zod";
import { apiEquivalent, NOT_A_BILL } from "../shared/format.ts";
import { minutesToReset, windowPace } from "../shared/pace.ts";
import type { UsageSnapshot, UsageWindow } from "../shared/usage.ts";
import type { UsageAutomation } from "./automation.ts";
import type { UsageMcpServer } from "./mcp.ts";
import type { PaceSignals } from "./pace.ts";
import { spareCapacity, spareText } from "./spare.ts";
import type { SpendScanner } from "./spend.ts";

export const PACING_OFF = "Agent pacing is off in Settings → Plugins → Staff Level Paseo → Agent pacing. Continue at your current pace.";
/** The name under which the plugin's MCP server reaches an agent. */
export const MCP_SERVER_KEY = "staff_level_paseo";

export const PACING_INSTRUCTIONS = `These tools report facts about your token usage, your provider's usage window, and your context. You decide your pace; nothing here changes your model or effort, and no pace decision skips a review or ship gate. Dollar amounts are what the tokens would cost at API list prices, a way to compare models. They are not a bill: never report them as money spent.

Call get_pace_signals at the start of a phase, before you spawn subagents, after a commit, and when a subagent ends. Checks in the middle of a step cost tokens and change nothing.

Act on when your window runs out, not on context size. Your context compacts automatically, so never stop work because of context alone. A forecast over 100% hours before the reset is a trend, not a stop: keep working, and spawn fewer subagents. A handoff or a pause costs a full context rebuild, so use one only when your window runs out within 30 minutes or reaches the usage threshold. Then, at a committed checkpoint, call hand_off_self with the provider/model of another provider that has headroom, chosen with the choosing-a-model skill when you have it; you stay the same agent. If none has, pause: create a Paseo heartbeat for yourself with maxRuns 1 at the reset time and your resume note as its prompt, then end your turn. hand_off_self refuses an earlier handoff only when Paseo has a reading of your quota; having none is no reason to hand off. Headroom is unknown where Paseo has no reading, and unknown headroom is not a reason to pause.

Call compact_self at a checkpoint when your context holds history the next steps no longer need. Put the facts to keep in its focus.

Before you create a Paseo agent, call get_provider_usage. Each entry is a quota, not a provider id. Take the provider and model to create from the choosing-a-model skill when you have it, else from Paseo's list_providers and list_models, and check they are available there. Another provider is an option only when its models suit the task. Skip a quota when any window that applies to the model is used up or forecast to pass 100%, unless that window resets within 15 minutes. Among the rest, judge by the shortest window's minutesToReset and forecastPctAtReset, not usedPct alone: one that resets within 15 minutes is fresh; otherwise prefer the lowest forecast. usedBy names the providers of running agents seen spending a quota; an empty list only means none was seen. Spread several agents across the options that suit the task.`;

export type McpServerConfig = ReturnType<UsageMcpServer["config"]>;

/** What the MCP server must carry, because the session cannot get it another way. */
export interface ServerParts {
  tools: boolean;
  instructions: boolean;
}

type ToolResult = { text: string; structuredContent?: unknown };

export interface UsageTool {
  name: string;
  description: string;
  input: z.ZodType;
  /** Offered only to agents that get pacing. */
  pacing: boolean;
  /** Offered only to agents in this group: LIGHT_GREP_GROUP, or the job in a plugin agent's JOB_KEY metadata. */
  group?: string;
  run(input: unknown, agentId: string | null): Promise<ToolResult>;
}

export interface ToolDeps {
  automation: Pick<UsageAutomation, "usage" | "usedBy" | "pacingEnabled" | "requestCompact" | "requestHandOff">;
  spend: Pick<SpendScanner, "agentPace" | "frontRate" | "costByAccount">;
  signals: Pick<PaceSignals, "read">;
}

export const LIGHT_GREP_GROUP = "light-grep";

const AGENT_ID_PATTERN = /^[0-9a-f-]{36}$/;
const UNKNOWN_AGENT = "Not queued: this server cannot see your agent id, so it cannot act on your agent.";

export function asAgentId(value: string): string | null {
  return AGENT_ID_PATTERN.test(value) ? value : null;
}

function tool<Input extends z.ZodType>({ run, ...definition }: {
  name: string;
  description: string;
  input: Input;
  pacing: boolean;
  run(input: z.output<Input>, agentId: string | null): Promise<ToolResult>;
}): UsageTool {
  return { ...definition, run: (input, agentId) => run(definition.input.parse(input), agentId) };
}

/** An optional argument. Models also send null for one they leave out; the listed schema stays the plain type. */
function optional<Schema extends z.ZodType>(schema: Schema) {
  return z.preprocess((value) => value ?? undefined, schema.optional()).optional();
}

function withPace(window: UsageWindow, now: number) {
  const pace = windowPace(window, now);
  return {
    ...window,
    minutesToReset: minutesToReset(window, now),
    forecastPctAtReset: pace.projectedPct === null ? null : Math.round(pace.projectedPct),
    runsOutAt: pace.runsOutAt,
  };
}

async function providerUsage(automation: ToolDeps["automation"]): Promise<ToolResult> {
  const [snapshot, usedBy]: [UsageSnapshot, Record<string, string[]> | null] = await Promise.all([
    automation.usage(),
    automation.usedBy().catch((error: unknown) => {
      console.error(`[staff-level-paseo] cannot read which providers use each quota: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }),
  ]);
  const now = Date.now();
  const usage = {
    ...snapshot,
    providers: snapshot.providers.map((provider) => ({
      ...provider,
      windows: provider.windows.map((window) => withPace(window, now)),
      ...(usedBy ? { usedBy: usedBy[provider.id] ?? [] } : {}),
    })),
  };
  return { text: JSON.stringify(usage, null, 2), structuredContent: usage };
}

export function createTools({ automation, spend, signals }: ToolDeps): UsageTool[] {
  /** An agent keeps its tool list while it is open, so the switch is read on every call. */
  const pacingTool = <Input extends z.ZodType>(definition: {
    name: string;
    description: string;
    input: Input;
    run(input: z.output<Input>, agentId: string | null): Promise<string>;
  }): UsageTool => tool({
    ...definition,
    pacing: true,
    run: async (input, agentId) => ({
      text: automation.pacingEnabled() ? await definition.run(input, agentId) : PACING_OFF,
    }),
  });

  return [
    tool({
      name: "get_provider_usage",
      description: "Read the current usage-limit windows for the providers on this machine.",
      input: z.object({}),
      pacing: false,
      run: () => providerUsage(automation),
    }),
    tool({
      name: "get_spare_capacity",
      description: "Read how many more fronts (an orchestrator and its workers) each provider can run before its windows reset, from the recent burn and the median cost of one front. Dollar amounts are API-equivalent, not a bill.",
      input: z.object({}),
      pacing: false,
      run: async () => {
        const spare = await spareCapacity(await automation.usage(), spend, Date.now());
        return { text: spareText(spare), structuredContent: spare };
      },
    }),
    tool({
      name: "get_front_cost",
      description: "Read the total usage of an agent and every agent under it, for example an orchestrator and its workers: model calls and the API-equivalent cost, which is not a bill.",
      input: z.object({ agentId: z.string().describe("The Paseo id of the agent at the top of the tree.") }),
      pacing: false,
      run: async ({ agentId }) => {
        const target = asAgentId(agentId);
        if (!target) return { text: "agentId must be a Paseo agent id." };
        const pace = await spend.agentPace(target);
        return {
          text: pace
            ? `${apiEquivalent(pace.tree)} (${NOT_A_BILL}) across the agent and ${pace.descendants} agents under it, ${pace.tree.calls} model calls.`
            : "No Paseo agent with that id.",
        };
      },
    }),
    pacingTool({
      name: "get_pace_signals",
      description: "Read your pace facts in under 300 tokens: your quota window with even pace and forecast at reset, headroom on other providers, your token usage and burn rate, your context, and running agents. Call it at the start of a phase, before spawning subagents, after a commit, and when a subagent ends.",
      input: z.object({ detail: optional(z.boolean().describe("Add the other providers' windows and your running subagents. Default false.")) }),
      run: ({ detail }, agentId) => signals.read(agentId, detail === true),
    }),
    pacingTool({
      name: "compact_self",
      description: "Compact your own context when this turn ends. Refused while your subagents run, unless force is true. End your turn after calling it.",
      input: z.object({
        focus: z.string().describe("What the compacted context must keep: decisions, open threads, file paths, next step."),
        force: optional(z.boolean().describe("Compact even while your subagents run. Default false.")),
      }),
      run: async ({ focus, force }, agentId) => agentId
        ? automation.requestCompact(agentId, focus, force === true)
        : UNKNOWN_AGENT,
    }),
    pacingTool({
      name: "hand_off_self",
      description: "Continue your task on another provider and model, when this turn ends. You stay the same agent, with your history and workspace. You get a permission mode there of the same kind as yours or a stricter one, unless the user chose its mode; refused when there is none. Only when your window runs out within 30 minutes or reaches the usage threshold; refused earlier, but only when Paseo has a reading of your quota. Commit first, then end your turn.",
      input: z.object({
        provider: z.string().describe("Where to continue, as provider/model. The model may itself contain slashes."),
        note: z.string().describe("What you need to continue: the goal, what is done, what is next, and where the state is."),
        effort: optional(z.string().describe("Reasoning effort on the new provider. Without it, that provider's default applies.")),
      }),
      run: async (input, agentId) => agentId ? automation.requestHandOff(agentId, input) : UNKNOWN_AGENT,
    }),
  ];
}

export interface ToolAccess {
  lite: boolean;
  pacing: boolean;
  groups?: readonly string[];
  /** False for an agent that gets only the tools of its groups. */
  general?: boolean;
}

export function toolsFor(tools: readonly UsageTool[], { lite, pacing, groups = [], general = true }: ToolAccess): UsageTool[] {
  return tools.filter((entry) => (
    (!entry.pacing || (pacing && !lite)) && (entry.group === undefined ? general : groups.includes(entry.group))
  ));
}

function nativeTool({ name, description, input, run }: UsageTool): AgentToolDefinition {
  return defineAgentTool({ name, description, input, execute: (value, { agent }) => run(value, agent.id) });
}

/**
 * The session with this plugin's tools and texts. The MCP server carries the part that Paseo or the
 * provider cannot take directly; without that server the session still gets the rest.
 */
export function openWith(
  request: PluginSessionOpenRequest,
  tools: UsageTool[],
  instructions: readonly string[],
  mcp: (parts: ServerParts) => McpServerConfig,
): PluginSessionOpenRequest {
  const { capabilities } = request;
  const parts = {
    tools: tools.length > 0 && !capabilities.tools,
    instructions: instructions.length > 0 && !capabilities.appendSystemPrompt,
  };
  const server = capabilities.mcpServers && (parts.tools || parts.instructions) ? serverConfig(mcp, parts) : null;
  return {
    ...request,
    ...(capabilities.tools ? { tools: [...request.tools, ...tools.map(nativeTool)] } : {}),
    ...(instructions.length > 0 && capabilities.appendSystemPrompt
      ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), ...instructions] }
      : {}),
    ...(server ? { mcpServers: { ...request.mcpServers, [MCP_SERVER_KEY]: server } } : {}),
  };
}

function serverConfig(mcp: (parts: ServerParts) => McpServerConfig, parts: ServerParts): McpServerConfig | null {
  try {
    return mcp(parts);
  } catch (error) {
    console.error(`[staff-level-paseo] an agent opens without the tools server: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
