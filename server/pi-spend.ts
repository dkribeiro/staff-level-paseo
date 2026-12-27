import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  count,
  isObject,
  MAIN_AGENT,
  milliseconds,
  NO_SKILL,
  text,
  timeOf,
  type JsonObject,
  type ParserState,
  type SubagentCall,
  type TranscriptSink,
  type TurnOutcome,
} from "./transcripts.ts";

interface Model {
  vendor: string;
  model: string;
}

function folderAt(path: string, home: string): string {
  return resolve(path.replace(/^~(?=\/|$)/, home));
}

export function piSessionsRoot(env: NodeJS.ProcessEnv, home: string): string {
  if (env.PI_CODING_AGENT_SESSION_DIR?.trim()) return folderAt(env.PI_CODING_AGENT_SESSION_DIR, home);
  const agentDir = env.PI_CODING_AGENT_DIR?.trim() ? folderAt(env.PI_CODING_AGENT_DIR, home) : join(home, ".pi", "agent");
  return join(agentDir, "sessions");
}

/** Oh My Pi ignores a profile with another name. */
const PROFILE = /^(?!default$)[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9_-])?$/;

/** Oh My Pi has kept Pi's variables, and has profiles and the XDG data folder besides. */
export function ompSessionsRoot(env: NodeJS.ProcessEnv, home: string, exists: (path: string) => boolean = existsSync): string {
  if (env.PI_CODING_AGENT_SESSION_DIR?.trim()) return folderAt(env.PI_CODING_AGENT_SESSION_DIR, home);
  const name = (env.OMP_PROFILE ?? env.PI_PROFILE)?.trim() ?? "";
  const profile = PROFILE.test(name) ? ["profiles", name] : [];
  if (profile.length === 0 && env.PI_CODING_AGENT_DIR?.trim()) return join(folderAt(env.PI_CODING_AGENT_DIR, home), "sessions");
  const xdg = env.XDG_DATA_HOME ? join(env.XDG_DATA_HOME, "omp", ...profile) : null;
  if (xdg !== null && exists(xdg)) return join(xdg, "sessions");
  return join(home, env.PI_CONFIG_DIR || ".omp", ...profile, "agent", "sessions");
}

function modelOf(source: JsonObject): Model | null {
  const model = text(source.model);
  return model ? { vendor: text(source.provider) ?? "", model } : null;
}

// Model ids can contain slashes, so only the first one ends the vendor.
function lastModel(state: ParserState): Model {
  const slash = state.model.indexOf("/");
  return slash < 0
    ? { vendor: "", model: "unknown" }
    : { vendor: state.model.slice(0, slash), model: state.model.slice(slash + 1) };
}

// Pi writes provider and modelId; Oh My Pi writes model as "provider/modelId".
function changedModel(record: JsonObject): string | null {
  const provider = text(record.provider);
  const modelId = text(record.modelId);
  return provider && modelId ? `${provider}/${modelId}` : text(record.model);
}

/** Oh My Pi's `task` starts one subagent, or one for each entry of `tasks`. */
function subagentsOf(tool: string, args: JsonObject | null): SubagentCall[] {
  if (tool !== "task" || !args) return [];
  const tasks = Array.isArray(args.tasks) ? args.tasks.filter(isObject) : [args];
  return tasks.map((task) => ({ type: text(task.agent), model: text(task.model) }));
}

function readPiCalls(message: JsonObject, at: number, sink: TranscriptSink): void {
  for (const block of Array.isArray(message.content) ? message.content : []) {
    const id = isObject(block) && block.type === "toolCall" ? text(block.id) : null;
    if (!isObject(block) || !id) continue;
    const tool = text(block.name) ?? "unknown";
    const args = isObject(block.arguments) ? block.arguments : null;
    const [subagent, ...others] = subagentsOf(tool, args);
    sink.call({ id, at, tool, command: tool === "bash" ? text(args?.command) : null, skill: null, subagent: subagent ?? null });
    for (const [index, other] of others.entries()) {
      sink.call({ id: `${id}:${index + 1}`, at, tool: null, command: null, skill: null, subagent: other });
    }
  }
}

function readPiResult(message: JsonObject, at: number, sink: TranscriptSink): void {
  const id = text(message.toolCallId);
  if (!id) return;
  const details = isObject(message.details) ? message.details : null;
  sink.outcome({
    id,
    endedAt: at || null,
    durationMs: milliseconds(details?.wallTimeMs),
    failed: typeof message.isError === "boolean" ? message.isError : null,
  });
}

function readPiSkill(record: JsonObject, sink: TranscriptSink): void {
  const skill = record.customType === "skill-prompt" && isObject(record.details) ? text(record.details.name) : null;
  if (!skill) return;
  const at = timeOf(record.timestamp);
  sink.call({ id: text(record.id) ?? `skill:${at}`, at, tool: null, command: null, skill, subagent: null });
}

const PI_TURN_OUTCOMES = new Map<string, TurnOutcome>([["stop", "completed"], ["error", "failed"], ["aborted", "canceled"]]);
const PI_TURN_ENDS = new Set([...PI_TURN_OUTCOMES.keys(), "length"]);
/** Oh My Pi writes this reply when it finds a killed turn, maybe hours after it. */
const WRITTEN_AFTER_CRASH = "Previous OMP process exited before completing the turn.";

