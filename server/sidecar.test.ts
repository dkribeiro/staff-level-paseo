import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { Sidecar, type SidecarPaseo } from "./sidecar.ts";
import { SpendScanner } from "./spend.ts";

const START = Date.parse("2026-12-24T10:00:00.000Z");
const CURSOR = { id: "a", provider: "cursor", cwd: "/w" };
const DONE = { kind: "completed" } as const;

type Page = Awaited<ReturnType<ReturnType<SidecarPaseo["agents"]["ref"]>["timeline"]["refetch"]>>;
type Item = Page["entries"][number]["item"];
type Listener = Parameters<ReturnType<SidecarPaseo["agents"]["ref"]>["timeline"]["subscribe"]>[0];

function call(callId: string, fields: Record<string, unknown> = {}): Item {
  return { type: "tool_call", callId, name: "execute", status: "completed", error: null, detail: { type: "shell", command: "git status" }, ...fields } as Item;
}

async function fixture(t: TestContext, sessionId: string | null = "cursor-session") {
  const home = await mkdtemp(join(tmpdir(), "staff-level-paseo-"));
  const spend = new SpendScanner({ home, dataDir: join(home, "data"), env: {} });
  t.after(async () => {
    spend.close();
    await rm(home, { recursive: true });
  });
  const entries: Array<{ item: Item; turnId?: string; timestamp: string }> = [];
  const listeners = new Set<Listener>();
  let reads = 0;
  let stalled = false;
  const paseo: SidecarPaseo = {
    agents: {
      ref: () => ({
        timeline: {
          async refetch({ direction, cursor } = {}) {
            reads += 1;
            if (stalled) return new Promise<Page>(() => {});
            // As in Paseo with `limit: 1, wholeTurns: true`: one turn, the latest or the one before the cursor.
            const turns = [...new Set(entries.map((entry) => entry.turnId))];
            const last = direction === "before" ? (cursor?.seq ?? 0) - 1 : turns.length - 1;
            return { entries: entries.filter((entry) => entry.turnId === turns[last]), hasOlder: last > 0, startCursor: { epoch: "e", seq: last }, agent: { model: "asked", runtimeInfo: { model: "ran" }, persistence: sessionId ? { sessionId } : null } };
          },
          subscribe(listener) {
            listeners.add(listener);
            return () => void listeners.delete(listener);
          },
        },
      }),
    },
  };
  let now = START;
  const sidecar = new Sidecar({ paseo, spend, now: () => now });
  return {
    home, spend, sidecar, entries, listeners,
    reads: () => reads,
    stall: () => { stalled = true; },
    at: (ms: number) => { now = START + ms; },
    entry: (item: Item, ms: number, turnId = "t") => entries.push({ item, turnId, timestamp: new Date(START + ms).toISOString() }),
    live: (item: Item, ms: number) => {
      for (const listener of listeners) {
        listener({ agentId: "a", event: { type: "timeline", provider: "cursor", item }, timestamp: new Date(START + ms).toISOString() });
      }
    },
  };
}

test("records the turn and the calls of a provider that has no transcript reader", async (t) => {
  const { spend, sidecar, entry, at, live, listeners } = await fixture(t);
  await sidecar.onTurnStarted(CURSOR, "t");
  live(call("1", { status: "running" }), 100);
  entry(call("1"), 400);
  entry(call("2", { status: "failed", error: { message: "x" }, detail: { type: "unknown", input: null, output: null }, mcp: { server: "docs", tool: "find" } }), 500);
  entry(call("3", { name: "task", detail: { type: "sub_agent", subAgentType: "explore" } }), 600);
  at(2_000);
  await sidecar.onTurnEnded(CURSOR, "t", DONE);

  const items = (await spend.usage()).map(({ kind, name, calls, failed, medianMs }) => [kind, name, calls, failed, medianMs]);
  assert.deepEqual(items.sort(), [
    ["command", "git", 1, 0, 300],
    ["mcp", "mcp__docs__find", 1, 1, null],
    ["subagent", "explore", 1, 0, null],
    ["tool", "execute", 1, 0, 300],
    ["tool", "task", 1, 0, null],
  ]);
  assert.deepEqual((await spend.report(0)).activity, { toolCalls: 3, failedCalls: 1, turns: 1, turnMs: 2_000, medianTurnMs: 2_000 });
  assert.deepEqual((await spend.report(0)).agents.map(({ models, tokens }) => [models, tokens.calls]), [[["ran"], 0]]);
  assert.equal(listeners.size, 0);
});

test("the calls of a turn are found when the next turns have started before the read", async (t) => {
  const { spend, sidecar, entry, reads } = await fixture(t);
  entry(call("0"), 50, "earlier");
  entry(call("1"), 100);
  entry(call("2"), 200, "next");
  entry(call("3"), 300, "the one after");
  await sidecar.onTurnEnded(CURSOR, "t", DONE);
  assert.equal((await spend.report(0)).activity.toolCalls, 1);
  assert.equal(reads(), 3);
});

