import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import type { PricedTokens } from "./pricing";

/** "sidecar" is no transcript: Paseo's own record of a provider that has no reader. */
export type TranscriptKind = "claude" | "codex" | "opencode" | "pi" | "omp" | "sidecar";

export const MAIN_AGENT = "main";
export const NO_SKILL = "(none)";
const NEWLINE = 0x0a;
const PI_SESSION_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_(.+)$/;

export interface UsageEntry {
  day: string;
  at: number;
  vendor: string;
  model: string;
  skill: string;
  agent: string;
  tokens: PricedTokens;
  recordedCostUsd: number | null;
}

/** The last turn in a transcript, for a reader that must find its end in later records. */
export interface LastTurn {
  id: string;
  startedAt: number | null;
  /** "may go on": it seems over, but the harness can continue it without a new prompt. */
  state: "prompted" | "working" | "may go on" | "ended";
  /** Claude's own id for the prompt. */
  promptId?: string;
}

/** What a reader must know when it goes on in a transcript that has grown. */
export interface ParserState {
  model: string;
  lastTotal: number;
  turn?: LastTurn | null;
}

export interface SubagentCall {
  type: string | null;
  model: string | null;
}

export interface ToolCall {
  id: string;
  at: number;
  /** Null for a use that is no tool call of its own, such as a skill the user starts by name. */
  tool: string | null;
  /** As written, so the store must mask its secrets. */
  command: string | null;
  skill: string | null;
  subagent: SubagentCall | null;
}

/** How a call ended. What the transcript does not say is null. */
export interface CallOutcome {
  id: string;
  endedAt: number | null;
  /** The harness's own measure. Without it, the time from the call to its end counts. */
  durationMs: number | null;
  failed: boolean | null;
  subagent?: SubagentCall;
}

export type TurnOutcome = "completed" | "failed" | "canceled";

/** A turn can be reported many times under one id, and its last end counts. */
export interface TurnRecord {
  id: string;
  startedAt: number | null;
  endedAt: number | null;
  durationMs: number | null;
  outcome: TurnOutcome | null;
  model: string | null;
}

export interface TranscriptSink {
  usage(entry: UsageEntry, messageId: string | null): void;
  call(call: ToolCall): void;
  outcome(outcome: CallOutcome): void;
  turn(turn: TurnRecord): void;
  cwd(path: string): void;
  compaction(at: number, trigger: string, preTokens: number): void;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function text(value: Json | undefined): string | null {
  return typeof value === "string" ? value : null;
}

export function count(value: Json | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** A number that is there, as whole milliseconds. */
export function milliseconds(value: Json | undefined, unitMs = 1): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value * unitMs) : null;
}

export function timeOf(value: Json | undefined): number {
  return Date.parse(text(value) ?? "") || 0;
}

