import assert from "node:assert/strict";
import { access, appendFile, chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { SpendScanner } from "./spend.ts";

const NOW = new Date().toISOString();

async function writeAt(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

function jsonl(records: unknown[]): string {
  return records.map((record) => `${JSON.stringify(record)}\n`).join("");
}

function claudeReply(id: string, input: number) {
  return { type: "assistant", timestamp: NOW, message: { id, model: "model-a", usage: { input_tokens: input, output_tokens: 1 } } };
}

function piReply(id: string, input: number) {
  return {
    type: "message",
    id,
    timestamp: NOW,
    message: { role: "assistant", provider: "anthropic", model: "model-a", usage: { input, output: 1 } },
  };
}

function codexSession(note: string): string {
  const count = (total: number, input: number) => ({
    type: "event_msg",
    timestamp: NOW,
    payload: { type: "token_count", info: { total_token_usage: { total_tokens: total }, last_token_usage: { input_tokens: input, output_tokens: 1 } } },
  });
  return jsonl([
    { type: "session_meta", timestamp: NOW, payload: { cwd: "/w", note } },
    { type: "response_item", timestamp: NOW, payload: { type: "function_call", name: "shell", call_id: "c", arguments: "{}" } },
    count(11, 10),
    count(32, 20),
  ]);
}

function backToVersionTen(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    DROP TABLE calls; DROP TABLE turns; ALTER TABLE tools DROP COLUMN call_id; ALTER TABLE bash_commands DROP COLUMN call_id;
    ALTER TABLE files DROP COLUMN turn;
    PRAGMA user_version = 10;
  `);
  db.close();
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "staff-level-paseo-"));
  const scanners: SpendScanner[] = [];
  const databases: DatabaseSync[] = [];
  const locked: string[] = [];
  t.after(async () => {
    for (const path of locked.reverse()) await chmod(path, 0o700);
    for (const scanner of scanners) scanner.close();
    for (const database of databases) database.close();
    await rm(root, { recursive: true });
  });
  const home = join(root, "home");
  const dataDir = join(root, "data");
  const env = { XDG_DATA_HOME: join(root, "xdg") };
  const price = { input: 1, output: 1, cacheRead: 1, cacheWrite5m: 1, cacheWrite1h: 1 };
  await writeAt(join(dataDir, "prices.json"), JSON.stringify({ fetchedAt: NOW, prices: { "model-a": price } }));

  const claudePath = (sessionId: string) => join(home, ".claude", "projects", "project", `${sessionId}.jsonl`);
  const piPath = (name: string) => join(home, ".pi", "agent", "sessions", "project", `${name}.jsonl`);
  const agent = (id: string, provider: string, sessionId: string, extra: Record<string, unknown> = {}) =>
    writeAt(join(home, ".paseo", "agents", "project", `${id}.json`), JSON.stringify({
      id,
      provider,
      title: id,
      lastActivityAt: NOW,
      persistence: { provider, sessionId },
      ...extra,
    }));

  const openCode = async () => {
    const path = join(env.XDG_DATA_HOME, "opencode", "opencode.db");
    await mkdir(dirname(path), { recursive: true });
    const source = new DatabaseSync(path);
    databases.push(source);
    source.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, agent TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER,
        time_updated INTEGER, data TEXT);
    `);
    return (sessionId: string, id: string, cost: number) => {
      source.prepare("INSERT OR IGNORE INTO session_v2 VALUES (?, NULL, '/workspace', 'build')").run(sessionId);
      source.prepare("INSERT INTO session_message VALUES (?, ?, 'assistant', ?, ?, ?)").run(
        id,
        sessionId,
        Date.parse(NOW),
        Date.now(),
        JSON.stringify({ model: { id: "model-b", providerID: "opencode-go" }, tokens: { input: 100, output: 1 }, cost }),
      );
    };
  };

  const create = () => {
    const scanner = new SpendScanner({ home, dataDir, env, busyTimeoutMs: 50 });
    scanners.push(scanner);
    return scanner;
  };

  const scan = async () => {
    const scanner = create();
    await scanner.start();
    await until(() => scanner.scanned(), "the first scan did not finish");
    return scanner;
  };

  /** Takes permissions away until the test ends, or until it gives them back. */
  const lock = async (path: string, mode = 0o000) => {
    locked.push(path);
    await chmod(path, mode);
  };

  return { home, root, dataDir, env, claudePath, piPath, agent, openCode, create, scan, lock };
}

async function until(done: () => boolean | Promise<boolean>, otherwise: string): Promise<void> {
  for (let waited = 0; !(await done()); waited += 1) {
    assert.ok(waited < 500, otherwise);
    await sleep(10);
  }
}

test("a check runs every minute", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { claudePath, scan } = await fixture(t);
  await writeAt(claudePath("s"), jsonl([claudeReply("m1", 9)]));
  const scanner = await scan();
  for (const calls of [2, 3, 4]) {
    await appendFile(claudePath("s"), jsonl([claudeReply(`m${calls}`, 9)]));
    t.mock.timers.tick(60_000);
    await until(async () => (await scanner.report(0)).totals.calls === calls, `call ${calls} was not counted after a minute`);
    await until(async () => (await scanner.report(0)).status === "ready", "the check did not end");
  }
});

test("spend is never ready before the first full scan", async (t) => {
  const { claudePath, create } = await fixture(t);
  await writeAt(claudePath("s"), jsonl([claudeReply("m1", 9)]));
  const scanner = create();
  assert.equal((await scanner.report(0)).status, "scanning");
  await scanner.start();
  await until(() => scanner.scanned(), "the first scan did not finish");
  await until(async () => (await scanner.report(0)).status === "ready", "the scan did not end");
});

test("simultaneous reads share one database connection", async (t) => {
  const { create } = await fixture(t);
  const exec = t.mock.method(DatabaseSync.prototype, "exec");
  const scanner = create();
  await Promise.all([scanner.start(), scanner.report(0), scanner.report(1)]);
  assert.equal(exec.mock.calls.filter(({ arguments: [sql] }) => sql.includes("journal_mode")).length, 1);
});

test("the first scan can be waited for while it runs", async (t) => {
  const { claudePath, create } = await fixture(t);
  await writeAt(claudePath("s"), jsonl([claudeReply("m1", 9)]));
  const scanner = create();
  void scanner.start();
  await scanner.firstScan();
  assert.equal(scanner.scanned(), true);
  assert.equal((await scanner.report(0)).totals.calls, 1);
});

test("a database that cannot be opened is reported, and the next check tries again", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const logged = t.mock.method(console, "error", () => {});
  const { dataDir, claudePath, create } = await fixture(t);
  await writeAt(claudePath("s"), jsonl([claudeReply("m1", 9)]));
  await mkdir(join(dataDir, "spend.db"));
  const scanner = create();
  await scanner.start();
  assert.match(scanner.failure() ?? "", /unable to open database file/);
  await scanner.firstScan();
  assert.equal(scanner.scanned(), false);
  await assert.rejects(scanner.report(0));
  assert.equal(logged.mock.callCount(), 1);

  await rm(join(dataDir, "spend.db"), { recursive: true });
  t.mock.timers.tick(60_000);
  await until(() => scanner.scanned(), "it did not try again");
  assert.equal(scanner.failure(), null);
  assert.equal((await scanner.report(0)).totals.calls, 1);
});

