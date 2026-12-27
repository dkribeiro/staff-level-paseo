import assert from "node:assert/strict";
import test from "node:test";

import { readPi } from "./pi-spend.ts";
import { ranBy } from "./spend-calls.ts";
import {
  readClaude,
  readCodex,
  type CallOutcome,
  type JsonObject,
  type ParserState,
  type ToolCall,
  type TranscriptSink,
  type TurnRecord,
} from "./transcripts.ts";

const START = Date.parse("2026-12-24T10:00:00.000Z");

function at(ms: number): string {
  return new Date(START + ms).toISOString();
}

function read(records: JsonObject[], reader: (record: JsonObject, sink: TranscriptSink, state: ParserState) => void) {
  const calls: ToolCall[] = [];
  const outcomes: CallOutcome[] = [];
  const turns: TurnRecord[] = [];
  const state: ParserState = { model: "", lastTotal: 0 };
  const sink: TranscriptSink = {
    usage: () => {},
    cwd: () => {},
    compaction: () => {},
    call: (call) => calls.push(call),
    outcome: (outcome) => outcomes.push(outcome),
    turn: (turn) => turns.push(turn),
  };
  for (const record of records) reader(record, sink, state);
  return { calls, outcomes, turns };
}

const claude = (records: JsonObject[]) => read(records, (record, sink, state) => readClaude(record, "main", state, sink));
const codex = (records: JsonObject[]) => read(records, (record, sink, state) => readCodex(record, state, sink));
const pi = (records: JsonObject[]) => read(records, (record, sink, state) => readPi(record, "main", state, sink));

function call(overrides: Partial<ToolCall>): ToolCall {
  return { id: "c", at: START, tool: "Bash", command: null, skill: null, subagent: null, ...overrides };
}

function outcome(overrides: Partial<CallOutcome>): CallOutcome {
  return { id: "c", endedAt: null, durationMs: null, failed: null, ...overrides };
}

const toolUse = (name: string, input: JsonObject): JsonObject =>
  ({ type: "assistant", timestamp: at(0), message: { id: "m", content: [{ type: "tool_use", id: "c", name, input }] } });

const toolResult = (block: JsonObject, result?: JsonObject): JsonObject => ({
  type: "user",
  timestamp: at(1_500),
  message: { content: [{ type: "tool_result", tool_use_id: "c", ...block }] },
  ...(result ? { toolUseResult: result } : {}),
});

test("Claude: a call has its command, skill or subagent", () => {
  assert.deepEqual(claude([toolUse("Bash", { command: "git status" })]).calls, [call({ command: "git status" })]);
  assert.deepEqual(claude([toolUse("Monitor", { command: "tail -f log" })]).calls, [call({ tool: "Monitor", command: "tail -f log" })]);
  assert.deepEqual(claude([toolUse("Write", { command: "x" })]).calls, [call({ tool: "Write" })]);
  assert.deepEqual(claude([toolUse("Skill", { skill: "orchestrate", args: "x" })]).calls, [call({ tool: "Skill", skill: "orchestrate" })]);
  assert.deepEqual(claude([toolUse("Agent", { subagent_type: "Explore", model: "haiku", prompt: "x" })]).calls, [
    call({ tool: "Agent", subagent: { type: "Explore", model: "haiku" } }),
  ]);
  assert.deepEqual(claude([toolUse("Task", { prompt: "x" })]).calls, [call({ tool: "Task", subagent: { type: null, model: null } })]);
});

test("Claude: a result ends its call and says whether it failed", () => {
  assert.deepEqual(claude([toolResult({})]).outcomes, [outcome({ endedAt: START + 1_500, failed: false })]);
  assert.deepEqual(claude([toolResult({ is_error: true })]).outcomes, [outcome({ endedAt: START + 1_500, failed: true })]);
  assert.deepEqual(claude([toolResult({}, { durationMs: 900 })]).outcomes[0]?.durationMs, 900);
});