function isPiPrompt(role: string | null, record: JsonObject, message: JsonObject): boolean {
  if (role === "user") return true;
  if (role === "developer") return message.synthetic === true;
  return record.type === "custom_message" && record.customType === "skill-prompt";
}

function readPiPrompt(record: JsonObject, message: JsonObject, state: ParserState): void {
  const role = record.type === "message" ? text(message.role) : null;
  const last = state.turn ?? null;
  if (!isPiPrompt(role, record, message)) {
    // A reminder of the harness makes the model go on with its turn.
    if (role === "developer" && last?.state === "ended") last.state = "may go on";
    return;
  }
  const details = isObject(record.details) ? record.details : null;
  const added = message.steering === true || message.synthetic === true || details?.steering === true;
  const running = last?.state === "prompted" || last?.state === "working";
  if (added && running) return;
  // After a tool call this can be a steer without a mark, or a new prompt after a stop.
  const unclear = last?.state === "working" || (last?.state === "prompted" && last.startedAt === null);
  const at = timeOf(record.timestamp) || null;
  state.turn = { id: text(record.id) ?? `turn:${at}`, startedAt: unclear ? null : at, state: "prompted" };
}

function readPiReply(record: JsonObject, message: JsonObject, state: ParserState, sink: TranscriptSink): void {
  const at = timeOf(record.timestamp) || null;
  if (!state.turn || state.turn.state === "ended") {
    // No prompt that this reader knows made the model answer.
    state.turn = { id: text(record.id) ?? `turn:${at}`, startedAt: null, state: "prompted" };
  }
  const { turn } = state;
  const stopReason = text(message.stopReason) ?? "";
  const ended = PI_TURN_ENDS.has(stopReason);
  // An error can be tried again in the same turn.
  turn.state = !ended ? "working" : stopReason === "error" ? "may go on" : "ended";
  if (turn.startedAt === null && !ended) return;
  sink.turn({
    id: turn.id,
    startedAt: turn.startedAt,
    endedAt: ended && message.errorMessage !== WRITTEN_AFTER_CRASH ? at : null,
    durationMs: null,
    outcome: PI_TURN_OUTCOMES.get(stopReason) ?? null,
    model: text(message.model),
  });
}

/** Neither harness records turns, so they come from the prompts and the replies' stop reasons. */
function readPiTurn(record: JsonObject, state: ParserState, sink: TranscriptSink): void {
  const message = isObject(record.message) ? record.message : record;
  if (record.type === "message" && message.role === "assistant") readPiReply(record, message, state, sink);
  else if (record.type === "message" || record.type === "custom_message") readPiPrompt(record, message, state);
}

export function readPi(record: JsonObject, agent: string, state: ParserState, sink: TranscriptSink): void {
  if (record.type === "session") {
    const cwd = text(record.cwd);
    if (cwd) sink.cwd(cwd);
    return;
  }
  if (record.type === "model_change") {
    state.model = changedModel(record) ?? state.model;
    return;
  }
  // A subagent's work is inside its parent's turn.
  if (agent === MAIN_AGENT) readPiTurn(record, state, sink);
  if (record.type === "custom_message") return readPiSkill(record, sink);

  let source: JsonObject = record;
  let own: Model | null = null;
  if (record.type === "message") {
    if (!isObject(record.message)) return;
    source = record.message;
    if (source.role === "assistant") {
      own = modelOf(source);
      if (own) state.model = `${own.vendor}/${own.model}`;
      readPiCalls(source, timeOf(record.timestamp), sink);
    } else if (source.role === "toolResult") {
      readPiResult(source, timeOf(record.timestamp), sink);
    } else {
      return;
    }
  } else if (record.type === "usage" || record.type === "model_usage") {
    own = modelOf(record);
  } else if (record.type !== "compaction" && record.type !== "branch_summary") {
    return;
  }
  if (!isObject(source.usage)) return;

  const usage = source.usage;
  const oneHourSplit = isObject(usage.cttl) ? usage.cttl : null;
  const orchestration = isObject(usage.orchestration) ? usage.orchestration : null;
  const cost = isObject(usage.cost) ? usage.cost : null;
  const cacheWrite1h = count(usage.cacheWrite1h ?? oneHourSplit?.ephemeral1h);
  const timestamp = text(record.timestamp) ?? "";
  sink.usage(
    {
      day: timestamp.slice(0, 10),
      at: Date.parse(timestamp) || 0,
      ...(own ?? lastModel(state)),
      skill: NO_SKILL,
      agent,
      tokens: {
        input: count(usage.input) + count(orchestration?.input),
        output: count(usage.output) + count(orchestration?.output),
        cacheRead: count(usage.cacheRead) + count(orchestration?.cacheRead),
        cacheWrite5m: Math.max(0, count(usage.cacheWrite) - cacheWrite1h),
        cacheWrite1h,
      },
      recordedCostUsd: typeof cost?.total === "number" ? cost.total : null,
    },
    text(record.id),
  );
}