test("a scan that finds the database locked is not done, and the next check completes it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.mock.method(console, "error", () => {});
  const { dataDir, claudePath, create, scan } = await fixture(t);
  (await scan()).close();
  for (const id of ["s1", "s2"]) await writeAt(claudePath(id), jsonl([claudeReply(id, 9)]));
  const other = new DatabaseSync(join(dataDir, "spend.db"));
  t.after(() => other.close());
  other.exec("BEGIN IMMEDIATE");
  const scanner = create();
  await scanner.start();
  await until(() => scanner.failure() !== null, "the lock was not reported");
  assert.match(scanner.failure() ?? "", /locked/);
  assert.equal((await scanner.tokenSummary()).status, "failed");
  assert.equal(scanner.scanned(), false);
  assert.equal((await scanner.report(0)).status, "scanning");

  other.exec("COMMIT");
  t.mock.timers.tick(60_000);
  await until(() => scanner.scanned(), "it did not try again");
  assert.equal(scanner.failure(), null);
  assert.equal((await scanner.report(0)).totals.calls, 2);
});

test("closing ends the checks, also while the database is being opened", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const logged = t.mock.method(console, "error", () => {});
  const { create } = await fixture(t);
  const exec = t.mock.method(DatabaseSync.prototype, "exec");
  const scanner = create();
  const starting = scanner.start();
  scanner.close();
  await starting;
  await scanner.start();
  t.mock.timers.tick(120_000);
  await sleep(20);
  await assert.rejects(scanner.report(0), /closed/);
  assert.equal(exec.mock.callCount(), 0);
  assert.equal(logged.mock.callCount(), 0);
});

test("after a handoff old spend stays on the old provider", async (t) => {
  const { claudePath, agent, openCode, scan } = await fixture(t);
  await writeAt(claudePath("old"), jsonl([claudeReply("m1", 9)]));
  const reply = await openCode();
  reply("new", "r1", 3);
  await agent("a", "opencode", "new", { previousSessions: [{ provider: "claude", sessionId: "old" }] });
  await agent("child", "codex", "child-session", { labels: { "paseo.parent-agent-id": "a" } });
  const scanner = await scan();

  assert.deepEqual([...await scanner.costByAccount(0)].sort(), [["claude", 10], ["opencode-go", 3]]);
  const spent = await scanner.agentPace("a");
  assert.equal(spent?.own.costUsd, 13);
  assert.equal(spent?.tree.costUsd, 13);
  assert.equal(spent?.descendants, 1);
  const report = await scanner.report(0);
  assert.deepEqual(report.byProvider.map((row) => row.provider).sort(), ["claude", "opencode-go"]);
  assert.deepEqual(report.agents.map((row) => [row.id, row.provider, row.tokens.costUsd]), [["a", "opencode", 13]]);
});

test("agent pace is null for an unknown agent and empty for one without a session", async (t) => {
  const { agent, scan } = await fixture(t);
  await agent("bare", "cursor", "", { persistence: null });
  const scanner = await scan();

  assert.equal(await scanner.agentPace("nobody"), null);
  assert.equal((await scanner.agentPace("bare"))?.own.calls, 0);
});

test("totals and what is not counted follow what the readers found", async (t) => {
  const { claudePath, agent, openCode, scan } = await fixture(t);
  await writeAt(claudePath("s"), jsonl([claudeReply("m1", 9)]));
  (await openCode())("o", "r1", 3);
  await agent("claude", "claude", "s");
  await agent("cursor", "cursor", "c");
  await agent("pi", "pi", "p");
  const scanner = await scan();

  const totals = (await scanner.report(7)).totals;
  assert.deepEqual([totals.costUsd, totals.calls], [13, 2]);
  assert.deepEqual((await scanner.tokenSummary()).notCounted, ["Pi", "cursor"]);
});

test("the token summary leaves out cache reads and older periods, and orders providers by tokens", async (t) => {
  const { claudePath, agent, openCode, scan, create } = await fixture(t);
  const cached = claudeReply("m1", 9);
  Object.assign(cached.message.usage, { cache_read_input_tokens: 5_000, cache_creation_input_tokens: 5 });
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  await writeAt(claudePath("s"), jsonl([
    cached,
    { ...claudeReply("m2", 99), timestamp: daysAgo(3) },
    { ...claudeReply("m3", 999), timestamp: daysAgo(20) },
    { ...claudeReply("m4", 9_999), timestamp: daysAgo(40) },
  ]));
  (await openCode())("o", "r1", 3);
  await agent("cursor", "cursor", "c");

  assert.equal((await create().tokenSummary()).status, "scanning");
  assert.deepEqual(await (await scan()).tokenSummary(), {
    status: "ready",
    periods: [
      { id: "24h", label: "Last 24 h", tokens: 15 + 101 },
      { id: "7d", label: "Last 7 days", tokens: 15 + 101 + 100 },
      { id: "30d", label: "Last 30 days", tokens: 15 + 101 + 100 + 1_000 },
    ],
    // Named and grouped as in the breakdown: by the account whose quota was used.
    providers: [{ provider: "claude", label: "Claude", tokens: 1_115 }, { provider: "opencode-go", label: "OpenCode Go", tokens: 101 }],
    topModel: "model-a",
    notCounted: ["cursor"],
  });
});

test("the report names sources that cannot be read, and the first day with pacing events", async (t) => {
  const { claudePath, scan } = await fixture(t);
  await writeAt(claudePath("s"), jsonl([claudeReply("m1", 9)]));
  const scanner = await scan();
  const before = await scanner.report(0);
  assert.deepEqual([before.lastCheck?.failed, before.problem, before.pacingSince], [0, null, null]);

  await writeAt(claudePath("locked"), jsonl([claudeReply("m2", 9)]));
  await chmod(claudePath("locked"), 0o000);
  const next = await scan();
  next.recordEvent("resume", null, null, "");
  await until(async () => (await next.report(0)).pacingSince !== null, "the event was not recorded");
  const after = await next.report(1);
  assert.deepEqual([after.lastCheck?.failed, after.pacingSince], [1, new Date().toISOString().slice(0, 10)]);
});

test("a session outside Paseo is told apart from its provider's name", async (t) => {
  const { claudePath, agent, scan } = await fixture(t);
  await writeAt(claudePath("s"), jsonl([claudeReply("m1", 9)]));
  await writeAt(claudePath("alone"), jsonl([claudeReply("m2", 5)]));
  await agent("a", "claude", "s");
  const report = await (await scan()).report(0);
  assert.deepEqual(report.byProvider.map((row) => [row.provider, row.inPaseo]), [["claude", true], ["claude", false]]);
  assert.deepEqual(report.agents.map((row) => [row.title, row.provider]), [["a", "claude"], ["Sessions with no Paseo agent", "claude"]]);
});