test("Claude: a subagent's result carries its own duration, type and resolved model", () => {
  const result = { status: "completed", agentType: "Explore", resolvedModel: "claude-haiku-4-5", totalDurationMs: 1_200 };
  assert.deepEqual(claude([toolResult({}, result)]).outcomes, [
    outcome({ endedAt: START + 1_500, durationMs: 1_200, failed: false, subagent: { type: "Explore", model: "claude-haiku-4-5" } }),
  ]);
});

test("Claude: background work ends with its notification, not with its launch", () => {
  const launched = [toolResult({}, { backgroundTaskId: "b1" }), toolResult({}, { isAsync: true, resolvedModel: "claude-haiku-4-5" })];
  for (const record of launched) {
    const [launch] = claude([record]).outcomes;
    assert.deepEqual([launch?.endedAt, launch?.durationMs, launch?.failed], [null, null, null]);
  }
  const notification = (status: string, rest = ""): JsonObject => ({
    type: "queue-operation",
    operation: "enqueue",
    timestamp: at(9_000),
    content: `<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>c</tool-use-id>\n<output-file>/f</output-file>\n<status>${status}</status>\n<summary>s</summary>${rest}\n</task-notification>`,
  });
  const usage = "<result>old <usage><duration_ms>1</duration_ms></usage></result>\n<usage><subagent_tokens>9</subagent_tokens><duration_ms>8000</duration_ms></usage>";
  assert.deepEqual(claude([notification("completed", usage), notification("failed"), notification("killed")]).outcomes, [
    outcome({ endedAt: START + 9_000, durationMs: 8_000, failed: false }),
    outcome({ endedAt: START + 9_000, failed: true }),
    outcome({ endedAt: START + 9_000 }),
  ]);
});

test("Claude: a launch is not an end, also in a transcript with only the text of its result", () => {
  const structured: JsonObject[] = [
    { taskId: "b1", timeoutMs: 300_000, persistent: false },
    { status: "async_launched", agentId: "a" },
    { status: "remote_launched", taskId: "b1", sessionUrl: "https://example.com" },
    { status: "async_launched", taskId: "b1", taskType: "local_workflow", workflowName: "x" },
  ];
  const texts = [
    "Command running in background with ID: b1. Output is being written to: /x",
    "Command was manually backgrounded by user with ID: b1. Output is being written to: /x",
    "Command did not complete within its 120s timeout and was moved to the background (ID: b1).",
    "line 1\nline 2\nCommand did not complete within its 120s timeout and was moved to the background (ID: b1).",
    "Monitor started (task b1, timeout 300000ms).",
    "Async agent launched successfully.\nagentId: a",
    "Workflow launched in background. Task ID: b1",
  ];
  const launches = [
    ...structured.map((result) => toolResult({}, result)),
    toolResult({ content: "Monitor started (task b1)" }, { taskId: "b1" }),
    ...texts.map((content) => toolResult({ content })),
    ...texts.map((text) => toolResult({ content: [{ type: "text", text }] })),
  ];
  for (const record of launches) assert.deepEqual(claude([record]).outcomes, [outcome({})], JSON.stringify(record));
});

test("Claude: a result that only looks like a launch is an end", () => {
  const ended = outcome({ endedAt: START + 1_500, failed: false });
  const quoted = "$ cat log\nCommand running in background with ID: b1";
  const launch = "Command running in background with ID: b1";
  assert.deepEqual(claude([toolResult({ content: quoted })]).outcomes, [ended]);
  assert.deepEqual(claude([toolResult({ content: launch }, { stdout: launch, stderr: "", interrupted: false })]).outcomes, [ended]);
  assert.deepEqual(claude([toolResult({ content: "Updated task #1" }, { success: true, taskId: "1", updatedFields: [] })]).outcomes, [ended]);
  assert.deepEqual(claude([toolResult({ content: launch, is_error: true })]).outcomes, [{ ...ended, failed: true }]);
  assert.deepEqual(claude([toolResult({}, { status: "async_launched", taskId: "", error: "SyntaxError" })]).outcomes, [{ ...ended, failed: true }]);
});