test("a turn keeps its session and model when an older page cannot be read", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const { spend } = await fixture(t);
  const paseo: SidecarPaseo = {
    agents: { ref: () => ({ timeline: {
      refetch: async ({ direction } = {}) => {
        if (direction === "before") throw new Error("connection lost");
        return {
          entries: [{ item: call("2"), turnId: "next", timestamp: new Date(START).toISOString() }],
          hasOlder: true, startCursor: { epoch: "e", seq: 1 },
          agent: { model: "asked", runtimeInfo: { model: "ran" }, persistence: { sessionId: "cursor-session" } },
        };
      },
      subscribe: () => () => {},
    } }) },
  };
  const recorded = t.mock.method(spend, "recordSidecarTurn");
  await new Sidecar({ paseo, spend }).onTurnEnded(CURSOR, "t", DONE);
  assert.equal(recorded.mock.calls[0]?.arguments[0].sessionId, "cursor-session");
  const { activity, agents } = await spend.report(0);
  assert.deepEqual([activity.turns, activity.toolCalls, agents[0]?.models], [1, 0, ["ran"]]);
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /connection lost/);
});

test("a turn without entries does not read the whole timeline", async (t) => {
  const { spend, sidecar, entry, at, reads } = await fixture(t);
  for (let turn = 0; turn < 50; turn += 1) entry(call(`${turn}`), turn, `old ${turn}`);
  at(1_000);
  await sidecar.onTurnStarted(CURSOR, "t");
  await sidecar.onTurnEnded(CURSOR, "t", DONE);
  assert.equal(reads(), 1);
  await sidecar.onTurnEnded(CURSOR, "start not seen", DONE);
  assert.ok(reads() <= 12);
  assert.equal((await spend.report(0)).activity.toolCalls, 0);
});

test("leaves the providers with a transcript reader alone", async (t) => {
  const { spend, sidecar, entry, reads, listeners } = await fixture(t);
  entry(call("1"), 100);
  for (const provider of ["claude", "codex", "opencode", "pi", "omp"]) {
    await sidecar.onTurnStarted({ ...CURSOR, provider }, "t");
    await sidecar.onTurnEnded({ ...CURSOR, provider }, "t", DONE);
  }
  assert.deepEqual([reads(), listeners.size, await spend.usage()], [0, 0, []]);
});

test("a custom provider whose session has a transcript is counted once, whichever comes first", async (t) => {
  const { home, spend, sidecar, entry } = await fixture(t, "s");
  const custom = { ...CURSOR, provider: "my-claude" };
  entry(call("1", { name: "Bash" }), 100);
  await sidecar.onTurnEnded(custom, "t", DONE);
  assert.equal((await spend.usage()).find((item) => item.name === "Bash")?.calls, 1);

  const project = join(home, ".claude", "projects", "p");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "s.jsonl"), `${JSON.stringify({
    type: "assistant", timestamp: new Date(START).toISOString(),
    message: { id: "m", content: [{ type: "tool_use", id: "1", name: "Bash", input: { command: "git status" } }] },
  })}\n`);
  const next = new SpendScanner({ home, dataDir: join(home, "data"), env: {} });
  t.after(() => next.close());
  await next.firstScan();
  assert.equal((await next.usage()).find((item) => item.name === "Bash")?.calls, 1);

  await sidecar.onTurnEnded(custom, "t2", DONE);
  assert.equal((await next.usage()).find((item) => item.name === "Bash")?.calls, 1);
});

test("a turn whose start was not seen has no duration", async (t) => {
  const { spend, sidecar } = await fixture(t, null);
  await sidecar.onTurnEnded(CURSOR, "t", { kind: "failed", error: { message: "x" } });
  assert.deepEqual((await spend.report(0)).activity, { toolCalls: 0, failedCalls: 0, turns: 1, turnMs: null, medianTurnMs: null });
});

test("a turn that starts while the last one is still being read keeps its own start", async (t) => {
  const { spend, sidecar, at, listeners } = await fixture(t);
  await sidecar.onTurnStarted(CURSOR, "t");
  at(1_000);
  const ending = sidecar.onTurnEnded(CURSOR, "t", DONE);
  await sidecar.onTurnStarted(CURSOR, "u");
  await ending;
  assert.equal(listeners.size, 1);
  at(4_000);
  await sidecar.onTurnEnded(CURSOR, "u", DONE);
  assert.equal((await spend.report(0)).activity.turnMs, 4_000);
  assert.equal(listeners.size, 0);
});

test("a timeline that cannot be read still leaves the turn, and stop ends every watch", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const { spend, listeners } = await fixture(t);
  const paseo: SidecarPaseo = {
    agents: { ref: () => ({ timeline: {
      refetch: async () => { throw new Error("connection lost"); },
      subscribe: (listener) => { listeners.add(listener); return () => void listeners.delete(listener); },
    } }) },
  };
  const sidecar = new Sidecar({ paseo, spend });
  await sidecar.onTurnEnded(CURSOR, "t", DONE);
  assert.match(String(logged.mock.calls[0].arguments[0]), /connection lost/);
  assert.equal((await spend.report(0)).activity.turns, 1);

  await sidecar.onTurnStarted(CURSOR, "u");
  assert.equal(listeners.size, 1);
  sidecar.stop();
  assert.equal(listeners.size, 0);
});

test("a turn is still recorded when its timeline does not answer", async (t) => {
  t.mock.method(console, "error", () => {});
  const { spend, sidecar, stall, at } = await fixture(t);
  await sidecar.onTurnStarted(CURSOR, "t");
  stall();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  at(2_000);
  const ended = sidecar.onTurnEnded(CURSOR, "t", DONE);
  t.mock.timers.tick(10_000);
  await ended;
  assert.deepEqual((await spend.report(0)).activity, { toolCalls: 0, failedCalls: 0, turns: 1, turnMs: 2_000, medianTurnMs: 2_000 });
});