test("the breakdown orders its rows and agents by tokens, not by price", async (t) => {
  const { claudePath, agent, openCode, scan } = await fixture(t);
  await writeAt(claudePath("s"), jsonl([claudeReply("m1", 9)]));
  (await openCode())("o", "r1", 0);
  await agent("cheap", "opencode", "o");
  await agent("dear", "claude", "s");
  const report = await (await scan()).report(0);

  assert.deepEqual(report.byProvider.map((row) => row.provider), ["opencode-go", "claude"]);
  assert.deepEqual(report.agents.map((row) => row.id), ["cheap", "dear"]);
});

test("a forked Pi session does not count its copied entries twice", async (t) => {
  const { piPath, agent, scan } = await fixture(t);
  await writeAt(piPath("2026-01-02T00-00-00-000Z_fork"), jsonl([piReply("e1", 9), piReply("e2", 19)]));
  await writeAt(piPath("2026-01-01T00-00-00-000Z_original"), jsonl([piReply("e1", 9)]));
  await agent("original", "pi", "original");
  await agent("fork", "pi", "fork");
  const scanner = await scan();

  assert.equal((await scanner.report(0)).totals.calls, 2);
  assert.equal((await scanner.agentPace("original"))?.own.costUsd, 10);
  assert.equal((await scanner.agentPace("fork"))?.own.costUsd, 20);
});

test("a turn that a Pi fork copied is one turn, and its own turns count", async (t) => {
  const { piPath, scan } = await fixture(t);
  const at = (ms: number) => new Date(Date.parse(NOW) + ms).toISOString();
  const turn = (id: string, ms: number) => [
    { type: "message", id: `u${id}`, timestamp: at(ms), message: { role: "user", content: [] } },
    { ...piReply(`a${id}`, 9), timestamp: at(ms + 100), message: { ...piReply(`a${id}`, 9).message, stopReason: "stop" } },
  ];
  await writeAt(piPath("2026-01-02T00-00-00-000Z_fork"), jsonl([...turn("1", 0), ...turn("2", 5_000)]));
  await writeAt(piPath("2026-01-01T00-00-00-000Z_original"), jsonl([...turn("1", 0), ...turn("3", 9_000)]));
  const { turns, turnMs } = (await (await scan()).report(0)).activity;
  assert.deepEqual([turns, turnMs], [3, 300]);
});

/** What a rewind in Paseo makes: the Claude SDK's forkSession, 0.3.220, sdk.mjs line 122, `forkedFrom:{sessionId:t,messageUuid:g.uuid}`. */
async function rewound(t: TestContext) {
  const f = await fixture(t);
  const at = (ms: number) => new Date(Date.parse(NOW) + ms).toISOString();
  const turn = (id: string, ms: number) => {
    const { message } = claudeReply(`m${id}`, 9);
    const content = [{ type: "tool_use", id: `t${id}`, name: "Bash", input: { command: "make" } }];
    return [
      { type: "user", uuid: `u${id}`, promptId: `p${id}`, timestamp: at(ms), message: { content: "do it" } },
      { type: "assistant", uuid: `a${id}`, timestamp: at(ms + 100), message: { ...message, content, stop_reason: "tool_use" } },
      { type: "user", uuid: `r${id}`, promptId: `p${id}`, timestamp: at(ms + 200), message: { content: [{ type: "tool_result", tool_use_id: `t${id}` }] } },
      { type: "assistant", uuid: `e${id}`, timestamp: at(ms + 300), message: { ...claudeReply(`n${id}`, 9).message, stop_reason: "end_turn" } },
    ];
  };
  const copies = (records: Array<{ uuid: string }>, from: string) => records.map((record, index) => ({
    ...record,
    uuid: `${from}-${record.uuid}`,
    // The SDK gives the last copy the time of the fork.
    ...(index === records.length - 1 ? { timestamp: at(60_000) } : {}),
    forkedFrom: { sessionId: from, messageUuid: record.uuid },
  }));
  const counts = async () => {
    const scanner = await f.scan();
    const { totals, activity } = await scanner.report(0);
    scanner.close();
    return [totals.calls, activity.toolCalls, activity.turns, activity.turnMs];
  };
  return { ...f, turn, copies, counts };
}

test("the records that a Claude rewind copies count once, also through a second rewind", async (t) => {
  const { claudePath, turn, copies, counts } = await rewound(t);
  const fork = [...copies(turn("1", 0), "z-original"), ...turn("2", 70_000)];
  await writeAt(claudePath("z-original"), jsonl([...turn("1", 0), ...turn("3", 5_000)]));
  await writeAt(claudePath("b-fork"), jsonl(fork));
  await writeAt(claudePath("a-fork-of-fork"), jsonl([...copies(fork, "b-fork"), ...turn("4", 80_000)]));
  assert.deepEqual(await counts(), [8, 4, 4, 1_200]);

  await rm(claudePath("z-original"));
  await appendFile(claudePath("b-fork"), jsonl(turn("5", 90_000)));
  assert.deepEqual(await counts(), [10, 5, 5, 1_500]);
});

test("a copy counts when its original was never read", async (t) => {
  const { claudePath, turn, copies, counts } = await rewound(t);
  await writeAt(claudePath("fork"), jsonl([...copies(turn("1", 0), "gone"), ...turn("2", 70_000)]));
  assert.deepEqual((await counts()).slice(0, 3), [4, 2, 2]);
});

test("copies that an older version counted are taken out", async (t) => {
  const { dataDir, claudePath, turn, copies, counts } = await rewound(t);
  await writeAt(claudePath("fork"), jsonl([...copies(turn("1", 0), "original"), ...turn("2", 70_000)]));
  assert.equal((await counts())[0], 4);
  await writeAt(claudePath("original"), jsonl(turn("1", 0)));
  const db = new DatabaseSync(join(dataDir, "spend.db"));
  db.exec("UPDATE files SET size = -1, mtime_ms = -1, offset = 0, turn = NULL");
  db.close();
  assert.deepEqual(await counts(), [4, 2, 2, 600]);
});

test("mentions waits for the first scan, and is refused while the history could not be read", async (t) => {
  const { claudePath, create, dataDir, turn } = await rewound(t);
  await writeAt(claudePath("s"), jsonl(turn("1", 0)));
  const scanner = create();
  assert.deepEqual([...(await scanner.mentions(["make", "nothing"])).keys()], ["make"]);
  assert.equal(await scanner.commandLinesSince(), Date.parse(NOW) + 100);
  scanner.close();

  t.mock.method(console, "error", () => {});
  await rm(join(dataDir, "spend.db"));
  await mkdir(join(dataDir, "spend.db"));
  await assert.rejects(create().mentions(["make"]), /not being counted/);
});

