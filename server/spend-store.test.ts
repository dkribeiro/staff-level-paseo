import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Worker } from "node:worker_threads";

import { SpendStore, type Use } from "./spend-store.ts";
import type { CallOutcome, ToolCall, TranscriptKind, UsageEntry } from "./transcripts.ts";

async function withStore(work: (store: SpendStore, dbPath: string) => void | Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "staff-level-paseo-"));
  const dbPath = join(directory, "spend.db");
  await work(new SpendStore(dbPath), dbPath);
  await rm(directory, { recursive: true });
}

function eventsIn(dbPath: string): string[] {
  const db = new DatabaseSync(dbPath);
  const rows = db.prepare("SELECT detail FROM events ORDER BY rowid").all() as Array<{ detail: string }>;
  db.close();
  return rows.map((row) => row.detail);
}

function saveFile(store: SpendStore, path: string, kind: TranscriptKind): void {
  store.saveFile({
    path,
    kind,
    sessionId: "session",
    agent: "main",
    cwd: "/workspace",
    size: 0,
    mtimeMs: 0,
    offset: 0,
    parser: { model: "", lastTotal: 0 },
  });
}

function entry(vendor: string, recordedCostUsd: number | null): UsageEntry {
  return {
    day: "1970-01-01",
    at: 100,
    vendor,
    model: "model",
    skill: "(none)",
    agent: "main",
    tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
    recordedCostUsd,
  };
}

test("counts each call once", () => withStore((store) => {
  saveFile(store, "transcript", "claude");
  store.recordCall("transcript", "claude", { ...NO_CALL, id: "1", at: 100, command: "git status" });
  store.recordCall("transcript", "claude", { ...NO_CALL, id: "2", at: 200, command: "git status" });
  store.recordCall("transcript", "claude", { ...NO_CALL, id: "2", at: 200, command: "git status" });
  store.recordCall("transcript", "claude", { ...NO_CALL, id: "3", at: 300, command: "rg x" });

  const names = (kind: Use["kind"]) => store.uses(200).filter((use) => use.kind === kind).map((use) => use.name).sort();
  assert.deepEqual(names("tool"), ["Bash", "Bash"]);
  assert.deepEqual(names("command"), ["git", "rg"]);
  store.close();
}));

test("a call whose command cannot be understood still counts, without its command", (t) => withStore((store) => {
  const logged = t.mock.method(console, "error", () => {});
  const strange = { length: 3, slice: () => { throw new RangeError("Maximum call stack size exceeded"); } } as unknown as string;
  saveFile(store, "transcript", "claude");
  store.recordCall("transcript", "claude", { ...NO_CALL, id: "1", at: 100, command: strange });
  store.recordCall("transcript", "claude", { ...NO_CALL, id: "2", at: 200, command: "git status" });

  assert.deepEqual(store.uses(0).map(({ kind, name }) => [kind, name]).sort(), [
    ["command", "(unclassified)"], ["command", "git"], ["line", "git status"], ["tool", "Bash"], ["tool", "Bash"],
  ]);
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /cannot understand a command/);
  store.close();
}));

test("usage rows keep vendor and recorded cost", () => withStore((store) => {
  saveFile(store, "transcript", "opencode");
  store.recordUsage("transcript", entry("a", 0.25), "1");
  store.recordUsage("transcript", entry("b", null), "2");

  const rows = store.usageAfter(0).sort((a, b) => a.vendor.localeCompare(b.vendor));
  assert.deepEqual(rows.map((row) => [row.vendor, row.recordedCostUsd]), [["a", 0.25], ["b", null]]);
  store.close();
}));

test("calls without a recorded cost stay apart from calls with one", () => withStore((store) => {
  saveFile(store, "transcript", "opencode");
  store.recordUsage("transcript", entry("a", 0.25), "1");
  store.recordUsage("transcript", entry("a", null), "2");
  store.recordUsage("transcript", entry("a", 0.5), "3");
  store.recordUsage("transcript", entry("a", 0), "4");

  const rows = store.usageAfter(0).sort((a, b) => b.calls - a.calls || (a.recordedCostUsd ?? 0) - (b.recordedCostUsd ?? 0));
  assert.deepEqual(rows.map((row) => [row.recordedCostUsd, row.calls]), [[0, 2], [0.75, 2]]);
  store.close();
}));

