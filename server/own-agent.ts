// Stands in for the user while one of the plugin's own agents works: it allows the plugin's tools and
// refuses the rest, so that nothing waits for a person. Only the code that started an agent calls this,
// with the agent it got back, so it never answers for an agent of the user's.
import { setTimeout as delay } from "node:timers/promises";
import type { PaseoAgentHandle, PaseoAgentPermissionResponse, PaseoAgentRunResult, PaseoApi } from "@getpaseo/client";
import { jobOf } from "./marks.ts";
import { MCP_SERVER_KEY } from "./tools.ts";

export type OwnAgent = Pick<PaseoAgentHandle, "waitForFinish" | "respondToPermission">;
type PermissionRequest = NonNullable<PaseoAgentRunResult["final"]>["pendingPermissions"][number];

/** An answered request stays in the list for a moment. */
const PAUSE_MS = 250;
const SERVERS = ["paseo", MCP_SERVER_KEY];
/** mcp__paseo__x and paseo__x. After a single separator, the name could belong to another server, as paseo_submit. */
const SERVER_PREFIX = new RegExp(`^(?:mcp__)?(?:${SERVERS.join("|")})__`);
/** The kinds of a tool call in ACP. "other" says nothing about what it does. */
const ACP_KINDS = new Set(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]);
/** Inputs that run something, whatever the title says. */
const RUNS = ["command", "cmd", "script", "code"];

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

/** Goose writes "paseo: read usage", then " · " and the main input. */
function gooseTool(title: string, tools: readonly string[]): string | undefined {
  return tools.find((tool) => SERVERS.some((server) => {
    const named = `${server}: ${tool}`.replaceAll("_", " ");
    return title === named || title.startsWith(`${named} · `);
  }));
}

/** The tool that a title names, without our server in front of it. */
function namedIn(title: string, tools: readonly string[]): string {
  return gooseTool(title, tools) ?? title.split(":")[0]!.replace(SERVER_PREFIX, "");
}

/**
 * The tool that only the title names. Some agents put the model's own words there, so it counts only as far
 * as nothing speaks against it. `known` is the kind, or else the title, that Paseo has from earlier updates.
 */
function titledTool(title: string, known: string, call: Record<string, unknown>, tools: readonly string[]): string | null {
  const inputs = record(call.rawInput);
  if (RUNS.some((key) => key in inputs) || Object.values(inputs).includes(title)) return null;
  const kinds = [call.kind, known].filter((kind) => ACP_KINDS.has(String(kind)));
  if (kinds.some((kind) => kind !== "other")) return null;
  const tool = namedIn(title, tools);
  if (!ACP_KINDS.has(known) && namedIn(known, tools) !== tool) return null;
  // No kind at all, as from Kimi. With "other", a model's words are told apart by our server and the inputs.
  if (kinds.length === 0) return tool;
  const withServer = SERVER_PREFIX.test(title) || gooseTool(title, tools) !== undefined;
  return withServer && call.rawInput !== undefined ? tool : null;
}

/** The tool an ACP agent asks for. Null when it cannot be told. */
function acpTool(call: Record<string, unknown>, known: string, tools: readonly string[]): string | null {
  // Not in the protocol: each agent has its own place for the name.
  const meta = record(call._meta);
  const { server_name: server, tool_name: tool } = record(record(meta["gemini-cli"]).mcp);
  if (tool !== undefined) return SERVERS.includes(String(server)) ? String(tool) : null;
  // OpenCode and Kilo write paseo_x. Only a whole match counts: paseo_submit could be another server.
  const joined = tools.find((entry) => SERVERS.some((own) => call.name === `${own}_${entry}`));
  if (joined) return joined;
  const name = call.name ?? meta.tool_name ?? meta.toolName;
  if (name !== undefined) return String(name);
  return typeof call.title === "string" ? titledTool(call.title, known, call, tools) : null;
}

function askedTool({ kind, name, mcp, metadata }: PermissionRequest, tools: readonly string[]): string | null {
  if (mcp) return SERVERS.includes(mcp.server) ? mcp.tool : null;
  if (kind !== "tool") return null;
  const raw = record(metadata?.rawRequest).toolCall;
  return raw === undefined ? name : acpTool(record(raw), name, tools);
}