test("providersSince names the provider of every session with activity, also of quiet ones", async (t) => {
  const { claudePath, piPath, agent, scan, create, dataDir } = await fixture(t);
  await writeAt(claudePath("outside"), jsonl([claudeReply("m1", 9)]));
  await writeAt(claudePath("custom"), jsonl([claudeReply("m2", 9)]));
  await writeAt(claudePath("earlier"), jsonl([claudeReply("m3", 9)]));
  await writeAt(piPath("2026-01-01T00-00-00-000Z_old"), jsonl([{ ...piReply("e1", 9), timestamp: "2026-01-01T00:00:00.000Z" }]));
  await agent("a", "my-claude", "custom");
  await agent("b", "codex", "now", { previousSessions: [{ provider: "work-claude", sessionId: "earlier" }] });
  await agent("c", "cursor", "unread");
  await agent("d", "copilot", "long-ago", { lastActivityAt: "2026-01-01T00:00:00.000Z" });
  const scanner = await scan();
  const week = Date.now() - 7 * 86_400_000;
  assert.deepEqual(await scanner.providersSince(week), ["claude", "codex", "cursor", "my-claude", "work-claude"]);
  assert.ok((await scanner.providersSince(0)).includes("pi"));
  scanner.close();

  t.mock.method(console, "error", () => {});
  await rm(join(dataDir, "spend.db"));
  await mkdir(join(dataDir, "spend.db"));
  await assert.rejects(create().providersSince(0), /not being counted/);
});

test("providersSince says when OpenCode's database cannot be understood, also without an OpenCode agent", async (t) => {
  const { env, claudePath, scan } = await fixture(t);
  await writeAt(claudePath("s"), jsonl([claudeReply("m1", 9)]));
  const path = join(env.XDG_DATA_HOME, "opencode", "opencode.db");
  await writeAt(path, "a format that no version of this plugin knows");
  const scanner = await scan();
  assert.deepEqual(await scanner.providersSince(0), ["claude", "opencode-unread"]);
  assert.deepEqual(await scanner.providersSince(Date.now() + 60_000), ["opencode-unread"]);

  await rm(path);
  await scanner.refresh();
  assert.deepEqual(await scanner.providersSince(0), ["claude"]);
});

test("agents and the plugin's data are found in the folder that PASEO_HOME names", async (t) => {
  const { root, home, claudePath } = await fixture(t);
  const paseo = join(root, "other-paseo");
  await writeAt(claudePath("s"), jsonl([claudeReply("m1", 9)]));
  await writeAt(join(paseo, "agents", "p", "a.json"), JSON.stringify({ id: "a", provider: "claude", title: "Named", persistence: { sessionId: "s" } }));
  const price = { input: 1, output: 1, cacheRead: 1, cacheWrite5m: 1, cacheWrite1h: 1 };
  const data = join(paseo, "plugin-data", "staff-level-paseo");
  await writeAt(join(data, "prices.json"), JSON.stringify({ fetchedAt: NOW, prices: { "model-a": price } }));
  const scanner = new SpendScanner({ home, env: { PASEO_HOME: paseo } });
  t.after(() => scanner.close());
  await scanner.firstScan();
  assert.deepEqual((await scanner.report(0)).agents.map(({ title }) => title), ["Named"]);
  await access(join(data, "spend.db"));
});

test("reads a Pi session file outside the session folders, also after a handoff", async (t) => {
  const { root, agent, scan } = await fixture(t);
  const path = join(root, "elsewhere", "custom.jsonl");
  await writeAt(path, jsonl([piReply("e1", 9)]));
  await agent("a", "claude", "new", { previousSessions: [{ provider: "pi", sessionId: "from-handle", nativeHandle: path }] });
  const scanner = await scan();

  assert.equal((await scanner.agentPace("a"))?.own.costUsd, 10);
  assert.equal((await (await scan()).report(0)).totals.calls, 1);

  await appendFile(path, jsonl([piReply("e2", 19)]));
  assert.equal((await scanner.agentPace("a"))?.own.costUsd, 30);
});

test("transcripts are found in the folders that the harnesses' own variables name", async (t) => {
  const { root, home, dataDir, agent } = await fixture(t);
  const env = {
    XDG_DATA_HOME: join(root, "xdg"), CLAUDE_CONFIG_DIR: join(root, "cl"), CODEX_HOME: join(root, "cx"), PI_CODING_AGENT_DIR: join(root, "pi"),
  };
  await writeAt(join(root, "cl", "projects", "p", "s.jsonl"), jsonl([claudeReply("m1", 9)]));
  await writeAt(join(root, "cx", "sessions", "2026", "rollout-11111111-2222-4333-8444-555555555555.jsonl"), codexSession(""));
  await writeAt(join(root, "pi", "sessions", "p", "1_a.jsonl"), jsonl([piReply("e1", 100)]));
  const ompFile = join(root, "pi", "sessions", "p", "2_b.jsonl");
  await writeAt(ompFile, jsonl([piReply("e2", 100)]));
  await agent("o", "omp", "b", { persistence: { provider: "omp", sessionId: "b", nativeHandle: ompFile } });
  const scanner = new SpendScanner({ home, dataDir, env });
  t.after(() => scanner.close());
  await scanner.firstScan();
  assert.equal((await scanner.report(0)).totals.calls, 5, "Pi and Oh My Pi share a folder, whose files count once");
  // Pi's and Oh My Pi's calls are under the vendor whose quota they used, as in the breakdown.
  const summary = (await scanner.tokenSummary()).providers.map(({ label }) => label).sort();
  assert.deepEqual(summary, ["Anthropic", "Claude", "Codex"]);
  assert.deepEqual((await scanner.agentPace("o"))?.own.calls, 1);
});

const SESSION_ID = "11111111-2222-4333-8444-555555555555";

function recordedPaths(dataDir: string): string[] {
  const db = new DatabaseSync(join(dataDir, "spend.db"));
  const rows = db.prepare("SELECT path FROM files ORDER BY path").all() as Array<{ path: string }>;
  db.close();
  return rows.map((row) => row.path);
}

test("a transcript folder that cannot be listed is reported, and the others are still read", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const { home, claudePath, lock, scan } = await fixture(t);
  const other = join(home, ".claude", "projects", "other", "o.jsonl");
  await writeAt(claudePath("s"), jsonl([claudeReply("m1", 9)]));
  await writeAt(other, jsonl([claudeReply("m2", 9)]));
  await lock(dirname(other));
  const scanner = await scan();

  const { totals, lastCheck } = await scanner.report(0);
  assert.deepEqual([totals.calls, lastCheck?.failed, lastCheck?.files], [1, 1, 2]);
  assert.ok(log.mock.calls.some(({ arguments: [message] }) => String(message).endsWith(`cannot read ${dirname(other)}`)));
  await assert.rejects(scanner.refresh(), /1 source could not be read/);

  await chmod(dirname(other), 0o700);
  await scanner.refresh();
  assert.equal((await scanner.report(0)).totals.calls, 2);
});

test("session folders that cannot even be looked at do not stop the other readers", async (t) => {
  t.mock.method(console, "error", () => {});
  const { home, claudePath, lock, scan } = await fixture(t);
  await writeAt(claudePath("s"), jsonl([claudeReply("m1", 9)]));
  await mkdir(join(home, ".codex", "sessions"), { recursive: true });
  await lock(join(home, ".codex"));

  const { totals, lastCheck, problem } = await (await scan()).report(0);

  // Codex has two session folders, and neither can be told to be missing.
  assert.deepEqual([totals.calls, lastCheck?.failed, problem], [1, 2, null]);
});

