import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { OpenCodeSpend, openCodeDbPath } from "./opencode-spend.ts";
import { SpendStore } from "./spend-store.ts";

const CREATED = Date.parse("2026-12-24T23:59:00.000Z");

async function temporaryDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "staff-level-paseo-"));
  t.after(() => rm(directory, { recursive: true }));
  return directory;
}

function reply(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agent: "build",
    content: [],
    finish: "stop",
    model: { id: "kimi-k3.1-pro", providerID: "opencode-go", variant: "default" },
    time: { created: CREATED, completed: CREATED + 1000 },
    tokens: { input: 10, output: 5, reasoning: 7, cache: { read: 3, write: 2 } },
    cost: 0.25,
    ...overrides,
  };
}

async function fixture(t: TestContext) {
  const directory = await temporaryDirectory(t);
  const dbPath = join(directory, "opencode.db");
  const source = new DatabaseSync(dbPath);
  source.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, agent TEXT, time_updated INTEGER);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER,
      time_updated INTEGER, data TEXT);
  `);
  const store = new SpendStore(join(directory, "spend.db"));
  t.after(() => {
    store.close();
    source.close();
  });
  const session = (id: string, parentId: string | null = null, agent = "build"): void => {
    source.prepare("INSERT INTO session_v2 VALUES (?, ?, '/workspace', ?, 0)").run(id, parentId, agent);
  };
  const message = (id: string, sessionId: string, data: unknown, updated = 1, type = "assistant"): void => {
    source.prepare("INSERT OR REPLACE INTO session_message VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, sessionId, type, CREATED, updated, typeof data === "string" ? data : JSON.stringify(data));
  };
  return { source, store, session, message, reader: new OpenCodeSpend(dbPath) };
}

test("finds the database under XDG_DATA_HOME or the home directory", () => {
  assert.equal(openCodeDbPath({ XDG_DATA_HOME: "/data" }, "/home/me"), "/data/opencode/opencode.db");
  assert.equal(openCodeDbPath({ XDG_DATA_HOME: "/data", OPENCODE_DB: "other.db" }, "/home/me"), "/data/opencode/other.db");
  assert.equal(openCodeDbPath({ OPENCODE_DB: "/x/my.db" }, "/home/me"), "/x/my.db");
  assert.equal(openCodeDbPath({}, "/home/me"), "/home/me/.local/share/opencode/opencode.db");
  assert.equal(openCodeDbPath({ XDG_DATA_HOME: "" }, "/home/me"), "/home/me/.local/share/opencode/opencode.db");
});

test("a database that cannot be looked at is not a missing one", async (t) => {
  const { store } = await fixture(t);
  const directory = await temporaryDirectory(t);
  await writeFile(join(directory, "file"), "");

  // A stat through a file fails, though not because nothing is there.
  await assert.rejects(new OpenCodeSpend(join(directory, "file", "opencode.db")).scan(store), { code: "ENOTDIR" });
  assert.equal((await new OpenCodeSpend(join(directory, "none.db")).scan(store)).status, "missing");
});

test("counts reasoning as output", async (t) => {
  const { store, session, message, reader } = await fixture(t);
  session("root");
  message("m1", "root", reply());

  assert.deepEqual(await reader.scan(store), { status: "ok", sessions: 1, changed: 1, calls: 1, failed: 0 });

  assert.deepEqual(store.usageAfter(0), [{
    sessionId: "root",
    kind: "opencode",
    cwd: "/workspace",
    vendor: "opencode-go",
    model: "kimi-k3.1-pro",
    skill: "(none)",
    agent: "main",
    tokens: { input: 10, output: 12, cacheRead: 3, cacheWrite5m: 2, cacheWrite1h: 0 },
    recordedCostUsd: 0.25,
    calls: 1,
  }]);
  assert.deepEqual(store.paths(), ["opencode:root"]);
  assert.equal(store.latestCall(["root"]), CREATED);
  assert.equal(store.pacingByDay("")[0]?.day, "2026-12-24");
});

test("a reply without a numeric cost has no recorded cost", async (t) => {
  const { store, session, message, reader } = await fixture(t);
  session("root");
  message("m1", "root", reply({ cost: undefined }));

  await reader.scan(store);

  assert.equal(store.usageAfter(0)[0]?.recordedCostUsd, null);
});

test("skips replies without tokens and unreadable JSON", async (t) => {
  const { store, session, message, reader } = await fixture(t);
  session("root");
  message("good", "root", reply());
  message("failed", "root", reply({ tokens: undefined, cost: undefined, error: { type: "unknown" } }));
  message("broken", "root", "{");
  message("user", "root", reply(), 1, "user");

  assert.deepEqual(await reader.scan(store), { status: "ok", sessions: 1, changed: 1, calls: 1, failed: 0 });
  assert.equal(store.usageAfter(0)[0]?.calls, 1);
});

test("updates an unfinished reply instead of counting it twice", async (t) => {
  const { store, session, message, reader } = await fixture(t);
  session("root");
  message("m1", "root", reply(), 1);
  await reader.scan(store);

  message("m1", "root", reply({ tokens: { input: 20, output: 30, reasoning: 0, cache: { read: 3, write: 2 } } }), 2);
  assert.deepEqual(await reader.scan(store), { status: "ok", sessions: 1, changed: 1, calls: 1, failed: 0 });

  const [row] = store.usageAfter(0);
  assert.equal(row?.calls, 1);
  assert.deepEqual(row?.tokens, { input: 20, output: 30, cacheRead: 3, cacheWrite5m: 2, cacheWrite1h: 0 });
});

test("an unchanged session is not read again", async (t) => {
  const { store, session, message, reader } = await fixture(t);
  session("root");
  message("m1", "root", reply(), 5);
  await reader.scan(store);
  message("later-user-turn", "root", {}, 9, "user");

  assert.deepEqual(await reader.scan(store), { status: "ok", sessions: 1, changed: 0, calls: 0, failed: 0 });
});

test("counts a subagent under its root session", async (t) => {
  const { store, session, message, reader } = await fixture(t);
  session("root");
  session("child", "root", "explore");
  session("grandchild", "child", "general");
  for (const id of ["root", "child", "grandchild"]) message(`m-${id}`, id, reply());

  await reader.scan(store);

  assert.deepEqual(store.usageAfter(0).map((row) => [row.sessionId, row.agent]).sort(), [
    ["root", "explore"],
    ["root", "general"],
    ["root", "main"],
  ].sort());
  assert.deepEqual(store.paths().sort(), ["opencode:child", "opencode:grandchild", "opencode:root"]);
});

test("stops at a missing parent and at a parent cycle", async (t) => {
  const { store, session, message, reader } = await fixture(t);
  session("orphan", "deleted", "explore");
  session("orphan-child", "orphan", "general");
  session("a", "b");
  session("b", "a");
  for (const id of ["orphan", "orphan-child", "a"]) message(`m-${id}`, id, reply());

  assert.equal((await reader.scan(store)).status, "ok");

  assert.deepEqual(store.sessionPaths("orphan").map((entry) => entry.path).sort(), [
    "opencode:orphan",
    "opencode:orphan-child",
  ]);
  assert.deepEqual(store.sessionPaths("b").map((entry) => entry.path), ["opencode:a"]);
});

test("refresh reads one session and its subagents", async (t) => {
  const { store, session, message, reader } = await fixture(t);
  session("root");
  session("child", "root", "explore");
  session("other");
  for (const id of ["root", "child", "other"]) message(`m-${id}`, id, reply());

  await reader.refresh(store, "root");

  assert.deepEqual(store.paths().sort(), ["opencode:child", "opencode:root"]);
});

test("reports a missing database", async (t) => {
  const directory = await temporaryDirectory(t);
  const store = new SpendStore(join(directory, "spend.db"));
  t.after(() => store.close());
  const reader = new OpenCodeSpend(join(directory, "opencode.db"));

  assert.deepEqual(await reader.scan(store), { status: "missing", sessions: 0, changed: 0, calls: 0, failed: 0 });
  await reader.refresh(store, "root");
});

test("reports an unsupported database", async (t) => {
  const directory = await temporaryDirectory(t);
  const store = new SpendStore(join(directory, "spend.db"));
  t.after(() => store.close());
  const withoutMessages = join(directory, "old.db");
  const source = new DatabaseSync(withoutMessages);
  source.exec("CREATE TABLE session_v2 (id TEXT, parent_id TEXT, directory TEXT, agent TEXT, time_updated INTEGER)");
  source.close();
  const notADatabase = join(directory, "text.db");
  await writeFile(notADatabase, "not a database ".repeat(100));

  for (const path of [withoutMessages, notADatabase]) {
    assert.equal((await new OpenCodeSpend(path).scan(store)).status, "unsupported");
  }
});

test("reports a locked database and keeps earlier rows", async (t) => {
  const { source, store, session, message, reader } = await fixture(t);
  session("root");
  message("m1", "root", reply());
  await reader.scan(store);
  source.exec("BEGIN EXCLUSIVE");

  assert.deepEqual(await reader.scan(store), { status: "busy", sessions: 0, changed: 0, calls: 0, failed: 0 });
  await reader.refresh(store, "root");
  assert.equal(store.usageAfter(0)[0]?.calls, 1);
  source.exec("ROLLBACK");
});

test("a subagent committed while the lists are read is not taken for a root", async (t) => {
  const { source, store, session, message, reader } = await fixture(t);
  source.exec("PRAGMA journal_mode = WAL");
  session("root");
  message("m-root", "root", reply());
  const prepare = DatabaseSync.prototype.prepare;
  let committed = false;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (!committed && this !== source && sql.includes("MAX(time_updated)")) {
      committed = true;
      session("child", "root", "explore");
      message("m-child", "child", reply());
    }
    return prepare.call(this, sql);
  });

  await reader.scan(store);
  await reader.scan(store);

  assert.equal(committed, true);
  assert.deepEqual(store.sessionPaths("root").map((entry) => entry.path).sort(), ["opencode:child", "opencode:root"]);
});

function toolPart(id: string, name: string, state: Record<string, unknown>, time: Record<string, number> = {}) {
  return { type: "tool", id, name, state, time: { created: CREATED, ran: CREATED + 100, completed: CREATED + 600, ...time } };
}

function usesOf(store: SpendStore, kind: string) {
  return store.uses(0).filter((use) => use.kind === kind).map(({ name, durationMs, failed, model }) => [name, durationMs, failed, model]);
}

test("reads tool calls from the message, and from the parts table of newer versions", async (t) => {
  const { source, store, session, message, reader } = await fixture(t);
  source.exec(`CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT,
    time_created INTEGER, time_updated INTEGER, data TEXT, PRIMARY KEY (message_id, ordinal))`);
  const part = (ordinal: number, data: Record<string, unknown>, updated = 1) =>
    source.prepare("INSERT OR REPLACE INTO session_part VALUES ('m1', 'root', ?, 'tool', NULL, 0, ?, ?)").run(ordinal, updated, JSON.stringify(data));
  session("root");
  session("child", "root", "explore");
  message("m2", "child", reply({ model: { id: "kimi-mini", providerID: "x" } }));
  message("m1", "root", reply({ content: [toolPart("inline", "read", { status: "completed", input: {} })] }));
  part(0, toolPart("s", "shell", { status: "completed", input: { command: "git push" }, metadata: { exit: 1 } }));
  part(1, toolPart("k", "skill", { status: "completed", input: { id: "demo" }, metadata: { name: "demo" } }));
  part(2, toolPart("a", "subagent", { status: "completed", input: { agent: "explore" }, metadata: { sessionID: "child", status: "completed" } }));
  part(3, toolPart("e", "edit", { status: "error", input: {}, error: { type: "x", message: "y" } }));
  part(4, { ...toolPart("r", "grep", { status: "running", input: {} }), time: { created: CREATED, ran: CREATED } });

  await reader.scan(store);

  assert.deepEqual(usesOf(store, "tool").sort(), [
    ["edit", 500, true, null], ["grep", null, null, null], ["read", 500, false, null],
    ["shell", 500, true, null], ["skill", 500, false, null], ["subagent", 500, false, null],
  ]);
  assert.deepEqual(usesOf(store, "line"), [["git push", 500, true, null]]);
  assert.deepEqual(usesOf(store, "skill"), [["demo", 500, false, null]]);
  assert.deepEqual(usesOf(store, "subagent"), [["explore", 500, false, "kimi-mini"]]);

  part(4, toolPart("r", "grep", { status: "completed", input: {} }), 7);
  await reader.scan(store);
  assert.deepEqual(usesOf(store, "tool").find(([name]) => name === "grep"), ["grep", 500, false, null]);
});

test("a turn lasts from the first prompt after an idle mark to the next one", async (t) => {
  const { source, store, session, message, reader } = await fixture(t);
  session("root");
  const mark = (id: string, type: string, created: number, data: Record<string, unknown> = {}) =>
    source.prepare("INSERT INTO session_message VALUES (?, 'root', ?, ?, ?, ?)").run(id, type, created, created, JSON.stringify(data));
  mark("u1", "user", CREATED);
  mark("u2", "user", CREATED + 50);
  message("m1", "root", reply(), CREATED + 60);
  mark("i1", "idle", CREATED + 1_000, { outcome: "succeeded" });
  mark("u3", "user", CREATED + 2_000);
  mark("i2", "idle", CREATED + 2_500, { outcome: "interrupted" });
  mark("u4", "user", CREATED + 3_000);

  await reader.scan(store);

  assert.deepEqual(store.turnsAfter(0).map((turn) => [turn.at, turn.durationMs, turn.outcome]), [
    [CREATED, 1_000, "completed"], [CREATED + 2_000, 500, "canceled"],
  ]);
});

test("a prompt that OpenCode writes itself starts a turn too", async (t) => {
  const { source, store, session, reader } = await fixture(t);
  session("root");
  const mark = (id: string, type: string, created: number, data: Record<string, unknown> = {}) =>
    source.prepare("INSERT INTO session_message VALUES (?, 'root', ?, ?, ?, ?)").run(id, type, created, created, JSON.stringify(data));
  mark("s", "synthetic", CREATED);
  mark("r", "assistant", CREATED + 100, reply());
  mark("i", "idle", CREATED + 1_000, { outcome: "succeeded" });
  await reader.scan(store);
  assert.deepEqual(store.turnsAfter(0).map(({ at, durationMs }) => [at, durationMs]), [[CREATED, 1_000]]);
});

async function forkFixture(t: TestContext) {
  const { source, store, message, reader } = await fixture(t);
  source.exec("ALTER TABLE session_v2 ADD COLUMN fork_session_id TEXT");
  const session = (id: string, forkedFrom: string | null, parentId: string | null = null): void => {
    source.prepare("INSERT INTO session_v2 VALUES (?, ?, '/workspace', 'build', 0, ?)").run(id, parentId, forkedFrom);
  };
  /** A reply with one command. A fork has the same data and time under a new id. */
  const turn = (id: string, sessionId: string, minute: number): void => {
    const created = CREATED + minute * 60_000;
    const content = [{
      type: "tool", id: `call_${minute}`, name: "shell", time: { ran: created, completed: created + 5 },
      state: { status: "completed", input: { command: `echo ${minute}` } },
    }];
    source.prepare("INSERT INTO session_message VALUES (?, ?, 'user', ?, 1, '{}')").run(`${id}-user`, sessionId, created);
    message(id, sessionId, reply({ content, time: { created, completed: created + 10 } }));
    source.prepare("INSERT INTO session_message VALUES (?, ?, 'idle', ?, 1, ?)")
      .run(`${id}-idle`, sessionId, created + 20, JSON.stringify({ outcome: "succeeded" }));
  };
  const remove = (sessionId: string): void => {
    source.prepare("DELETE FROM session_v2 WHERE id = ?").run(sessionId);
    source.prepare("DELETE FROM session_message WHERE session_id = ?").run(sessionId);
  };
  /** [model calls, cost, turns], and the recorded commands. */
  const counted = () => [
    store.usageAfter(0).reduce((sum, row) => sum + row.calls, 0),
    store.usageAfter(0).reduce((sum, row) => sum + (row.recordedCostUsd ?? 0), 0),
    store.turnsAfter(0).length,
    store.uses(0).filter(({ kind }) => kind === "line").map(({ name }) => name.replace("echo ", "")).sort().join(" "),
  ];
  return { store, reader, session, turn, remove, counted };
}

test("what an OpenCode fork copies counts once, also through a second fork", async (t) => {
  const { store, reader, session, turn, counted } = await forkFixture(t);
  // The ids are in the wrong order on purpose.
  session("z-parent", null);
  session("m-fork", "z-parent");
  session("a-fork", "m-fork");
  turn("p1", "z-parent", 1);
  turn("p2", "z-parent", 2);
  turn("f1", "m-fork", 1);
  turn("f3", "m-fork", 3);
  turn("g1", "a-fork", 1);
  turn("g3", "a-fork", 3);
  turn("g4", "a-fork", 4);
  await reader.scan(store);
  assert.deepEqual(counted(), [4, 1, 4, "1 2 3 4"]);
});

test("a refresh of an OpenCode fork does not take its copies for its own", async (t) => {
  const { store, reader, session, turn, counted } = await forkFixture(t);
  session("parent", null);
  session("fork", "parent");
  turn("p1", "parent", 1);
  turn("f1", "fork", 1);
  turn("f2", "fork", 2);
  await reader.refresh(store, "fork");
  assert.equal(store.usageForSessions(["fork"])[0]?.calls, 1);
  await reader.scan(store);
  assert.deepEqual(counted(), [2, 0.5, 2, "1 2"]);
});

test("copies of an OpenCode session that was deleted count once", async (t) => {
  const { store, reader, session, turn, remove, counted } = await forkFixture(t);
  session("gone", null);
  session("fork", "gone");
  session("second", "gone");
  turn("f1", "fork", 1);
  turn("s1", "second", 1);
  remove("gone");
  await reader.scan(store);
  assert.deepEqual(counted(), [1, 0.25, 1, "1"]);

  session("read", null);
  turn("r2", "read", 2);
  await reader.scan(store);
  remove("read");
  session("later", "read");
  turn("l2", "later", 2);
  await reader.scan(store);
  assert.deepEqual(counted(), [2, 0.5, 2, "1 2"]);
});

test("two OpenCode sessions that are no forks can have equal replies", async (t) => {
  const { store, reader, session, turn, counted } = await forkFixture(t);
  session("one", null);
  session("two", null);
  turn("a", "one", 1);
  turn("b", "two", 1);
  await reader.scan(store);
  assert.deepEqual(counted(), [2, 0.5, 2, "1 1"]);
});