test("a fuller copy of a message replaces its recorded cost", () => withStore((store) => {
  saveFile(store, "transcript", "opencode");
  store.recordUsage("transcript", entry("a", 0.25), "1");
  store.recordUsage("transcript", {
    ...entry("a", 0.5),
    tokens: { input: 1, output: 9, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
  }, "1");

  assert.deepEqual(store.usageAfter(0).map((row) => row.recordedCostUsd), [0.5]);
  store.close();
}));

test("opening waits for another connection's lock", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "staff-level-paseo-"));
  t.after(() => rm(directory, { recursive: true }));
  const path = join(directory, "spend.db");
  const holder = new Worker(`
    const { DatabaseSync } = require("node:sqlite");
    const { parentPort, workerData } = require("node:worker_threads");
    const db = new DatabaseSync(workerData);
    db.exec("BEGIN EXCLUSIVE; CREATE TABLE other (id INTEGER)");
    parentPort.postMessage("locked");
    setTimeout(() => { db.exec("COMMIT"); db.close(); }, 200);
  `, { eval: true, workerData: path });
  await new Promise((resolve) => holder.once("message", resolve));
  const store = new SpendStore(path);
  assert.equal(store.fileCount(), 0);
  store.close();
  await holder.terminate();
});

test("an event recorded during a scan stays when the scan fails, and when the database closes", () => withStore(async (store, dbPath) => {
  const failing = store.transaction(async () => {
    saveFile(store, "half-read", "claude");
    store.recordEvent("limit_stop", "a", "claude", "first");
    throw new Error("read failed");
  });
  store.recordEvent("resume", "a", "claude", "second");
  await assert.rejects(failing, /read failed/);
  assert.equal(store.fileCount(), 0);
  assert.deepEqual(eventsIn(dbPath), ["first", "second"]);

  await store.transaction(async () => store.recordEvent("resume", "a", "claude", "third"));
  assert.deepEqual(eventsIn(dbPath), ["first", "second", "third"]);

  let goOn = () => {};
  const closed = store.transaction(() => new Promise<void>((resolve) => { goOn = resolve; }));
  store.recordEvent("resume", "a", "claude", "fourth");
  store.close();
  goOn();
  await assert.rejects(closed);
  assert.deepEqual(eventsIn(dbPath), ["first", "second", "third", "fourth"]);
}));

test("an event that finds the database locked is written with the next one", () => withStore((first, dbPath) => {
  first.close();
  const store = new SpendStore(dbPath, 1);
  const other = new DatabaseSync(dbPath);
  other.exec("BEGIN IMMEDIATE");
  assert.throws(() => store.recordEvent("resume", null, null, "first"), /locked/);
  other.exec("ROLLBACK");
  other.close();
  store.recordEvent("resume", null, null, "second");
  assert.deepEqual(eventsIn(dbPath), ["first", "second"]);
  store.close();
}));

test("a schema upgrade keeps events", () => withStore((store, dbPath) => {
  store.recordEvent("resume", null, null, "");
  store.close();
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA user_version = 9");
  db.close();

  const reopened = new SpendStore(dbPath);
  assert.deepEqual(reopened.pacingByDay("").map((day) => day.events), [{ resume: 1 }]);
  reopened.close();
}));

test("transcript files are those a harness can delete", () => withStore((store) => {
  for (const kind of ["claude", "opencode", "sidecar"] as const) saveFile(store, `${kind}-file`, kind);

  assert.deepEqual(store.transcriptFiles(), [{ path: "claude-file", kind: "claude", sessionId: "session" }]);
  assert.deepEqual(store.paths().sort(), ["claude-file", "opencode-file", "sidecar-file"]);
  store.close();
}));

test("a moved file takes its rows along", () => withStore((store) => {
  saveFile(store, "old", "codex");
  store.recordCall("old", "codex", NO_CALL);
  store.recordUsage("old", entry("a", null), "1");
  store.move("old", "new");
  assert.deepEqual([store.paths(), store.usageAfter(0).length, usesOf(store, "tool").length], [["new"], 1, 1]);
  store.close();
}));

test("finds an entry of the same kind under another path only", () => withStore((store) => {
  saveFile(store, "first", "pi");
  store.recordUsage("first", entry("a", null), "message");

  assert.equal(store.hasEntryElsewhere("pi", "message", 100, "second"), true);
  assert.equal(store.hasEntryElsewhere("pi", "message", 100, "first"), false);
  assert.equal(store.hasEntryElsewhere("omp", "message", 100, "second"), false);
  assert.equal(store.hasEntryElsewhere("pi", "message", 101, "second"), false);
  assert.equal(store.hasEntryElsewhere("pi", "other", 100, "second"), false);
  store.close();
}));