test("a folder that can be listed but not entered is reported too", async (t) => {
  t.mock.method(console, "error", () => {});
  const { claudePath, lock, scan } = await fixture(t);
  await writeAt(claudePath("s"), jsonl([claudeReply("m1", 9)]));
  await lock(dirname(claudePath("s")), 0o400);

  assert.equal((await (await scan()).report(0)).lastCheck?.failed, 1);
});

test("a Pi session file that Paseo names, behind a folder that cannot be entered, is reported", async (t) => {
  t.mock.method(console, "error", () => {});
  const { home, agent, lock, scan } = await fixture(t);
  const path = join(home, "elsewhere", "s.jsonl");
  await writeAt(path, jsonl([piReply("m1", 9)]));
  await agent("a", "pi", "s", { persistence: { provider: "pi", sessionId: "s", nativeHandle: path } });
  await lock(dirname(path));

  assert.equal((await (await scan()).report(0)).lastCheck?.failed, 1);
});

test("rows behind a folder that cannot be listed are not moved to a copy, nor counted again", async (t) => {
  t.mock.method(console, "error", () => {});
  const { home, dataDir, lock, scan } = await fixture(t);
  const active = join(home, ".codex", "sessions", "2026", `rollout-${SESSION_ID}.jsonl`);
  const archived = join(home, ".codex", "archived_sessions", `rollout-${SESSION_ID}.jsonl`);
  const counted = async () => {
    const { totals, activity } = await (await scan()).report(0);
    return [totals.calls, totals.input, activity.toolCalls];
  };
  await writeAt(active, codexSession(""));
  assert.deepEqual(await counted(), [2, 30, 1]);

  await writeAt(archived, codexSession(""));
  await lock(dirname(active));
  assert.deepEqual(await counted(), [2, 30, 1]);
  assert.deepEqual(recordedPaths(dataDir), [active]);

  // Readable again, a file that did move is followed as before.
  await chmod(dirname(active), 0o700);
  await rm(active);
  assert.deepEqual(await counted(), [2, 30, 1]);
  assert.deepEqual(recordedPaths(dataDir), [archived]);
});

test("rows behind a folder that cannot be listed are not dropped for a file of the same name", async (t) => {
  t.mock.method(console, "error", () => {});
  const { home, claudePath, lock, scan } = await fixture(t);
  const other = join(home, ".claude", "projects", "other", `${SESSION_ID}.jsonl`);
  await writeAt(claudePath(SESSION_ID), jsonl([claudeReply("m1", 9)]));
  await writeAt(other, jsonl([claudeReply("m2", 9)]));
  assert.equal((await (await scan()).report(0)).totals.calls, 2);

  await lock(dirname(other));

  assert.equal((await (await scan()).report(0)).totals.calls, 2);
});

test("an OpenCode database that cannot be looked at is reported, and what was counted from it stays", async (t) => {
  t.mock.method(console, "error", () => {});
  const { env, claudePath, openCode, lock, scan } = await fixture(t);
  (await openCode())("o", "r1", 3);
  await writeAt(claudePath("s"), jsonl([claudeReply("m1", 9)]));
  const scanner = await scan();
  const { totals: before } = await scanner.report(0);
  assert.equal(before.calls, 2);

  await lock(join(env.XDG_DATA_HOME, "opencode"));
  await assert.rejects(scanner.refresh(), /1 source could not be read/);
  const { totals, lastCheck } = await scanner.report(0);

  assert.deepEqual([totals, lastCheck?.failed, lastCheck?.files], [before, 1, 2]);
});

test("a folder that stays unreadable is logged once, and again when it breaks anew", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const { claudePath, lock, scan } = await fixture(t);
  await writeAt(claudePath("s"), jsonl([claudeReply("m1", 9)]));
  const folder = dirname(claudePath("s"));
  await lock(folder);
  const scanner = await scan();
  const lines = () => log.mock.calls.filter((call) => String(call.arguments[0]).includes("cannot read")).length;
  const refused = () => assert.rejects(scanner.refresh(), /1 source could not be read/);
  await refused();
  await refused();
  assert.equal(lines(), 1);

  await chmod(folder, 0o700);
  await scanner.refresh();
  await chmod(folder, 0o000);
  await refused();
  assert.equal(lines(), 2);
});

test("an Oh My Pi file that was read without its agent's record is Oh My Pi's from the next check", async (t) => {
  t.mock.method(console, "error", () => {});
  const { home, dataDir, env, agent, lock, scan } = await fixture(t);
  // One variable gives Pi and Oh My Pi the same folder.
  Object.assign(env, { PI_CODING_AGENT_DIR: join(home, "shared"), PI_CODING_AGENT_SESSION_DIR: join(home, "shared", "sessions") });
  const path = join(home, "shared", "sessions", "project", "s1.jsonl");
  await agent("a", "omp", "s1", { persistence: { provider: "omp", sessionId: "s1", nativeHandle: path } });
  await writeAt(path, jsonl([piReply("m1", 9)]));
  const records = join(home, ".paseo", "agents", "project");
  await lock(records);
  const scanner = await scan();
  const db = new DatabaseSync(join(dataDir, "spend.db"));
  t.after(() => db.close());
  const kinds = () => db.prepare("SELECT kind FROM files").all().map(({ kind }) => kind);
  assert.deepEqual(kinds(), ["pi"]);

  await chmod(records, 0o700);
  await scanner.refresh();
  assert.deepEqual(kinds(), ["omp"]);
  // A later check without the record does not turn it back.
  await lock(records);
  await assert.rejects(scanner.refresh(), /could not be read/);
  assert.deepEqual(kinds(), ["omp"]);
});

test("an agent's pace is of what can be read, when one of its files cannot be looked at", async (t) => {
  t.mock.method(console, "error", () => {});
  const { claudePath, agent, lock, scan } = await fixture(t);
  await agent("a", "claude", "s");
  await writeAt(claudePath("s"), jsonl([claudeReply("m1", 9)]));
  const scanner = await scan();
  await lock(dirname(claudePath("s")));

  assert.equal((await scanner.agentPace("a"))?.own.calls, 1);
});

test("an OpenCode session that cannot be stored counts as not read, beside the ones that can", async (t) => {
  t.mock.method(console, "error", () => {});
  const { env, openCode, scan } = await fixture(t);
  const add = await openCode();
  add("good", "r1", 3);
  add("bad", "r2", 4);
  const source = new DatabaseSync(join(env.XDG_DATA_HOME, "opencode", "opencode.db"));
  // No date can be made of this time, so the session fails when it is stored.
  source.prepare("UPDATE session_message SET data = json_set(data, '$.time.created', 9e15) WHERE id = 'r2'").run();
  source.close();
  const scanner = await scan();
  await assert.rejects(scanner.refresh(), /1 source could not be read/);
  const { totals, lastCheck } = await scanner.report(0);

  assert.deepEqual([totals.calls, lastCheck?.failed, lastCheck?.files], [1, 1, 1]);
});

test("an agent record that cannot be read is reported once it is still broken at the next read", async (t) => {
  t.mock.method(console, "error", () => {});
  const { home, agent, scan } = await fixture(t);
  const record = join(home, ".paseo", "agents", "project", "a.json");
  await writeAt(record, '{"id": "a", "prov');
  const scanner = await scan();
  assert.equal((await scanner.report(0)).lastCheck?.failed, 0);

  await agent("a", "claude", "s");
  await scanner.refresh();

  await writeAt(record, "{");
  await scanner.refresh();
  await assert.rejects(scanner.refresh(), /1 source could not be read/);
  await agent("a", "claude", "s");
  await scanner.refresh();
});