/** Whether every approval on offer lasts longer than this once. Paseo would then pick such a one. */
function onlyLasting({ metadata }: PermissionRequest): boolean {
  const kinds = Array.isArray(metadata?.options) ? metadata.options.map((option) => record(option).kind) : [];
  return kinds.includes("allow_always") && !kinds.includes("allow_once");
}

/** The label that approves once, when this is Oh My Pi's question whether one of these tools may run. */
function ohMyPiApproval({ kind, title, input, metadata }: PermissionRequest, tools: readonly string[]): string | null {
  if (kind !== "question" || metadata?.extensionUiMethod !== "select") return null;
  const asked = /^Allow tool: (.+)$/.exec(title?.split(/\r?\n/)[0]?.trim() ?? "")?.[1];
  if (!asked || !tools.includes(asked)) return null;
  const [question] = Array.isArray(input?.questions) ? input.questions : [];
  const { options } = record(question);
  const labels = Array.isArray(options) ? options.map((option) => record(option).label) : [];
  return ["Approve Once", "Approve"].find((label) => labels.includes(label)) ?? null;
}

const nobodyHere = (tools: readonly string[]) => `Refused: nobody is here to approve this. Use only your own tools: ${tools.join(", ")}.`;

/** The answer to one request. It never allows for longer than this once. */
export function answerRequest(
  request: PermissionRequest,
  tools: readonly string[],
  refusal = nobodyHere(tools),
): PaseoAgentPermissionResponse {
  const approval = ohMyPiApproval(request, tools);
  if (approval) return { behavior: "allow", updatedInput: { answers: { [String(request.metadata?.answerHeader)]: approval } } };
  const tool = askedTool(request, tools)?.replace(SERVER_PREFIX, "");
  if (tool && tools.includes(tool) && !onlyLasting(request)) return { behavior: "allow" };
  return { behavior: "deny", message: refusal };
}

/** Waits for the end of the run and answers what the agent asks until then. */
export async function finishOwnAgent(
  agent: OwnAgent,
  tools: readonly string[],
  timeoutMs: number,
  refusal?: string,
): Promise<PaseoAgentRunResult> {
  const deadline = Date.now() + timeoutMs;
  for (let left = timeoutMs; left > 0; left = deadline - Date.now()) {
    const result = await agent.waitForFinish(left);
    if (result.status !== "permission") return result;
    for (const request of result.final?.pendingPermissions ?? []) {
      await agent.respondToPermission({ requestId: request.id, response: answerRequest(request, tools, refusal) });
    }
    await delay(Math.min(PAUSE_MS, left));
  }
  return { status: "timeout", final: null, error: null, lastMessage: null };
}

/**
 * Ends the plugin's own hidden agents from before `startedAt`: their process is gone, so nobody would answer
 * them. A writer that the user can see needs no answers, and goes on. So does `atWork`, the setup agent
 * that this process takes over. Never rejects.
 */
export async function archiveLeftBehind(
  paseo: { agents: Pick<PaseoApi["agents"], "list" | "ref"> },
  startedAt: number,
  atWork: string | null,
): Promise<void> {
  try {
    let cursor: string | undefined;
    do {
      const { entries, pageInfo } = await paseo.agents.list({ includeBackground: true, page: { limit: 200, ...(cursor ? { cursor } : {}) } });
      const left = entries.filter(({ agent }) => (
        agent.background === true && agent.id !== atWork && jobOf(agent.metadata ?? {}) !== null && Date.parse(agent.createdAt) < startedAt
      ));
      await Promise.all(left.map(({ agent }) => paseo.agents.ref(agent.id).archive().catch(logged)));
      cursor = pageInfo.nextCursor ?? undefined;
    } while (cursor);
  } catch (error) {
    logged(error);
  }
}

function logged(error: unknown): void {
  console.error(`[staff-level-paseo] cannot end an agent left from before: ${error instanceof Error ? error.message : String(error)}`);
}