test("Claude: a notification that is only in an attachment ends its call", () => {
  const attached = (attachment: JsonObject): JsonObject => ({ type: "attachment", isSidechain: true, timestamp: at(9_000), attachment });
  const note = (status: string) => `<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>c</tool-use-id>\n<output-file>/f</output-file>\n<status>${status}</status>\n<summary>s</summary>\n</task-notification>`;
  const { outcomes } = claude([
    attached({ type: "queued_command", prompt: note("failed") }),
    attached({ type: "queued_command", prompt: [{ type: "text", text: note("completed") }] }),
    attached({ type: "queued_command", prompt: "a prompt of the user" }),
    attached({ type: "file", content: note("failed") }),
  ]);
  assert.deepEqual(outcomes, [outcome({ endedAt: START + 9_000, failed: true }), outcome({ endedAt: START + 9_000, failed: false })]);
});

test("Claude: a skill the user starts by name is a use without a tool call", () => {
  const typed = (content: string): JsonObject => ({ type: "user", uuid: "u", timestamp: at(0), message: { content } });
  const skill = typed("<command-message>x:y is running</command-message>\n<command-name>/x:y</command-name>");
  const builtIn = typed("<command-name>/compact</command-name>\n<command-message>compact</command-message>");
  assert.deepEqual(claude([skill, builtIn]).calls, [call({ id: "u", tool: null, skill: "x:y" })]);
});

// The shape Claude Code writes when a program such as Paseo runs it. It then has no `turn_duration` records.
const sdkRecord = (type: string, ms: number, message: JsonObject, rest: JsonObject = {}): JsonObject => ({
  type, uuid: `${type}-${ms}`, parentUuid: null, isSidechain: false, timestamp: at(ms), message,
  userType: "external", entrypoint: "sdk-cli", cwd: "/w", sessionId: "s", version: "2.1.0", ...rest,
});
const prompt = (promptId: string, ms: number, rest: JsonObject = {}): JsonObject =>
  sdkRecord("user", ms, { role: "user", content: [{ type: "text", text: "do it" }] }, { promptId, promptSource: "sdk", ...rest });
const answer = (promptId: string, ms: number): JsonObject =>
  sdkRecord("user", ms, { role: "user", content: [{ type: "tool_result", tool_use_id: "c" }] }, { promptId });
const reply = (stopReason: string | null, ms: number, rest: JsonObject = {}, model = "claude-haiku-5-5"): JsonObject =>
  sdkRecord("assistant", ms, { id: `m-${ms}`, role: "assistant", model, stop_reason: stopReason, content: [] }, rest);
const interruption = (promptId: string, ms: number): JsonObject =>
  sdkRecord("user", ms, { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] }, { promptId });

/** [start, end, outcome, model] of each turn, as last reported. */
function claudeTurns(records: JsonObject[]) {
  const since = (ms: number | null) => (ms === null ? null : ms - START);
  const last = new Map(claude(records).turns.map((turn) => [turn.id, turn]));
  return [...last.values()].map(({ startedAt, endedAt, outcome, model }) => [since(startedAt), since(endedAt), outcome, model]);
}

const HAIKU = "claude-haiku-5-5";

test("Claude: a turn goes from its prompt to the last reply that ends it", () => {
  assert.deepEqual(claudeTurns([
    prompt("p", 0), reply("tool_use", 1_000), answer("p", 2_000), reply("end_turn", 3_000), reply("end_turn", 3_100),
    prompt("q", 9_000, { promptSource: "system", origin: { kind: "task-notification" } }), reply("end_turn", 9_500),
  ]), [[0, 3_100, "completed", HAIKU], [9_000, 9_500, "completed", HAIKU]]);
});

test("Claude: a turn still at work has no end", () => {
  assert.deepEqual(claudeTurns([prompt("p", 0), reply("tool_use", 1_000), answer("p", 2_000)]), [[0, null, null, HAIKU]]);
  assert.deepEqual(claudeTurns([prompt("p", 0)]), []);
});