const NO_CALL: ToolCall = { id: "c", at: 1_000, tool: "Bash", command: null, skill: null, subagent: null };
const NO_OUTCOME: CallOutcome = { id: "c", endedAt: null, durationMs: null, failed: null };

function usesOf(store: SpendStore, kind: Use["kind"]) {
  return store.uses(0).filter((use) => use.kind === kind).map(({ name, durationMs, failed }) => [name, durationMs, failed]);
}

test("a call keeps its masked command line, and its duration and outcome when they are known", () => withStore((store) => {
  saveFile(store, "transcript", "claude");
  store.recordCall("transcript", "claude", { ...NO_CALL, command: "git push https://me:pw@x.dev" });
  assert.deepEqual(usesOf(store, "line"), [["git push https://***@x.dev", null, null]]);

  store.recordOutcome("transcript", { ...NO_OUTCOME, endedAt: 3_500, failed: true });
  store.recordOutcome("transcript", { ...NO_OUTCOME, endedAt: 9_000, failed: false });
  for (const [kind, name] of [["line", "git push https://***@x.dev"], ["tool", "Bash"], ["command", "git"]] as const) {
    assert.deepEqual(usesOf(store, kind), [[name, 2_500, true]]);
  }
  store.close();
}));

test("the harness's own measure outranks the time between two records, and an impossible time is none", () => withStore((store) => {
  saveFile(store, "transcript", "claude");
  for (const id of ["measured", "backwards"]) store.recordCall("transcript", "claude", { ...NO_CALL, id });
  store.recordOutcome("transcript", { ...NO_OUTCOME, id: "measured", endedAt: 9_000, durationMs: 40 });
  store.recordOutcome("transcript", { ...NO_OUTCOME, id: "backwards", endedAt: 10 });
  assert.deepEqual(usesOf(store, "tool").map(([, duration]) => duration).sort(), [40, null]);
  store.close();
}));

test("a program in a chain does not get the chain's duration and outcome", () => withStore((store) => {
  saveFile(store, "transcript", "claude");
  store.recordCall("transcript", "claude", { ...NO_CALL, command: "git log | head" });
  store.recordOutcome("transcript", { ...NO_OUTCOME, endedAt: 2_000, failed: true });
  assert.deepEqual(usesOf(store, "command"), [["git", null, null], ["head", null, null]]);
  assert.deepEqual(usesOf(store, "tool"), [["Bash", 1_000, true]]);
  store.close();
}));

test("a call that is read again leaves no names of the earlier reading", () => withStore((store, dbPath) => {
  saveFile(store, "s", "codex");
  store.close();
  const db = new DatabaseSync(dbPath);
  db.exec(`INSERT INTO tools VALUES ('s', 1, 'exec_command', 'c', NULL), ('s', 1, 'old', 'c:1', NULL), ('s', 1, 'read', 'c2', NULL);
    INSERT INTO bash_commands VALUES ('s', 1, 'uv', 'c:0', NULL), ('s', 1, 'ls', 'c2:0', NULL)`);
  db.close();
  const again = new SpendStore(dbPath);
  again.recordCall("s", "codex", { ...NO_CALL, id: "c", at: 1, tool: "exec_command", command: "uv run _tools/x.py" });
  assert.deepEqual(usesOf(again, "tool").map(([name]) => name).sort(), ["read", "x.py"]);
  assert.deepEqual(usesOf(again, "command").map(([name]) => name), ["ls"]);
  again.close();
}));

test("skills and subagents are uses, and a result can name the subagent's real model", () => withStore((store) => {
  saveFile(store, "transcript", "claude");
  store.recordCall("transcript", "claude", { ...NO_CALL, id: "s", tool: null, skill: "x:y" });
  store.recordCall("transcript", "claude", { ...NO_CALL, id: "a", tool: "Agent", subagent: { type: "Explore", model: "haiku" } });
  store.recordOutcome("transcript", { ...NO_OUTCOME, id: "a", subagent: { type: null, model: "claude-haiku-4-5" } });
  assert.deepEqual(usesOf(store, "skill"), [["x:y", null, null]]);
  assert.deepEqual(store.uses(0).filter((use) => use.kind === "subagent").map(({ name, model }) => [name, model]), [["Explore", "claude-haiku-4-5"]]);
  assert.deepEqual(usesOf(store, "tool"), [["Agent", null, null]]);
  store.close();
}));