test("an agent record or folder without permission to read it is reported at once", async (t) => {
  t.mock.method(console, "error", () => {});
  const { home, agent, lock, scan } = await fixture(t);
  await agent("a", "claude", "s");
  const record = join(home, ".paseo", "agents", "project", "a.json");
  await lock(record);
  const scanner = await scan();
  assert.equal((await scanner.report(0)).lastCheck?.failed, 1);

  await chmod(record, 0o600);
  await scanner.refresh();
  await lock(dirname(record));
  await assert.rejects(scanner.refresh(), /1 source could not be read/);
});

test("what a harness deletes stays counted", async (t) => {
  const { claudePath, openCode, scan } = await fixture(t);
  await writeAt(claudePath("s"), jsonl([claudeReply("m1", 9)]));
  (await openCode())("o", "r1", 3);
  assert.equal((await (await scan()).report(0)).totals.costUsd, 13);

  await rm(claudePath("s"));

  assert.equal((await (await scan()).report(0)).totals.costUsd, 13);
});

test("a session file that moves is counted once, also when the copy was there first", async (t) => {
  const { home, scan } = await fixture(t);
  const id = "11111111-2222-4333-8444-555555555555";
  const active = join(home, ".codex", "sessions", "2026", `rollout-${id}.jsonl`);
  const archived = join(home, ".codex", "archived_sessions", `rollout-${id}.jsonl`);
  const session = jsonl([{ type: "response_item", timestamp: NOW, payload: { type: "function_call", name: "shell", call_id: "c", arguments: "{}" } }]);
  const calls = async () => (await (await scan()).usage()).map((item) => [item.name, item.calls]);
  await writeAt(active, session);
  assert.deepEqual(await calls(), [["shell", 1]]);

  await writeAt(archived, session);
  await rm(active);
  assert.deepEqual(await calls(), [["shell", 1]]);

  await writeAt(active, session);
  await scan();
  await rm(archived);
  assert.deepEqual(await calls(), [["shell", 1]]);
});

test("a Codex transcript that is in both folders is counted once", async (t) => {
  const { home, scan } = await fixture(t);
  const id = "11111111-2222-4333-8444-555555555555";
  const active = join(home, ".codex", "sessions", "2026", `rollout-${id}.jsonl`);
  const archived = join(home, ".codex", "archived_sessions", `rollout-${id}.jsonl`);
  const session = codexSession("");
  const counted = async () => {
    const { totals, activity } = await (await scan()).report(0);
    return [totals.calls, totals.input, activity.toolCalls];
  };
  const once = [2, 30, 1];
  await writeAt(archived, session);
  assert.deepEqual(await counted(), once);
  await writeAt(active, session);
  assert.deepEqual(await counted(), once);
  await rm(archived);
  assert.deepEqual(await counted(), once);
  await writeAt(archived, session);
  await rm(active);
  assert.deepEqual(await counted(), once);
});

const PARENT = "11111111-2222-4333-8444-555555555555";
const FORK = "22222222-2222-4333-8444-555555555555";
const SECOND_FORK = "33333333-2222-4333-8444-555555555555";

/** A Codex turn with one command and one model call. A fork writes its parent's turns again, with its own times. */
function codexTurn(turnId: string, total: number, { ended = true } = {}): unknown[] {
  const line = (type: string, payload: Record<string, unknown>) => ({ type, timestamp: new Date().toISOString(), payload });
  const callId = `call_${turnId}`;
  return [
    line("event_msg", { type: "task_started", turn_id: turnId }),
    line("response_item", { type: "function_call", name: "shell", call_id: callId, arguments: JSON.stringify({ command: `git show ${turnId}` }) }),
    line("event_msg", { type: "token_count", info: { total_token_usage: { total_tokens: total }, last_token_usage: { input_tokens: 9, output_tokens: 1 } } }),
    line("response_item", { type: "function_call_output", call_id: callId, output: "Exit code: 0\nWall time: 1 seconds\nOutput:\n" }),
    ...(ended ? [line("event_msg", { type: "task_complete", turn_id: turnId, duration_ms: 1_000 })] : []),
  ];
}

async function codexForks(t: TestContext) {
  const { home, dataDir, scan } = await fixture(t);
  const path = (id: string, minute: number, folder = join("sessions", "2026")) =>
    join(home, ".codex", folder, `rollout-2026-12-20T10-0${minute}-00-${id}.jsonl`);
  const session = (id: string, turns: unknown[], from?: string) =>
    jsonl([{ type: "session_meta", timestamp: NOW, payload: { id, cwd: "/w", ...(from ? { forked_from_id: from } : {}) } }, ...turns]);
  /** [model calls, tool calls, turns, failed files], and the turns whose command was recorded. */
  const counted = async () => {
    const { totals, activity, commandLines } = await (await scan()).report(0);
    return [totals.calls, activity.toolCalls, activity.turns, commandLines.map(({ name, calls }) => `${name.replace("git show ", "")}×${calls}`).sort().join(" ")];
  };
  return { path, session, counted, dataDir, scan };
}

test("what a Codex fork copies from its parent counts once, and its own turns count", async (t) => {
  const { path, session, counted } = await codexForks(t);
  await writeAt(path(PARENT, 0), session(PARENT, [...codexTurn("a", 10), ...codexTurn("b", 20)]));
  await writeAt(path(FORK, 1), session(FORK, [...codexTurn("a", 10), ...codexTurn("c", 20)], PARENT));
  await writeAt(path(SECOND_FORK, 2), session(SECOND_FORK, [...codexTurn("a", 10), ...codexTurn("c", 20), ...codexTurn("d", 30)], FORK));
  const once = [4, 4, 4, "a×1 b×1 c×1 d×1"];
  assert.deepEqual(await counted(), once);
  assert.deepEqual(await counted(), once);
});

test("a fork of a Codex session in the archive, or made during a turn, counts nothing twice", async (t) => {
  const { path, session, counted } = await codexForks(t);
  await writeAt(path(PARENT, 0, "archived_sessions"), session(PARENT, codexTurn("a", 10)));
  await writeAt(path(FORK, 1), session(FORK, [...codexTurn("a", 10, { ended: false }), ...codexTurn("b", 20)], PARENT));
  assert.deepEqual(await counted(), [2, 2, 2, "a×1 b×1"]);
});

test("what forks copied from a Codex session that is gone counts in one of them", async (t) => {
  const { path, session, counted } = await codexForks(t);
  await writeAt(path(FORK, 1), session(FORK, [...codexTurn("a", 10), ...codexTurn("b", 20)], PARENT));
  await writeAt(path(SECOND_FORK, 2), session(SECOND_FORK, [...codexTurn("a", 10), ...codexTurn("c", 20)], PARENT));
  assert.deepEqual(await counted(), [3, 3, 3, "a×1 b×1 c×1"]);
});