export function parse(line: string): JsonObject | null {
  try {
    const value = JSON.parse(line) as Json;
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

export async function* completeLines(
  path: string,
  start: number,
): AsyncGenerator<{ record: JsonObject | null; end: number }> {
  let offset = start;
  let pending: Buffer[] = [];
  let pendingLength = 0;
  let lastYield = start;
  for await (const chunk of createReadStream(path, { start })) {
    const buffer = chunk as Buffer;
    let cursor = 0;
    let newline = buffer.indexOf(NEWLINE, cursor);
    while (newline !== -1) {
      const suffix = buffer.subarray(cursor, newline);
      const line = pendingLength > 0 ? Buffer.concat([...pending, suffix], pendingLength + suffix.length) : suffix;
      offset += pendingLength + suffix.length + 1;
      pending = [];
      pendingLength = 0;
      yield { record: parse(line.toString("utf8")), end: offset };
      if (offset - lastYield >= 1_048_576) {
        lastYield = offset;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      cursor = newline + 1;
      newline = buffer.indexOf(NEWLINE, cursor);
    }
    if (cursor < buffer.length) {
      const suffix = buffer.subarray(cursor);
      pending.push(suffix);
      pendingLength += suffix.length;
    }
  }
}

export function sessionOf(path: string, kind: TranscriptKind): string {
  if (kind === "codex") {
    const match = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(path);
    return match?.[1] ?? basename(path);
  }
  if (kind === "pi" || kind === "omp") return piSession(path).id;
  return isSubagentFile(path) ? basename(dirname(dirname(path))) : basename(path, ".jsonl");
}

// Oh My Pi keeps subagent transcripts in a folder named after the parent session, beside its file.
function piSession(path: string): { id: string; nested: boolean } {
  const segments = path.replace(/\.jsonl$/, "").split(sep);
  for (const [index, segment] of segments.entries()) {
    const id = PI_SESSION_NAME.exec(segment)?.[1];
    if (id) return { id, nested: index < segments.length - 1 };
  }
  const name = segments[segments.length - 1];
  return { id: name.slice(name.indexOf("_") + 1), nested: false };
}

function isSubagentFile(path: string): boolean {
  return basename(dirname(path)) === "subagents";
}

export async function agentOf(path: string, kind: TranscriptKind): Promise<string> {
  if (kind === "pi" || kind === "omp") return piSession(path).nested ? "subagent" : MAIN_AGENT;
  if (kind === "codex" || !isSubagentFile(path)) return MAIN_AGENT;
  try {
    const meta = parse(await readFile(path.replace(/\.jsonl$/, ".meta.json"), "utf8"));
    return text(meta?.agentType) ?? "subagent";
  } catch {
    return "subagent";
  }
}

function firstText(content: Json | undefined): string {
  if (typeof content === "string") return content;
  const block = Array.isArray(content) ? content.find((entry) => isObject(entry) && typeof entry.text === "string") : null;
  return isObject(block) ? text(block.text) ?? "" : "";
}

const CLAUDE_SHELLS = new Set(["Bash", "Monitor"]);
const CLAUDE_SUBAGENT_TOOLS = new Set(["Agent", "Task"]);

function readClaudeCalls(message: JsonObject, timestamp: string, sink: TranscriptSink): void {
  const content = Array.isArray(message.content) ? message.content : [];
  for (const [blockIndex, block] of content.entries()) {
    if (!isObject(block) || block.type !== "tool_use") continue;
    const tool = text(block.name) ?? "unknown";
    const input = isObject(block.input) ? block.input : null;
    sink.call({
      id: text(block.id) ?? `${text(message.id) ?? timestamp}:${blockIndex}`,
      at: Date.parse(timestamp) || 0,
      tool,
      command: CLAUDE_SHELLS.has(tool) ? text(input?.command) ?? "" : null,
      skill: tool === "Skill" ? text(input?.skill) : null,
      subagent: CLAUDE_SUBAGENT_TOOLS.has(tool) ? { type: text(input?.subagent_type), model: text(input?.model) } : null,
    });
  }
}

/** What a tool answers when its work goes on in the background. Some transcripts have only this text. */
const LAUNCH = /^(?:Command running in background with ID: |Command was (?:manually backgrounded|moved to the background)|Monitor started \(|Async agent launched|Workflow launched in )/;
/** The output until then can come before it. */
const MOVED_TO_BACKGROUND = /^Command did not complete within its .{1,40} timeout and was moved to the background/m;

const LAUNCHED_STATUS = /^(?:async|remote)_launched$/;

function isClaudeLaunch(block: JsonObject, result: JsonObject | null): boolean {
  const answer = firstText(block.content);
  if (!result) return LAUNCH.test(answer) || MOVED_TO_BACKGROUND.test(answer);
  return result.isAsync === true || Boolean(text(result.backgroundTaskId)) || LAUNCHED_STATUS.test(text(result.status) ?? "")
    // Monitor. The result of a task-list tool has a task id too.
    || (Boolean(text(result.taskId)) && (typeof result.timeoutMs === "number" || LAUNCH.test(answer)));
}

function claudeOutcome(id: string, block: JsonObject, endedAt: number, result: JsonObject | null): CallOutcome {
  const type = text(result?.agentType);
  const model = text(result?.resolvedModel);
  const subagent = type || model ? { subagent: { type, model } } : {};
  const neverStarted = Boolean(text(result?.error)) && LAUNCHED_STATUS.test(text(result?.status) ?? "");
  const failed = block.is_error === true || neverStarted;
  // A launch only says that the work started. A notification says how it ended.
  if (!failed && isClaudeLaunch(block, result)) return { id, endedAt: null, durationMs: null, failed: null, ...subagent };
  const durationMs = milliseconds(result?.totalDurationMs) ?? milliseconds(result?.durationMs)
    ?? milliseconds(result?.durationSeconds, 1000);
  return { id, endedAt: endedAt || null, durationMs, failed, ...subagent };
}

const NOTIFICATION = /^<task-notification>\s*<task-id>[^<]*<\/task-id>\s*<tool-use-id>([^<]+)<\/tool-use-id>\s*(?:<output-file>[^<]*<\/output-file>\s*)?<status>([^<]*)<\/status>/;
const NOTIFICATION_FAILED = new Map([["completed", false], ["failed", true]]);

function readClaudeNotification(content: string, at: number, sink: TranscriptSink): void {
  const [, id, status] = NOTIFICATION.exec(content) ?? [];
  if (!id) return;
  // The result before it can quote another notification, so only the last one is this one's.
  const duration = [...content.matchAll(/<duration_ms>(\d+)<\/duration_ms>/g)].pop()?.[1];
  sink.outcome({
    id,
    endedAt: at || null,
    durationMs: duration ? Number(duration) : null,
    failed: NOTIFICATION_FAILED.get(status) ?? null,
  });
}

/** During a turn, and in a subagent, a notification can be written only as an attachment. */
function readClaudeAttachment(record: JsonObject, sink: TranscriptSink): void {
  const attachment = isObject(record.attachment) ? record.attachment : null;
  if (attachment?.type === "queued_command") readClaudeNotification(firstText(attachment.prompt), timeOf(record.timestamp), sink);
}

function readClaudeUser(record: JsonObject, message: JsonObject, sink: TranscriptSink): void {
  const at = timeOf(record.timestamp);
  const result = isObject(record.toolUseResult) ? record.toolUseResult : null;
  for (const block of Array.isArray(message.content) ? message.content : []) {
    if (!isObject(block) || block.type !== "tool_result") continue;
    const id = text(block.tool_use_id);
    if (id) sink.outcome(claudeOutcome(id, block, at, result));
  }
  const content = firstText(message.content);
  readClaudeNotification(content, at, sink);
  // For a built-in command such as /compact the name comes first.
  const skill = content.startsWith("<command-message>") ? /<command-name>\/?([^<]+)<\/command-name>/.exec(content)?.[1] : null;
  if (skill) sink.call({ id: text(record.uuid) ?? `skill:${at}`, at, tool: null, command: null, skill, subagent: null });
}

function readClaudeSystem(record: JsonObject, sink: TranscriptSink): void {
  const at = timeOf(record.timestamp);
  if (record.subtype === "compact_boundary") {
    const meta = isObject(record.compactMetadata) ? record.compactMetadata : null;
    sink.compaction(at, text(meta?.trigger) ?? "unknown", count(meta?.preTokens));
  }
}

const SYNTHETIC_MODEL = "<synthetic>";
const INTERRUPTED = "[Request interrupted by user";
const TURN_GOES_ON = "tool_use";
const CLAUDE_TURN_OUTCOMES = new Map<string, TurnOutcome>([["end_turn", "completed"], ["stop_sequence", "completed"]]);

/** Text that the harness adds to a turn has the turn's prompt id, but so can a new prompt after its end. */
function startsClaudeTurn(record: JsonObject, last: LastTurn | null): boolean {
  if (record.isCompactSummary === true) return false;
  return last?.promptId !== record.promptId || (last.state === "ended" && record.isMeta !== true);
}

function readClaudePrompt(record: JsonObject, message: JsonObject, state: ParserState, sink: TranscriptSink): void {
  const promptId = text(record.promptId);
  const isResult = Array.isArray(message.content) && message.content.some((block) => isObject(block) && block.type === "tool_result");
  if (!promptId || isResult) return;
  const at = timeOf(record.timestamp) || null;
  const last = state.turn ?? null;
  if (!firstText(message.content).startsWith(INTERRUPTED)) {
    // It is reported with its first reply: a local command such as /model gets none.
    if (startsClaudeTurn(record, last)) state.turn = { id: text(record.uuid) ?? promptId, promptId, startedAt: at, state: "prompted" };
    return;
  }
  if (!last || last.state === "ended") return;
  last.state = "ended";
  sink.turn({ id: last.id, startedAt: last.startedAt, endedAt: at, durationMs: null, outcome: "canceled", model: null });
}

function readClaudeReply(record: JsonObject, message: JsonObject, { turn }: ParserState, sink: TranscriptSink): void {
  const failed = record.isApiErrorMessage === true;
  const synthetic = message.model === SYNTHETIC_MODEL;
  // A resumed session answers for a turn that was killed, maybe hours after it.
  if (!turn || (synthetic && !failed)) return;
  const stopReason = text(message.stop_reason);
  const ended = failed || (stopReason !== null && stopReason !== TURN_GOES_ON);
  turn.state = ended ? "ended" : "working";
  sink.turn({
    id: turn.id,
    startedAt: turn.startedAt,
    endedAt: ended ? timeOf(record.timestamp) || null : null,
    durationMs: null,
    outcome: failed ? "failed" : CLAUDE_TURN_OUTCOMES.get(stopReason ?? "") ?? null,
    model: synthetic ? null : text(message.model),
  });
}

/**
 * Turns come from the prompts and replies. Claude Code writes `turn_duration` only in a terminal, leaves
 * the waits for the user out of it, and can cover several prompts with one.
 */
function readClaudeTurn(record: JsonObject, message: JsonObject, state: ParserState, sink: TranscriptSink): void {
  // A subagent's work is inside its parent's turn.
  if (record.isSidechain === true) return;
  if (record.type === "user") readClaudePrompt(record, message, state, sink);
  if (record.type === "assistant") readClaudeReply(record, message, state, sink);
}

/** The session that this record was copied from, when the harness says that it is a copy. */
export function claudeOriginal(record: JsonObject): string | null {
  const from = isObject(record.forkedFrom) ? record.forkedFrom : null;
  return text(from?.messageUuid) ? text(from?.sessionId) : null;
}

export function readClaude(record: JsonObject, agent: string, state: ParserState, sink: TranscriptSink): void {
  const cwd = text(record.cwd);
  if (cwd) sink.cwd(cwd);
  if (record.type === "system") return readClaudeSystem(record, sink);
  if (record.type === "queue-operation") return readClaudeNotification(text(record.content) ?? "", timeOf(record.timestamp), sink);
  if (record.type === "attachment") return readClaudeAttachment(record, sink);
  if (!isObject(record.message)) return;
  const message = record.message;
  readClaudeTurn(record, message, state, sink);
  if (record.type === "user") return readClaudeUser(record, message, sink);
  if (record.type !== "assistant") return;
  const timestamp = text(record.timestamp) ?? "";
  readClaudeCalls(message, timestamp, sink);
  const id = text(message.id);
  const model = text(message.model);
  if (!id || !model || model === SYNTHETIC_MODEL || !isObject(message.usage)) return;
  const usage = message.usage;
  const split = isObject(usage.cache_creation) ? usage.cache_creation : null;
  const cacheWrite1h = split ? count(split.ephemeral_1h_input_tokens) : 0;
  sink.usage(
    {
      day: timestamp.slice(0, 10),
      at: Date.parse(timestamp) || 0,
      vendor: "",
      model,
      skill: text(record.attributionSkill) ?? NO_SKILL,
      agent,
      tokens: {
        input: count(usage.input_tokens),
        output: count(usage.output_tokens),
        cacheRead: count(usage.cache_read_input_tokens),
        cacheWrite5m: Math.max(0, count(usage.cache_creation_input_tokens) - cacheWrite1h),
        cacheWrite1h,
      },
      recordedCostUsd: null,
    },
    id,
  );
}

const CODEX_SHELLS = new Set(["exec_command", "shell_command", "shell", "container.exec"]);
const SHELL_SCRIPT_FLAG = /^-\w*c$/;

function codexCommand(value: Json | undefined): string | null {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return null;
  const words = value.map((word) => String(word));
  return words.length === 3 && SHELL_SCRIPT_FLAG.test(words[1]) ? words[2] : words.join(" ");
}

function codexToolCall(payload: JsonObject, timestamp: string): Omit<ToolCall, "at"> | null {
  const call = (id: Json | undefined, tool: string, rest: Partial<ToolCall> = {}) =>
    ({ id: text(id) ?? text(payload.id) ?? `${timestamp}:${tool}`, tool, command: null, skill: null, subagent: null, ...rest });
  switch (payload.type) {
    case "function_call": {
      const name = text(payload.name) ?? "unknown";
      const namespace = text(payload.namespace);
      const id = text(payload.call_id) ?? text(payload.id) ?? `${timestamp}:${name}:${JSON.stringify(payload.arguments)}`;
      if (namespace?.startsWith("mcp__")) return call(id, `${namespace.replace(/_+$/, "")}__${name}`);
      const args = parse(text(payload.arguments) ?? "");
      return call(id, name, {
        command: CODEX_SHELLS.has(name) ? codexCommand(args?.cmd ?? args?.command) : null,
        subagent: name === "spawn_agent" ? { type: text(args?.agent_type), model: text(args?.model) } : null,
      });
    }
    case "custom_tool_call":
      return call(payload.call_id, text(payload.name) ?? "unknown");
    case "local_shell_call":
      return call(payload.call_id, "local_shell", { command: codexCommand(isObject(payload.action) ? payload.action.command : undefined) });
    case "web_search_call":
      return call(payload.id, "web_search");
    case "tool_search_call":
      return call(payload.call_id, "tool_search");
    default:
      return null;
  }
}

/** Codex puts the exit code and the time in front of a command's output. */
function codexOutput(id: string, output: string, endedAt: number | null): CallOutcome {
  const metadata = output.startsWith("{") ? parse(output)?.metadata : null;
  if (isObject(metadata)) {
    const exitCode = typeof metadata.exit_code === "number" ? metadata.exit_code : null;
    return { id, endedAt, durationMs: milliseconds(metadata.duration_seconds, 1000), failed: exitCode === null ? null : exitCode !== 0 };
  }
  const header = /^(?:Chunk ID|Exit code|Wall time): /.test(output) ? output.split("\nOutput:")[0] : "";
  if (/^Process running with session ID/m.test(header)) return { id, endedAt: null, durationMs: null, failed: null };
  const exitCode = /^(?:Exit code:|Process exited with code) (-?\d+)/m.exec(header)?.[1];
  const seconds = /^Wall time: ([\d.]+) seconds/m.exec(header)?.[1];
  return {
    id,
    endedAt,
    durationMs: seconds ? milliseconds(Number(seconds), 1000) : null,
    failed: exitCode === undefined ? null : Number(exitCode) !== 0,
  };
}

function rustDuration(value: Json | undefined): number | null {
  return isObject(value) ? milliseconds(count(value.secs) + count(value.nanos) / 1e9, 1000) : null;
}

const CODEX_STATUS_FAILED = new Map([["completed", false], ["failed", true]]);

function codexFailure(ended: JsonObject): boolean | null {
  if (typeof ended.exit_code === "number") return ended.exit_code !== 0;
  if (typeof ended.success === "boolean") return !ended.success;
  const byStatus = CODEX_STATUS_FAILED.get(text(ended.status) ?? "") ?? null;
  if (byStatus === true || !isObject(ended.result)) return byStatus;
  if ("Err" in ended.result) return true;
  const result = isObject(ended.result.Ok) ? ended.result.Ok : ended.result;
  return result.isError === true;
}

const CODEX_CALL_ENDS = new Set(["exec_command_end", "mcp_tool_call_end", "patch_apply_end"]);
const CODEX_ITEM_ENDS = new Set(["CommandExecution", "McpToolCall"]);
const CODEX_TURN_STARTS = new Set(["task_started", "turn_started"]);
const CODEX_TURN_ENDS = new Set(["task_complete", "turn_complete", "turn_aborted"]);

function readCodexEvent(payload: JsonObject, at: number, state: ParserState, sink: TranscriptSink): void {
  const type = text(payload.type) ?? "";
  const item = type === "item_completed" && isObject(payload.item) && CODEX_ITEM_ENDS.has(text(payload.item.type) ?? "") ? payload.item : null;
  const ended = item ?? (CODEX_CALL_ENDS.has(type) ? payload : null);
  const id = text(ended?.call_id) ?? text(ended?.id);
  if (ended && id) sink.outcome({ id, endedAt: at || null, durationMs: rustDuration(ended.duration), failed: codexFailure(ended) });

  const turnId = text(payload.turn_id);
  if (!turnId) return;
  const recordedStart = milliseconds(payload.started_at, 1000);
  const model = state.model || null;
  if (CODEX_TURN_STARTS.has(type)) {
    state.turn = { id: turnId, startedAt: recordedStart ?? (at || null), state: "working" };
    sink.turn({ id: turnId, startedAt: state.turn.startedAt, endedAt: null, durationMs: null, outcome: null, model });
  }
  if (!CODEX_TURN_ENDS.has(type)) return;
  const startedAt = recordedStart ?? (state.turn?.id === turnId ? state.turn.startedAt : null);
  const outcome = type === "turn_aborted" ? "canceled" : isObject(payload.error) ? "failed" : "completed";
  sink.turn({ id: turnId, startedAt, endedAt: at || null, durationMs: milliseconds(payload.duration_ms), outcome, model });
}

function readCodexItem(payload: JsonObject, timestamp: string, sink: TranscriptSink): void {
  const at = Date.parse(timestamp) || 0;
  const call = codexToolCall(payload, timestamp);
  if (call) sink.call({ ...call, at });
  const callId = text(payload.call_id);
  if (callId && /_output$/.test(text(payload.type) ?? "")) sink.outcome(codexOutput(callId, firstText(payload.output), at || null));
  if (payload.type !== "message" || payload.role !== "user" || !Array.isArray(payload.content)) return;
  for (const [index, content] of payload.content.entries()) {
    const skill = /^<skill>\s*<name>([^<]+)<\/name>/.exec(isObject(content) ? text(content.text) ?? "" : "")?.[1];
    if (skill) sink.call({ id: `${text(payload.id) ?? timestamp}:${index}`, at, tool: null, command: null, skill, subagent: null });
  }
}

/** The session whose turns this one starts with, when it is a fork. */
export function codexForkedFrom(record: JsonObject): string | null {
  return record.type === "session_meta" && isObject(record.payload) ? text(record.payload.forked_from_id) : null;
}

export function readCodex(record: JsonObject, state: ParserState, sink: TranscriptSink): void {
  const payload = isObject(record.payload) ? record.payload : null;
  if (!payload) return;
  const timestamp = text(record.timestamp) ?? "";
  const day = timestamp.slice(0, 10);
  const at = Date.parse(timestamp) || 0;
  if (record.type === "turn_context") state.model = text(payload.model) ?? state.model;
  const cwd = record.type === "session_meta" || record.type === "turn_context" ? text(payload.cwd) : null;
  if (cwd) sink.cwd(cwd);
  if (record.type === "response_item") readCodexItem(payload, timestamp, sink);
  if (record.type === "event_msg") readCodexEvent(payload, at, state, sink);
  if (payload.type !== "token_count" || !isObject(payload.info)) return;
  const total = isObject(payload.info.total_token_usage) ? count(payload.info.total_token_usage.total_tokens) : 0;
  if (total <= state.lastTotal || !isObject(payload.info.last_token_usage)) return;
  state.lastTotal = total;
  const usage = payload.info.last_token_usage;
  const cached = count(usage.cached_input_tokens);
  sink.usage(
    {
      day,
      at,
      vendor: "",
      model: state.model,
      skill: NO_SKILL,
      agent: MAIN_AGENT,
      tokens: {
        input: Math.max(0, count(usage.input_tokens) - cached),
        output: count(usage.output_tokens),
        cacheRead: cached,
        cacheWrite5m: count(usage.cache_write_input_tokens),
        cacheWrite1h: 0,
      },
      recordedCostUsd: null,
    },
    null,
  );
}

export function claudeProjectsRoot(env: NodeJS.ProcessEnv, home: string): string {
  return join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects");
}

export function codexSessionRoots(env: NodeJS.ProcessEnv, home: string): string[] {
  const codexHome = env.CODEX_HOME || join(home, ".codex");
  return [join(codexHome, "sessions"), join(codexHome, "archived_sessions")];
}
