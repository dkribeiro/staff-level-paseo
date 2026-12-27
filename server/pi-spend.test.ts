import assert from "node:assert/strict";
import test from "node:test";

import { ompSessionsRoot, piSessionsRoot, readPi } from "./pi-spend.ts";
import { agentOf, MAIN_AGENT, NO_SKILL, sessionOf, type JsonObject, type ParserState, type TurnRecord, type UsageEntry } from "./transcripts.ts";

const TIMESTAMP = "2026-12-24T23:59:00.000Z";
const FILE_STAMP = "2026-01-01T00-00-00-000Z";

function read(records: JsonObject[], agent = MAIN_AGENT) {
  const state: ParserState = { model: "pi", lastTotal: 0 };
  const entries: UsageEntry[] = [];
  const ids: (string | null)[] = [];
  const directories: string[] = [];
  const turns: TurnRecord[] = [];
  const unexpected = () => assert.fail("only usage, cwd and turns are reported");
  const ignored = () => {};
  for (const record of records) {
    readPi(record, agent, state, {
      usage: (entry, messageId) => {
        entries.push(entry);
        ids.push(messageId);
      },
      cwd: (path) => directories.push(path),
      call: unexpected,
      outcome: ignored,
      turn: (turn) => turns.push(turn),
      compaction: unexpected,
    });
  }
  return { entries, ids, directories, state, turns };
}

function usage(overrides: JsonObject = {}): JsonObject {
  return { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, totalTokens: 20, cost: { total: 0.25 }, ...overrides };
}

function entry(type: string, fields: JsonObject = {}): JsonObject {
  return { type, id: type, parentId: null, timestamp: TIMESTAMP, ...fields };
}

function message(role: string, fields: JsonObject = {}): JsonObject {
  return entry("message", { id: role, message: { role, content: [], ...fields } });
}

function assistant(fields: JsonObject = {}): JsonObject {
  return message("assistant", { provider: "anthropic", model: "claude-sonnet-4-5", usage: usage(), ...fields });
}

const models = (entries: UsageEntry[]) => entries.map(({ vendor, model }) => [vendor, model]);

test("finds the session folders under the home directory", () => {
  assert.equal(piSessionsRoot({}, "/home/me"), "/home/me/.pi/agent/sessions");
  assert.equal(piSessionsRoot({ PI_CODING_AGENT_DIR: "~/pi" }, "/home/me"), "/home/me/pi/sessions");
  assert.equal(piSessionsRoot({ PI_CODING_AGENT_DIR: "/pi", PI_CODING_AGENT_SESSION_DIR: "/s" }, "/home/me"), "/s");
  const omp = (env: NodeJS.ProcessEnv, existing: string[] = []) => ompSessionsRoot(env, "/home/me", (path) => existing.includes(path));
  assert.equal(omp({}), "/home/me/.omp/agent/sessions");
  assert.equal(omp({ PI_CONFIG_DIR: ".other" }), "/home/me/.other/agent/sessions");
  assert.equal(omp({ PI_CODING_AGENT_DIR: "/omp" }), "/omp/sessions");
  assert.equal(omp({ PI_CODING_AGENT_SESSION_DIR: "/s", OMP_PROFILE: "work" }), "/s");
  assert.equal(omp({ PI_CODING_AGENT_DIR: "/omp", OMP_PROFILE: "work" }), "/home/me/.omp/profiles/work/agent/sessions");
  assert.equal(omp({ PI_PROFILE: "work", OMP_PROFILE: "" }), "/home/me/.omp/agent/sessions");
  assert.equal(omp({ OMP_PROFILE: "../up" }), "/home/me/.omp/agent/sessions");
  assert.equal(omp({ XDG_DATA_HOME: "/xdg" }), "/home/me/.omp/agent/sessions", "no folder there");
  assert.equal(omp({ XDG_DATA_HOME: "/xdg" }, ["/xdg/omp"]), "/xdg/omp/sessions");
  assert.equal(omp({ XDG_DATA_HOME: "/xdg", PI_PROFILE: "work" }, ["/xdg/omp/profiles/work"]), "/xdg/omp/profiles/work/sessions");
});

test("counts every entry kind that has usage", () => {
  const { entries, ids } = read([
    message("user"),
    assistant(),
    message("toolResult", { usage: usage() }),
    message("toolResult"),
    entry("usage", { kind: "cache_warm", provider: "anthropic", model: "claude-haiku-4-5", usage: usage() }),
    entry("model_usage", { purpose: "title", provider: "openai", model: "gpt-4o", usage: usage() }),
    entry("compaction", { usage: usage() }),
    entry("compaction", { id: "bare" }),
    entry("branch_summary", { usage: usage() }),
  ]);

  assert.deepEqual(ids, ["assistant", "toolResult", "usage", "model_usage", "compaction", "branch_summary"]);
  assert.deepEqual(entries[0], {
    day: "2026-12-24",
    at: Date.parse(TIMESTAMP),
    vendor: "anthropic",
    model: "claude-sonnet-4-5",
    skill: NO_SKILL,
    agent: MAIN_AGENT,
    tokens: { input: 10, output: 5, cacheRead: 3, cacheWrite5m: 2, cacheWrite1h: 0 },
    recordedCostUsd: 0.25,
  });
});