test("a Codex session that is read after its fork adds only what the fork does not have", async (t) => {
  const { path, session, counted } = await codexForks(t);
  const [a, b, c] = ["aaaaaaaa", "bbbbbbbb", "cccccccc"].map((start) => `${start}-2222-7333-8444-555555555555`);
  await writeAt(path(FORK, 1), session(FORK, [...codexTurn(a, 10), ...codexTurn(c, 20)], PARENT));
  assert.deepEqual(await counted(), [2, 2, 2, `${a}×1 ${c}×1`]);
  await writeAt(path(PARENT, 0), session(PARENT, [...codexTurn(a, 10), ...codexTurn(b, 20)]));
  assert.deepEqual(await counted(), [3, 3, 3, `${a}×1 ${b}×1 ${c}×1`]);
});

test("two Codex sessions that are no forks can have the same turn and call ids", async (t) => {
  const { path, session, counted } = await codexForks(t);
  await writeAt(path(PARENT, 0), session(PARENT, codexTurn("1", 10)));
  await writeAt(path(FORK, 1), session(FORK, codexTurn("1", 10)));
  assert.deepEqual(await counted(), [2, 2, 2, "1×2"]);
});

test("a Codex transcript that became shorter before the upgrade from version 10 is counted once", async (t) => {
  const { home, dataDir, scan } = await fixture(t);
  const path = join(home, ".codex", "sessions", "2026", "rollout-11111111-2222-4333-8444-555555555555.jsonl");
  await writeAt(path, codexSession("a note that a later version of the file does not have"));
  (await scan()).close();
  backToVersionTen(join(dataDir, "spend.db"));
  await writeAt(path, codexSession(""));

  const { totals, activity } = await (await scan()).report(0);
  assert.deepEqual([totals.calls, totals.input, activity.toolCalls], [2, 30, 1]);
});

test("usage gives calls, failures, first and last use, the median time and the agents of each thing", async (t) => {
  const { claudePath, agent, scan } = await fixture(t);
  const base = Date.parse(NOW) - 60_000;
  const stamp = (ms: number) => new Date(base + ms).toISOString();
  const use = (id: string, ms: number, name: string, input: Record<string, unknown>) =>
    ({ type: "assistant", timestamp: stamp(ms), message: { id: `m-${id}`, content: [{ type: "tool_use", id, name, input }] } });
  const result = (id: string, ms: number, failed = false) =>
    ({ type: "user", timestamp: stamp(ms), message: { content: [{ type: "tool_result", tool_use_id: id, is_error: failed }] } });
  await writeAt(claudePath("s1"), jsonl([
    use("1", 0, "Bash", { command: "git status" }), result("1", 100),
    use("2", 200, "Bash", { command: "git push" }), result("2", 500, true),
    use("3", 600, "Skill", { skill: "demo" }), result("3", 610),
    use("4", 700, "mcp__docs__find", {}), result("4", 750),
    use("5", 800, "Agent", { subagent_type: "Explore" }), result("5", 1_800),
  ]));
  await writeAt(claudePath("s2"), jsonl([use("6", 900, "Bash", { command: "git log" }), result("6", 1_100)]));
  await agent("a", "claude", "s1");
  await agent("b", "claude", "s2");
  const scanner = await scan();

  const byKind = new Map((await scanner.usage()).map((item) => [`${item.kind}:${item.name}`, item]));
  assert.deepEqual([...byKind.keys()].sort(), ["command:git", "mcp:mcp__docs__find", "skill:demo", "subagent:Explore", "tool:Agent", "tool:Bash", "tool:Skill"]);
  assert.deepEqual(byKind.get("command:git"), {
    kind: "command", name: "git", calls: 3, failed: 1, firstAt: base, lastAt: base + 900, medianMs: 200, agents: 2,
  });
  assert.equal(byKind.get("subagent:Explore")?.medianMs, 1_000);
  const recent = await scanner.usage(base + 650);
  assert.deepEqual(recent.find((item) => item.kind === "command")?.calls, 1);
  assert.equal(recent.some((item) => item.kind === "skill"), false);
});

test("a skill known only from the model calls made for it is one use for each session", async (t) => {
  const { claudePath, scan } = await fixture(t);
  await writeAt(claudePath("s1"), jsonl([
    { ...claudeReply("m1", 9), attributionSkill: "demo" },
    { ...claudeReply("m2", 9), attributionSkill: "demo" },
  ]));
  const items = (await (await scan()).usage()).filter((item) => item.kind === "skill");
  assert.deepEqual(items.map(({ name, calls, medianMs }) => [name, calls, medianMs]), [["demo", 1, null]]);
});

test("refresh reads what was written before it, also while a scan runs", async (t) => {
  const { claudePath, scan } = await fixture(t);
  const use = (id: string) => jsonl([{ type: "assistant", timestamp: NOW, message: { ...claudeReply(id, 1).message, content: [{ type: "tool_use", id: `t-${id}`, name: "Skill", input: { skill: "demo" } }] } }]);
  await writeAt(claudePath("a"), use("m1"));
  await writeAt(claudePath("b"), jsonl([claudeReply("n1", 1)]));
  const scanner = await scan();
  const uses = async () => (await scanner.usage()).find((item) => item.kind === "skill")?.calls;
  assert.equal(await uses(), 1);

  await appendFile(claudePath("a"), use("m2"));
  await scanner.refresh();
  assert.equal(await uses(), 2);

  // Each call comes at another moment of the scans before it.
  const refreshes: Promise<void>[] = [];
  for (let n = 3; n < 23; n += 1) {
    await appendFile(claudePath("a"), use(`m${n}`));
    const written = n;
    refreshes.push(scanner.refresh().then(async () => assert.ok((await uses())! >= written, `use ${written} is not there`)));
    if (n % 3 === 0) await sleep(1);
  }
  await Promise.all(refreshes);
  assert.equal(await uses(), 22);
});

test("callers that wait together share one scan", async (t) => {
  const { claudePath, scan } = await fixture(t);
  await writeAt(claudePath("a"), jsonl([claudeReply("m1", 1)]));
  const scanner = await scan();
  const log = t.mock.method(console, "log", () => {});
  await Promise.all([scanner.refresh(), scanner.refresh(), scanner.refresh()]);
  assert.equal(log.mock.callCount(), 1);
});

test("refresh is refused when something could not be read, and works again after it", async (t) => {
  const { claudePath, dataDir, openCode, scan } = await fixture(t);
  await writeAt(claudePath("a"), jsonl([claudeReply("m1", 1)]));
  const scanner = await scan();
  t.mock.method(console, "error", () => {});

  await appendFile(claudePath("a"), jsonl([claudeReply("m2", 1)]));
  await chmod(claudePath("a"), 0o000);
  await assert.rejects(scanner.refresh(), /1 source could not be read/);
  await chmod(claudePath("a"), 0o600);
  await scanner.refresh();

  const other = new DatabaseSync(join(dataDir, "spend.db"));
  other.exec("BEGIN IMMEDIATE");
  await appendFile(claudePath("a"), jsonl([claudeReply("m4", 1)]));
  await assert.rejects(scanner.refresh(), /not being counted: database is locked/);
  other.exec("ROLLBACK");
  other.close();
  await scanner.refresh();

  await openCode();
  const source = new DatabaseSync(join(dataDir, "..", "xdg", "opencode", "opencode.db"));
  source.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
  await assert.rejects(scanner.refresh(), /1 source could not be read/, "OpenCode is busy");
  source.exec("ROLLBACK");
  source.close();
  await scanner.refresh();

  const last = scanner.refresh();
  scanner.close();
  await assert.rejects(last, /closed/);
  await assert.rejects(scanner.refresh(), /closed/);
});