test("Claude: a turn can fail or be interrupted, and an unknown stop reason is no outcome", () => {
  const apiError = reply("stop_sequence", 2_000, { isApiErrorMessage: true, error: "rate_limit" }, "<synthetic>");
  assert.deepEqual(claudeTurns([prompt("p", 0), apiError]), [[0, 2_000, "failed", null]]);
  assert.deepEqual(claudeTurns([prompt("p", 0), reply("tool_use", 1_000), interruption("p", 1_500)]).map((turn) => turn.slice(0, 3)), [[0, 1_500, "canceled"]]);
  assert.deepEqual(claudeTurns([prompt("p", 0), reply("end_turn", 1_000), interruption("q", 1_500)]), [[0, 1_000, "completed", HAIKU]]);
  assert.deepEqual(claudeTurns([prompt("p", 0), reply("max_tokens", 1_000)]), [[0, 1_000, null, HAIKU]]);
});

test("Claude: the reply that a resumed session writes for a killed turn does not end it", () => {
  const filler = reply("stop_sequence", 4_000_000, {}, "<synthetic>");
  assert.deepEqual(claudeTurns([prompt("p", 0), reply("tool_use", 1_000), filler, prompt("q", 4_100_000), reply("end_turn", 4_101_000)]), [
    [0, null, null, HAIKU], [4_100_000, 4_101_000, "completed", HAIKU],
  ]);
});

test("Claude: text the harness adds continues a turn, and a new prompt under an old id starts one", () => {
  const added = (ms: number, rest: JsonObject) => [prompt("p", ms, rest), reply("end_turn", ms + 500)];
  const first = [prompt("p", 0), reply("end_turn", 1_000)];
  assert.deepEqual(claudeTurns([...first, ...added(1_100, { isMeta: true })]), [[0, 1_600, "completed", HAIKU]]);
  assert.deepEqual(claudeTurns([...first, ...added(1_100, { isCompactSummary: true })]), [[0, 1_600, "completed", HAIKU]]);
  assert.deepEqual(claudeTurns([...first, ...added(5_000, {})]), [[0, 1_000, "completed", HAIKU], [5_000, 5_500, "completed", HAIKU]]);
});

test("Claude: turn_duration adds no second turn, and subagents add none", () => {
  const measured = { type: "system", subtype: "turn_duration", uuid: "t", timestamp: at(1_050), durationMs: 700 };
  assert.deepEqual(claudeTurns([prompt("p", 0), reply("end_turn", 1_000), measured]), [[0, 1_000, "completed", HAIKU]]);
  const subagent = { isSidechain: true };
  assert.deepEqual(claudeTurns([prompt("p", 0, subagent), reply("end_turn", 1_000, subagent)]), []);
});

const item = (payload: JsonObject, ms = 0): JsonObject => ({ type: "response_item", timestamp: at(ms), payload });
const event = (payload: JsonObject, ms = 0): JsonObject => ({ type: "event_msg", timestamp: at(ms), payload });

test("Codex: reads the command of every shell tool", () => {
  const shell = (name: string, args: JsonObject) => item({ type: "function_call", name, call_id: "c", arguments: JSON.stringify(args) });
  const commands = codex([
    shell("exec_command", { cmd: "ls -a" }),
    shell("shell_command", { command: "ls -b" }),
    shell("shell", { command: ["bash", "-lc", "ls -c"] }),
    shell("shell", { command: ["ls", "-d"] }),
    item({ type: "local_shell_call", call_id: "c", status: "completed", action: { type: "exec", command: ["ls", "-e"] } }),
    item({ type: "function_call", name: "exec_command", call_id: "c", arguments: "{broken" }),
  ]).calls;
  assert.deepEqual(commands.map(({ tool, command }) => [tool, command]), [
    ["exec_command", "ls -a"],
    ["shell_command", "ls -b"],
    ["shell", "ls -c"],
    ["shell", "ls -d"],
    ["local_shell", "ls -e"],
    ["exec_command", null],
  ]);
});