test("reasoning is already inside output", () => {
  const base = { input: 100, output: 20, reasoning: 8, cacheRead: 4, cacheWrite: 6, cost: { total: 0.01 } };
  const { entries } = read([
    assistant({ usage: { ...base, cacheWrite1h: 2 } }),
    assistant({ usage: { ...base, cttl: { ephemeral1h: 2 } } }),
    assistant({ usage: { ...base, cttl: { ephemeral1h: 2 }, orchestration: { input: 1, cacheRead: 1, output: 1 } } }),
    assistant({ usage: { ...base, cacheWrite1h: 9 } }),
  ]);

  const split = { input: 100, output: 20, cacheRead: 4, cacheWrite5m: 4, cacheWrite1h: 2 };
  assert.deepEqual(entries[0]?.tokens, split);
  assert.equal(entries[0]?.recordedCostUsd, 0.01);
  assert.deepEqual(entries[1]?.tokens, split);
  assert.deepEqual(entries[2]?.tokens, { ...split, input: 101, output: 21, cacheRead: 5 });
  assert.equal(entries[3]?.tokens.cacheWrite5m, 0);
});

test("records no cost unless the total is a number", () => {
  const { entries } = read([assistant({ usage: usage({ cost: null }) }), assistant({ usage: usage({ cost: {} }) })]);

  assert.deepEqual(entries.map((row) => row.recordedCostUsd), [null, null]);
});

test("vendor and model come from the message or entry", () => {
  const { entries, state } = read([
    entry("compaction", { usage: usage() }),
    assistant(),
    entry("usage", { provider: "openai", model: "gpt-4o", usage: usage() }),
    entry("model_usage", { provider: "typesafe", model: "jev-1.14.0", usage: usage() }),
    message("toolResult", { usage: usage() }),
    entry("model_change", { provider: "openrouter", modelId: "moonshotai/kimi-k2" }),
    entry("compaction", { usage: usage() }),
    entry("model_change", { model: "openai/gpt-5", role: "default" }),
    entry("branch_summary", { usage: usage() }),
  ]);

  assert.deepEqual(models(entries), [
    ["", "unknown"],
    ["anthropic", "claude-sonnet-4-5"],
    ["openai", "gpt-4o"],
    ["typesafe", "jev-1.14.0"],
    ["anthropic", "claude-sonnet-4-5"],
    ["openrouter", "moonshotai/kimi-k2"],
    ["openai", "gpt-5"],
  ]);
  assert.equal(state.model, "openai/gpt-5");
});

test("takes the working directory from the session header and the agent from the caller", () => {
  const { directories, entries } = read(
    [{ type: "session", version: 3, id: "abc", timestamp: TIMESTAMP, cwd: "/workspace" }, assistant()],
    "subagent",
  );

  assert.deepEqual(directories, ["/workspace"]);
  assert.equal(entries[0]?.agent, "subagent");
});

test("groups a session and its subagents under the outermost session id", async () => {
  const project = "/home/me/.omp/agent/sessions/-work_space";
  const parent = `${project}/${FILE_STAMP}_abc_d`;
  const cases = [
    { path: `/x/${FILE_STAMP}_abc_d.jsonl`, session: "abc_d", agent: MAIN_AGENT },
    { path: `${parent}.jsonl`, session: "abc_d", agent: MAIN_AGENT },
    { path: `${parent}/Explore.jsonl`, session: "abc_d", agent: "subagent" },
    { path: `${parent}/Explore/${FILE_STAMP}_child.jsonl`, session: "abc_d", agent: "subagent" },
    { path: `${project}/custom_my_id.jsonl`, session: "my_id", agent: MAIN_AGENT },
    { path: `${project}/plain.jsonl`, session: "plain", agent: MAIN_AGENT },
  ];

  for (const kind of ["pi", "omp"] as const) {
    for (const row of cases) {
      assert.equal(sessionOf(row.path, kind), row.session, row.path);
      assert.equal(await agentOf(row.path, kind), row.agent, row.path);
    }
  }
});

/*
 * Turns. Neither harness is at hand, so these records follow the types in Oh My Pi's source at 056783d, under packages/:
 *   ai/src/types.ts:1595 (stop reasons), 1763-1785 (user: steering, synthetic), 1787-1804 (developer: synthetic),
 *   1909-2036 (assistant: stopReason, completedAt); coding-agent/src/session/session-entries.ts:210-233 (entry id and
 *   timestamp) and 575-588 (custom_message); session/exit-diagnostics.ts:329-358 (the reply written after a crash).
 * Pi's come from Paseo's reader of them at c0accf5: packages/server/src/server/agent/providers/pi/transcript.ts:17-73
 * and metrics.ts:41, 82-97. In an unclear case its turn-metrics.ts:226-231 claims nothing either.
 */