test("a turn is one row from its start to its end", () => withStore((store) => {
  saveFile(store, "transcript", "codex");
  const turn = { id: "t", startedAt: 1_000, endedAt: null, durationMs: null, outcome: null, model: "gpt-5" };
  store.recordTurn("transcript", turn);
  assert.deepEqual(store.turnsAfter(0).map((row) => [row.at, row.durationMs, row.outcome]), [[1_000, null, null]]);
  store.recordTurn("transcript", { ...turn, endedAt: 4_000, outcome: "completed" });
  assert.deepEqual(store.turnsAfter(0).map((row) => [row.at, row.durationMs, row.outcome]), [[1_000, 3_000, "completed"]]);
  store.close();
}));

test("the last end of a turn says how it ended, also when it does not say", () => withStore((store) => {
  saveFile(store, "transcript", "claude");
  const turn = { id: "t", startedAt: 1_000, endedAt: 2_000, durationMs: null, outcome: "completed" as const, model: "m" };
  const outcome = () => store.turnsAfter(0)[0]?.outcome;
  store.recordTurn("transcript", turn);
  store.recordTurn("transcript", { ...turn, endedAt: null, outcome: null });
  assert.equal(outcome(), "completed");
  store.recordTurn("transcript", { ...turn, endedAt: 3_000, outcome: null });
  assert.equal(outcome(), null);
  store.close();
}));

test("a turn without a known start never gets a duration", () => withStore((store) => {
  saveFile(store, "transcript", "pi");
  const turn = { id: "t", startedAt: null, endedAt: 4_000, durationMs: null, outcome: null, model: null };
  store.recordTurn("transcript", turn);
  store.recordTurn("transcript", { ...turn, endedAt: 9_000, outcome: "completed" });
  assert.deepEqual(store.turnsAfter(0).map((row) => [row.at, row.durationMs, row.outcome]), [[4_000, null, "completed"]]);
  store.close();
}));

test("a mention is found as it is written, with its first and last time", () => withStore((store) => {
  saveFile(store, "transcript", "claude");
  const run = (id: string, at: number, command: string) => store.recordCall("transcript", "claude", { ...NO_CALL, id, at, command });
  run("1", 100, "uv run _tools/a_b.py");
  run("2", 300, "cd _tools && timeout 60 ./a_b.py");
  run("3", 200, "for f in 1 2; do _tools/a_b.py $f; done");
  run("4", 400, "echo 100% _tools/aXb.py");
  assert.deepEqual(["a_b.py", "0% _", "a%b", "A_B.py"].map((text) => store.mention(text)), [
    { firstAt: 100, lastAt: 300 }, { firstAt: 400, lastAt: 400 }, null, null,
  ]);
  store.close();
}));