test("Codex: records MCP, freeform and search tools, subagents and skills", () => {
  const { calls } = codex([
    item({ type: "function_call", name: "find", namespace: "mcp__docs", call_id: "c", arguments: "{}" }),
    item({ type: "custom_tool_call", name: "apply_patch", call_id: "c", input: "*** Begin Patch" }),
    item({ type: "web_search_call", id: "c", status: "completed" }),
    item({ type: "function_call", name: "spawn_agent", call_id: "c", arguments: JSON.stringify({ agent_type: "explorer", model: "gpt-5" }) }),
    item({ type: "message", role: "user", id: "s", content: [{ type: "input_text", text: "<skill>\n<name>demo</name>\n<path>/p</path>\nbody\n</skill>" }] }),
    item({ type: "message", role: "assistant", id: "a", content: [{ type: "output_text", text: "<skill>\n<name>no</name>" }] }),
  ]);
  assert.deepEqual(calls, [
    call({ tool: "mcp__docs__find" }),
    call({ tool: "apply_patch" }),
    call({ tool: "web_search" }),
    call({ tool: "spawn_agent", subagent: { type: "explorer", model: "gpt-5" } }),
    call({ id: "s:0", tool: null, skill: "demo" }),
  ]);
});

test("Codex: an output gives the end, and the exit code and time when it states them", () => {
  const output = (value: string | JsonObject[]) => codex([item({ type: "function_call_output", call_id: "c", output: value }, 2_000)]).outcomes[0];
  assert.deepEqual(output("Exit code: 1\nWall time: 0.5 seconds\nOutput:\nx"), outcome({ endedAt: START + 2_000, durationMs: 500, failed: true }));
  assert.deepEqual(
    output("Chunk ID: a\nWall time: 1.2500 seconds\nProcess exited with code 0\nOutput:\nExit code: 9"),
    outcome({ endedAt: START + 2_000, durationMs: 1_250, failed: false }),
  );
  assert.deepEqual(output("Wall time: 10.0 seconds\nProcess running with session ID 7\nOutput:\n"), outcome({}));
  assert.deepEqual(
    output(JSON.stringify({ output: "x", metadata: { exit_code: 0, duration_seconds: 0.2 } })),
    outcome({ endedAt: START + 2_000, durationMs: 200, failed: false }),
  );
  assert.deepEqual(output("The page says\nExit code: 1"), outcome({ endedAt: START + 2_000 }));
  assert.deepEqual(output([{ type: "input_text", text: "Exit code: 0\nOutput:\n" }]), outcome({ endedAt: START + 2_000, failed: false }));
});

test("Codex: end events state the outcome", () => {
  const duration = { secs: 1, nanos: 500_000_000 };
  const { outcomes } = codex([
    event({ type: "exec_command_end", call_id: "c", exit_code: 2, duration }),
    event({ type: "mcp_tool_call_end", call_id: "c", duration, result: { Ok: { content: [], isError: true } } }),
    event({ type: "mcp_tool_call_end", call_id: "c", duration, result: { Ok: { content: [] } } }),
    event({ type: "mcp_tool_call_end", call_id: "c", duration, result: { Err: "no" } }),
    event({ type: "patch_apply_end", call_id: "c", success: false }),
    event({ type: "item_completed", item: { type: "CommandExecution", id: "c", exit_code: 0, duration } }),
  ]);
  assert.deepEqual(outcomes.map((row) => [row.durationMs, row.failed]), [
    [1_500, true], [1_500, true], [1_500, false], [1_500, true], [null, true], [1_500, false],
  ]);
});

test("Codex: a completed item without an exit code or a result has its outcome in its status", () => {
  const ended = (item: JsonObject) => codex([event({ type: "item_completed", item: { id: "c", ...item } })]).outcomes[0]?.failed;
  assert.equal(ended({ type: "McpToolCall", status: "failed", error: { message: "connection closed" } }), true);
  assert.equal(ended({ type: "McpToolCall", status: "failed", result: { content: [] } }), true);
  assert.equal(ended({ type: "McpToolCall", status: "completed", result: { content: [], isError: true } }), true);
  assert.equal(ended({ type: "McpToolCall", status: "completed", result: { content: [] } }), false);
  assert.equal(ended({ type: "CommandExecution", status: "failed" }), true);
  assert.equal(ended({ type: "CommandExecution", status: "declined" }), null);
  assert.equal(ended({ type: "CommandExecution", status: "completed" }), false);
});