const START = Date.parse(TIMESTAMP);
const row = (role: string, id: string, ms: number, fields: JsonObject = {}): JsonObject =>
  ({ type: "message", id, parentId: null, timestamp: new Date(START + ms).toISOString(), message: { role, content: [], timestamp: START + ms, ...fields } });
const user = (id: string, ms: number, fields: JsonObject = {}) => row("user", id, ms, fields);
const reply = (id: string, ms: number, stopReason?: string, fields: JsonObject = {}) =>
  row("assistant", id, ms, { provider: "anthropic", model: "m", usage: usage(), ...(stopReason ? { stopReason } : {}), ...fields });

/** [id, start, end, outcome, model] of each turn, as last reported. */
function turnsOf(records: JsonObject[], agent = MAIN_AGENT) {
  const since = (ms: number | null) => (ms === null ? null : ms - START);
  const last = new Map(read(records, agent).turns.map((turn) => [turn.id, turn]));
  return [...last.values()].map(({ id, startedAt, endedAt, outcome, model }) => [id, since(startedAt), since(endedAt), outcome, model]);
}

test("a turn goes from its prompt to the reply that ends it", () => {
  assert.deepEqual(turnsOf([
    user("p", 0), reply("a", 100, "toolUse"), row("toolResult", "r", 200, { toolCallId: "c" }), reply("b", 300, "stop"),
    user("q", 9_000), reply("c", 9_100, "aborted"),
    user("s", 10_000), reply("d", 10_100, "length"),
  ]), [["p", 0, 300, "completed", "m"], ["q", 9_000, 9_100, "canceled", "m"], ["s", 10_000, 10_100, null, "m"]]);
  assert.deepEqual(turnsOf([user("p", 0), reply("a", 100, "toolUse")]), [["p", 0, null, null, "m"]]);
  assert.deepEqual(turnsOf([user("p", 0), reply("a", 100, "stop")], "subagent"), []);
});

test("a reply without a stop reason or a time leaves the end empty", () => {
  assert.deepEqual(turnsOf([user("p", 0), reply("a", 100)]), [["p", 0, null, null, "m"]]);
  assert.deepEqual(turnsOf([user("p", 0), { ...reply("a", 100, "stop"), timestamp: null }]), [["p", 0, null, "completed", "m"]]);
});

test("a retry after an error belongs to the same turn", () => {
  assert.deepEqual(turnsOf([user("p", 0), reply("a", 100, "error")]), [["p", 0, 100, "failed", "m"]]);
  assert.deepEqual(turnsOf([user("p", 0), reply("a", 100, "error"), reply("b", 500, "stop")]), [["p", 0, 500, "completed", "m"]]);
});

test("a steer and a reminder go on with the turn, and a prompt of the harness starts one after its end", () => {
  const working = [user("p", 0), reply("a", 100, "toolUse")];
  for (const added of [user("s", 200, { steering: true }), user("s", 200, { synthetic: true }), row("developer", "s", 200, { synthetic: true })]) {
    assert.deepEqual(turnsOf([...working, added, reply("b", 300, "stop")]), [["p", 0, 300, "completed", "m"]]);
  }
  const ended = [user("p", 0), reply("a", 100, "stop")];
  assert.deepEqual(turnsOf([...ended, row("developer", "s", 200), reply("b", 300, "stop")]), [["p", 0, 300, "completed", "m"]]);
  assert.deepEqual(turnsOf([...ended, row("developer", "s", 5_000, { synthetic: true }), reply("b", 5_300, "stop")]), [
    ["p", 0, 100, "completed", "m"], ["s", 5_000, 5_300, "completed", "m"],
  ]);
});

test("a turn whose start is not certain has none", () => {
  const working = [user("p", 0), reply("a", 100, "toolUse")];
  // A steer without its mark, or a new prompt after a stop: the transcript does not say.
  assert.deepEqual(turnsOf([...working, user("q", 200), user("r", 210), reply("b", 300, "stop")]), [
    ["p", 0, null, null, "m"], ["r", null, 300, "completed", "m"],
  ]);
  // Something other than a prompt made the model answer again.
  assert.deepEqual(turnsOf([user("p", 0), reply("a", 100, "stop"), reply("b", 9_000, "stop")]), [
    ["p", 0, 100, "completed", "m"], ["b", null, 9_000, "completed", "m"],
  ]);
});

test("the reply that is written after a crash gives the turn no end", () => {
  const recovery = reply("x", 7_200_000, "aborted", { errorMessage: "Previous OMP process exited before completing the turn." });
  assert.deepEqual(turnsOf([user("p", 0), reply("a", 100, "toolUse"), recovery]), [["p", 0, null, "canceled", "m"]]);
});