/** The tables as version 10 of the plugin's database made them. */
function versionTen(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE files (path TEXT PRIMARY KEY, kind TEXT NOT NULL, session_id TEXT NOT NULL, agent TEXT NOT NULL,
      cwd TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms REAL NOT NULL, offset INTEGER NOT NULL,
      model TEXT NOT NULL, last_total INTEGER NOT NULL);
    CREATE TABLE messages (path TEXT NOT NULL, message_id TEXT NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL,
      vendor TEXT NOT NULL, model TEXT NOT NULL, skill TEXT NOT NULL, agent TEXT NOT NULL, input INTEGER NOT NULL,
      output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write_5m INTEGER NOT NULL,
      cache_write_1h INTEGER NOT NULL, recorded_cost REAL, PRIMARY KEY (path, message_id)) WITHOUT ROWID;
    CREATE TABLE tools (path TEXT NOT NULL, at INTEGER NOT NULL, tool TEXT NOT NULL, tool_id TEXT NOT NULL,
      PRIMARY KEY (path, tool_id)) WITHOUT ROWID;
    CREATE TABLE bash_commands (path TEXT NOT NULL, at INTEGER NOT NULL, command TEXT NOT NULL, command_id TEXT NOT NULL,
      PRIMARY KEY (path, command_id)) WITHOUT ROWID;
    CREATE TABLE compactions (path TEXT NOT NULL, at INTEGER NOT NULL, trigger TEXT NOT NULL, pre_tokens INTEGER NOT NULL,
      PRIMARY KEY (path, at)) WITHOUT ROWID;
    CREATE TABLE events (at INTEGER NOT NULL, kind TEXT NOT NULL, agent_id TEXT, provider TEXT, detail TEXT NOT NULL);
    INSERT INTO files VALUES ('gone.jsonl', 'claude', 'session', 'main', '/w', 90, 5, 90, 'claude', 0);
    INSERT INTO messages VALUES ('gone.jsonl', 'm', '1970-01-01', 100, '', 'model', 'old-skill', 'main', 1, 2, 0, 0, 0, NULL);
    INSERT INTO tools VALUES ('gone.jsonl', 100, 'Bash', 'c:0');
    INSERT INTO bash_commands VALUES ('gone.jsonl', 100, 'git', 'c:0');
    INSERT INTO compactions VALUES ('gone.jsonl', 100, 'auto', 5);
    INSERT INTO events VALUES (100, 'resume', NULL, NULL, '');
    PRAGMA user_version = 10;
  `);
  return db;
}

test("an upgrade from version 10 keeps every row, and marks each file to be read again", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "staff-level-paseo-"));
  t.after(() => rm(directory, { recursive: true }));
  const path = join(directory, "spend.db");
  versionTen(path).close();

  for (const opening of ["first", "second"]) {
    const store = new SpendStore(path);
    assert.deepEqual(store.usageAfter(0).map((row) => [row.skill, row.tokens.output]), [["old-skill", 2]], opening);
    assert.deepEqual(usesOf(store, "tool"), [["Bash", null, null]]);
    assert.deepEqual(usesOf(store, "command"), [["git", null, null]]);
    assert.deepEqual(store.pacingByDay("").map((day) => [day.autoCompactions, day.events]), [[1, { resume: 1 }]]);
    assert.equal(store.commandLinesSince(), null);
    assert.deepEqual([store.file("gone.jsonl")?.offset, store.file("gone.jsonl")?.readBefore], [0, 90]);
    store.close();
  }
});

test("an upgrade from version 10 keeps no name that is a piece of a command line", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "staff-level-paseo-"));
  t.after(() => rm(directory, { recursive: true }));
  const path = join(directory, "spend.db");
  const old = versionTen(path);
  old.exec(`INSERT INTO bash_commands VALUES ('gone.jsonl', 100, 'API_KEY=hunter2', 'c:1'), ('gone.jsonl', 100, 'hunter2 -u me', 'c:3'), ('gone.jsonl', 100, 'ghp_${"a1B2".repeat(9)}', 'c:2')`);
  old.close();
  const store = new SpendStore(path);
  assert.deepEqual(usesOf(store, "command").map(([name]) => name).sort(), ["(unclassified)", "(unclassified)", "(unclassified)", "git"]);
  store.close();
});

test("command lines are whole after the last use of a transcript that was gone at the upgrade", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "staff-level-paseo-"));
  t.after(() => rm(directory, { recursive: true }));
  versionTen(join(directory, "spend.db")).close();
  const store = new SpendStore(join(directory, "spend.db"));
  saveFile(store, "there", "claude");
  store.recordCall("there", "claude", { ...NO_CALL, id: "1", at: 50, command: "ls" });
  store.recordCall("there", "claude", { ...NO_CALL, id: "2", at: 900, command: "ls" });
  assert.equal(store.commandLinesSince(), 101);
  store.close();
  withStore((fresh) => {
    assert.equal(fresh.commandLinesSince(), null);
    saveFile(fresh, "there", "claude");
    fresh.recordCall("there", "claude", { ...NO_CALL, id: "1", at: 50, command: "ls" });
    assert.equal(fresh.commandLinesSince(), 50);
    fresh.close();
  });
});

test("a failed upgrade leaves version 10 as it was", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "staff-level-paseo-"));
  t.after(() => rm(directory, { recursive: true }));
  const path = join(directory, "spend.db");
  const old = versionTen(path);
  old.exec("CREATE TABLE turns (other TEXT)");
  assert.throws(() => new SpendStore(path), /already exists/);
  assert.equal((old.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 10);
  assert.equal((old.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('tools')").get() as { n: number }).n, 4);
  old.close();
});

test("a database from a later version is used as it is", () => withStore((store, dbPath) => {
  saveFile(store, "transcript", "claude");
  store.close();
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA user_version = 99");
  db.close();
  const reopened = new SpendStore(dbPath);
  assert.deepEqual(reopened.paths(), ["transcript"]);
  reopened.close();
}));

/** A transcript with a row in the first tables and in one near the last, where the change is made to fail. */
function recordedFile(store: SpendStore, dbPath: string, path: string, how: "ABORT" | "ROLLBACK" = "ABORT"): void {
  saveFile(store, path, "claude");
  store.recordUsage(path, entry("anthropic", null), "m");
  store.recordTurn(path, { id: "t", startedAt: 1, endedAt: 2, durationMs: 1, outcome: "completed", model: "model" });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TRIGGER no_delete BEFORE DELETE ON turns BEGIN SELECT RAISE(${how}, 'broken'); END;
    CREATE TRIGGER no_update BEFORE UPDATE ON turns BEGIN SELECT RAISE(${how}, 'broken'); END;
  `);
  db.close();
}