test("Codex: turns have a duration and an outcome", () => {
  const { turns } = codex([
    { type: "turn_context", timestamp: at(0), payload: { model: "gpt-5" } },
    event({ type: "task_started", turn_id: "t" }),
    event({ type: "task_complete", turn_id: "t", duration_ms: 3_000 }, 3_100),
    event({ type: "turn_aborted", turn_id: "u", reason: "interrupted" }, 4_000),
    event({ type: "task_complete", turn_id: "v", error: { message: "x" } }, 5_000),
  ]);
  assert.deepEqual(turns, [
    { id: "t", startedAt: START, endedAt: null, durationMs: null, outcome: null, model: "gpt-5" },
    { id: "t", startedAt: START, endedAt: START + 3_100, durationMs: 3_000, outcome: "completed", model: "gpt-5" },
    { id: "u", startedAt: null, endedAt: START + 4_000, durationMs: null, outcome: "canceled", model: "gpt-5" },
    { id: "v", startedAt: null, endedAt: START + 5_000, durationMs: null, outcome: "failed", model: "gpt-5" },
  ]);
});

test("Pi and Oh My Pi: reads calls, results, tasks and skills without usage records", () => {
  const message = (id: string, ms: number, fields: JsonObject): JsonObject => ({ type: "message", id, timestamp: at(ms), message: fields });
  const { calls, outcomes } = pi([
    message("m", 0, { role: "assistant", content: [
      { type: "toolCall", id: "c", name: "bash", arguments: { command: "ls" } },
      { type: "toolCall", id: "t", name: "task", arguments: { agent: "scout", task: "x" } },
      { type: "toolCall", id: "b", name: "task", arguments: { tasks: [{ agent: "scout" }, { agent: "task", model: "m1" }] } },
    ] }),
    message("r", 700, { role: "toolResult", toolCallId: "c", toolName: "bash", isError: true, details: { wallTimeMs: 600.4 } }),
    message("s", 800, { role: "toolResult", toolCallId: "t", toolName: "task", isError: false }),
    { type: "custom_message", id: "k", timestamp: at(0), customType: "skill-prompt", details: { name: "demo", path: "/p" } },
  ]);
  assert.deepEqual(calls, [
    call({ tool: "bash", command: "ls" }),
    call({ id: "t", tool: "task", subagent: { type: "scout", model: null } }),
    call({ id: "b", tool: "task", subagent: { type: "scout", model: null } }),
    call({ id: "b:1", tool: null, subagent: { type: "task", model: "m1" } }),
    call({ id: "k", tool: null, skill: "demo" }),
  ]);
  assert.deepEqual(outcomes, [
    outcome({ endedAt: START + 700, durationMs: 600, failed: true }),
    outcome({ id: "t", endedAt: START + 800, failed: false }),
  ]);
});

test("a command line gives its scripts or its programs, and says when the call is theirs alone", () => {
  assert.deepEqual(ranBy(call({ command: "cd x && git status" })), { tools: ["Bash"], commands: ["git"], toolAlone: true, commandAlone: true });
  assert.deepEqual(ranBy(call({ command: "git log | head" })), { tools: ["Bash"], commands: ["git", "head"], toolAlone: true, commandAlone: false });
  assert.deepEqual(ranBy(call({ command: "_tools/jira view" })), { tools: ["jira"], commands: [], toolAlone: true, commandAlone: false });
  assert.deepEqual(ranBy(call({ command: "_tools/jira view | jq ." })), { tools: ["jira"], commands: [], toolAlone: false, commandAlone: false });
  assert.deepEqual(ranBy(call({ command: "uv run _tools/jira view" })), { tools: ["jira"], commands: [], toolAlone: true, commandAlone: false });
  assert.deepEqual(ranBy(call({ command: "echo x" })), { tools: ["Bash"], commands: ["(unclassified)"], toolAlone: true, commandAlone: true });
  assert.deepEqual(ranBy(call({ tool: "Read" })), { tools: ["Read"], commands: [], toolAlone: true, commandAlone: false });
  assert.deepEqual(ranBy(call({ tool: null, skill: "x" })), { tools: [], commands: [], toolAlone: false, commandAlone: false });
});