test("usage is refused while the history could not be read", async (t) => {
  t.mock.method(console, "error", () => {});
  const { dataDir, create } = await fixture(t);
  await mkdir(join(dataDir, "spend.db"));
  await assert.rejects(create().usage(), /not being counted/);
});

test("a version 10 database keeps what is gone, and gets the new columns from what is there", async (t) => {
  const { dataDir, claudePath, scan } = await fixture(t);
  const call = (id: string) => [
    { type: "assistant", timestamp: NOW, message: { ...claudeReply(id, 9).message, content: [{ type: "tool_use", id: `t-${id}`, name: "Bash", input: { command: "git status" } }] } },
    { type: "user", timestamp: NOW, message: { content: [{ type: "tool_result", tool_use_id: `t-${id}`, is_error: true }] } },
  ];
  await writeAt(claudePath("gone"), jsonl(call("m1")));
  await writeAt(claudePath("there"), jsonl(call("m2")));
  (await scan()).close();
  backToVersionTen(join(dataDir, "spend.db"));
  await rm(claudePath("gone"));

  const scanner = await scan();
  const git = (await scanner.usage()).find((item) => item.kind === "command");
  assert.deepEqual([git?.calls, git?.failed], [2, 1]);
  assert.equal((await scanner.report(0)).totals.calls, 2);
});

test("the breakdown has durations, failures, skills, subagents and command lines", async (t) => {
  const { claudePath, agent, scan } = await fixture(t);
  const later = new Date(Date.parse(NOW) + 400).toISOString();
  const use = (id: string, name: string, input: Record<string, unknown>) =>
    ({ type: "assistant", timestamp: NOW, message: { ...claudeReply(id, 9).message, content: [{ type: "tool_use", id, name, input }] } });
  const result = (id: string, failed: boolean) =>
    ({ type: "user", timestamp: later, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: failed }] } });
  await writeAt(claudePath("s"), jsonl([
    { type: "user", uuid: "u", promptId: "p", timestamp: NOW, message: { content: "do it" } },
    use("1", "Bash", { command: "TOKEN=abc make" }), result("1", true),
    use("2", "Skill", { skill: "demo" }), result("2", false),
    use("3", "Agent", { subagent_type: "Explore", model: "haiku" }), result("3", false),
    { type: "assistant", timestamp: later, message: { ...claudeReply("4", 9).message, stop_reason: "end_turn" } },
  ]));
  await agent("a", "claude", "s");
  const report = await (await scan()).report(0);

  const row = (name: string, failed: number) => ({ name, calls: 1, failed, medianMs: 400 });
  assert.deepEqual(report.commandLines, [row("TOKEN=*** make", 1)]);
  assert.deepEqual(report.byBashCommand, [row("make", 1)]);
  assert.deepEqual(report.skillCalls, [row("demo", 0)]);
  assert.deepEqual(report.subagentCalls, [row("Explore · haiku", 0)]);
  assert.deepEqual(report.activity, { toolCalls: 3, failedCalls: 1, turns: 1, turnMs: 400, medianTurnMs: 400 });
  assert.deepEqual([report.agents[0]?.turns, report.agents[0]?.turnMs, report.agents[0]?.toolCalls, report.agents[0]?.failedCalls], [1, 400, 3, 1]);
});

test("a Claude turn is one turn when its transcript grows during it, and when it is read again", async (t) => {
  const { dataDir, claudePath, scan } = await fixture(t);
  const at = (ms: number) => new Date(Date.parse(NOW) + ms).toISOString();
  const prompt = (id: string, ms: number) => ({ type: "user", uuid: `u-${id}`, promptId: id, timestamp: at(ms), message: { content: "do it" } });
  const reply = (id: string, stopReason: string, ms: number) =>
    ({ ...claudeReply(id, 9), timestamp: at(ms), message: { ...claudeReply(id, 9).message, stop_reason: stopReason } });
  const activity = async () => {
    const scanner = await scan();
    const { turns, turnMs } = (await scanner.report(0)).activity;
    scanner.close();
    return [turns, turnMs];
  };
  const path = claudePath("s");
  await writeAt(path, jsonl([prompt("p", 0)]));
  assert.deepEqual(await activity(), [0, null]);
  await appendFile(path, jsonl([reply("m1", "tool_use", 1_000)]));
  assert.deepEqual(await activity(), [1, null]);
  await appendFile(path, jsonl([reply("m2", "end_turn", 2_000)]));
  assert.deepEqual(await activity(), [1, 2_000]);
  await appendFile(path, jsonl([
    reply("m3", "end_turn", 2_500),
    { type: "system", subtype: "turn_duration", uuid: "t", timestamp: at(2_600), durationMs: 1_900 },
  ]));
  assert.deepEqual(await activity(), [1, 2_500]);

  const db = new DatabaseSync(join(dataDir, "spend.db"));
  db.exec("UPDATE files SET size = -1, mtime_ms = -1, offset = 0, turn = NULL");
  db.close();
  assert.deepEqual(await activity(), [1, 2_500]);
  await appendFile(path, jsonl([prompt("q", 9_000), reply("m4", "end_turn", 9_500)]));
  assert.deepEqual(await activity(), [2, 3_000]);
});

test("a failing OpenCode reader does not stop the other readers", async (t) => {
  const { env, claudePath, agent, scan } = await fixture(t);
  await mkdir(join(env.XDG_DATA_HOME, "opencode", "opencode.db"), { recursive: true });
  await writeAt(claudePath("s"), jsonl([claudeReply("m1", 9)]));
  await agent("oc", "opencode", "o");
  t.mock.method(console, "error", () => undefined);
  const scanner = await scan();

  assert.equal((await scanner.report(0)).totals.costUsd, 10);
  assert.deepEqual((await scanner.tokenSummary()).notCounted, ["OpenCode"]);
});

test("pace refreshes every session and takes context from the current one", async (t) => {
  const { claudePath, agent, openCode, scan } = await fixture(t);
  await writeAt(claudePath("old"), jsonl([claudeReply("m1", 9)]));
  const reply = await openCode();
  reply("current", "r1", 3);
  await agent("a", "opencode", "current", { previousSessions: [{ provider: "claude", sessionId: "old" }] });
  const scanner = await scan();

  await appendFile(claudePath("old"), jsonl([claudeReply("m2", 19)]));
  await sleep(5);
  reply("current", "r2", 4);
  const pace = await scanner.agentPace("a");

  assert.equal(pace?.own.costUsd, 10 + 20 + 7);
  assert.equal(pace?.own.calls, 4);
  assert.equal(pace?.context.callsSinceCompaction, 2);
});