function pathsIn(dbPath: string): string[] {
  const db = new DatabaseSync(dbPath);
  const found = ["files", "messages", "turns"].flatMap((table) =>
    (db.prepare(`SELECT path FROM ${table}`).all() as Array<{ path: string }>).map(({ path }) => `${table}:${path}`));
  db.close();
  return found;
}

const WHOLE = ["files:a", "messages:a", "turns:a"];

test("a move or a removal that fails in the middle changes nothing", () => withStore((store, dbPath) => {
  recordedFile(store, dbPath, "a");

  assert.throws(() => store.move("a", "b"), /broken/);
  assert.deepEqual(pathsIn(dbPath), WHOLE);
  assert.throws(() => store.forget("a"), /broken/);
  assert.deepEqual(pathsIn(dbPath), WHOLE);
  store.close();
}));

test("inside an open transaction, one that fails takes back only its own changes", () => withStore(async (store, dbPath) => {
  recordedFile(store, dbPath, "a");

  await store.transaction(async () => {
    saveFile(store, "other", "claude");
    assert.throws(() => store.move("a", "b"), /broken/);
    assert.throws(() => store.forget("a"), /broken/);
  });

  assert.deepEqual(pathsIn(dbPath).sort(), ["files:a", "files:other", "messages:a", "turns:a"]);
  store.close();
}));

test("a removal inside a transaction that is taken back is taken back with it", () => withStore(async (store, dbPath) => {
  saveFile(store, "a", "claude");

  await assert.rejects(store.transaction(async () => {
    store.forget("a");
    throw new Error("later");
  }), /later/);

  assert.deepEqual(pathsIn(dbPath), ["files:a"]);
  store.close();
}));

// On a full disk or an I/O error SQLite can end the whole transaction by itself. RAISE(ROLLBACK) does the same.
test("the first error is the one that is thrown when SQLite has ended the transaction", () => withStore((store, dbPath) => {
  recordedFile(store, dbPath, "a", "ROLLBACK");

  assert.throws(() => store.move("a", "b"), /broken/);
  assert.throws(() => store.forget("a"), /broken/);
  assert.deepEqual(pathsIn(dbPath), WHOLE);
  store.close();
}));

test("so it is inside an open transaction, and the next one works", () => withStore(async (store, dbPath) => {
  recordedFile(store, dbPath, "a", "ROLLBACK");

  for (const change of [() => store.move("a", "b"), () => store.forget("a")]) {
    await assert.rejects(store.transaction(async () => {
      saveFile(store, "other", "claude");
      change();
    }), /broken/);
  }
  assert.deepEqual(pathsIn(dbPath), WHOLE);
  await store.transaction(async () => saveFile(store, "other", "claude"));

  assert.ok(pathsIn(dbPath).includes("files:other"));
  store.close();
}));

test("so it is for a write of the transaction itself", () => withStore(async (store, dbPath) => {
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TRIGGER no_insert BEFORE INSERT ON turns BEGIN SELECT RAISE(ROLLBACK, 'broken'); END");
  db.close();

  await assert.rejects(store.transaction(async () => {
    saveFile(store, "a", "claude");
    store.recordTurn("a", { id: "t", startedAt: 1, endedAt: 2, durationMs: 1, outcome: "completed", model: "model" });
  }), /broken/);

  assert.deepEqual(pathsIn(dbPath), []);
  store.close();
}));

test("so it is for an upgrade", () => withStore((store, dbPath) => {
  store.close();
  const db = new DatabaseSync(dbPath);
  db.exec(`
    DROP TABLE calls; DROP TABLE turns; ALTER TABLE tools DROP COLUMN call_id; ALTER TABLE bash_commands DROP COLUMN call_id;
    ALTER TABLE files DROP COLUMN turn;
    PRAGMA user_version = 10;
    INSERT INTO files VALUES ('a', 'claude', 's', 'main', '/workspace', 1, 1, 1, '', 0);
    CREATE TRIGGER no_update BEFORE UPDATE ON files BEGIN SELECT RAISE(ROLLBACK, 'broken'); END;
  `);
  db.close();

  assert.throws(() => new SpendStore(dbPath), /broken/);
}));
