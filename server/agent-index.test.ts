import assert from "node:assert/strict";
import test from "node:test";

import { accountOf, descendantsOf, indexAgents, notCountedProviders } from "./agent-index.ts";
import type { ReaderStatus } from "./opencode-spend.ts";
import type { TranscriptKind } from "./transcripts.ts";

function agent(id: string, provider: string, sessionId: string | null, extra: Record<string, unknown> = {}) {
  return {
    id,
    provider,
    title: id,
    lastActivityAt: "2026-12-20T00:00:00.000Z",
    persistence: sessionId ? { provider, sessionId } : null,
    ...extra,
  };
}

test("a session in previousSessions still belongs to its agent", () => {
  const index = indexAgents([agent("a", "opencode", "new", { previousSessions: [{ provider: "claude", sessionId: "old" }] })]);

  assert.equal(index.bySession.get("old")?.id, "a");
  assert.deepEqual(index.byId.get("a")?.sessions, ["old", "new"]);
  assert.equal(index.byId.get("a")?.currentSession, "new");
});

test("the current session wins over another agent's previous one, in either order", () => {
  const current = agent("current", "claude", "shared");
  const former = agent("former", "codex", "own", { previousSessions: [{ sessionId: "shared" }] });

  for (const records of [[current, former], [former, current]]) {
    const index = indexAgents(records);
    assert.equal(index.bySession.get("shared")?.id, "current");
    assert.deepEqual(index.byId.get("former")?.sessions, ["own"]);
  }
});

test("keeps agents without a session and skips records that identify nothing", () => {
  const index = indexAgents([
    null,
    "text",
    [],
    { provider: "claude" },
    agent("bare", "cursor", null, { previousSessions: "broken", labels: 3 }),
    { persistence: { sessionId: "only-session" } },
  ]);

  assert.deepEqual([...index.byId.keys()], ["bare", "only-session"]);
  assert.deepEqual(index.byId.get("bare")?.sessions, []);
  assert.equal(index.byId.get("bare")?.currentSession, null);
  assert.equal(index.byId.get("only-session")?.provider, "unknown");
  assert.equal(index.byId.get("only-session")?.lastActivityAt, 0);
});

test("lists every descendant once, even in a parent cycle", () => {
  const child = (id: string, parent: string) => agent(id, "claude", id, { labels: { "paseo.parent-agent-id": parent } });
  const index = indexAgents([child("a", "c"), child("b", "a"), child("c", "b")]);

  assert.deepEqual(descendantsOf(index, "a").map((entry) => entry.id), ["b", "c"]);
});

test("keeps the session files of Pi and Oh My Pi handles", () => {
  const index = indexAgents([agent("a", "claude", "new", {
    previousSessions: [
      { provider: "pi", sessionId: "p", nativeHandle: "/elsewhere/p.jsonl" },
      { provider: "claude", sessionId: "c", nativeHandle: "c" },
    ],
  })]);

  assert.deepEqual(index.byId.get("a")?.transcripts, [{ kind: "pi", path: "/elsewhere/p.jsonl", sessionId: "p" }]);
});

test("an account is the vendor when set, else the reader", () => {
  assert.equal(accountOf("opencode", "opencode-go"), "opencode-go");
  assert.equal(accountOf("claude", ""), "claude");
});

test("names the providers it cannot count", () => {
  const index = indexAgents([
    agent("claude", "claude", "s-claude"),
    agent("opencode", "opencode", "s-opencode"),
    agent("cursor", "cursor", "s-cursor", { previousSessions: [{ sessionId: "s-before-cursor" }] }),
    agent("copilot", "copilot", "s-copilot", { lastActivityAt: "2026-01-01T00:00:00.000Z" }),
    agent("router", "custom-claude", "s-router"),
    agent("router-idle", "custom-claude", "s-router-idle"),
  ]);
  const since = Date.parse("2026-12-01T00:00:00.000Z");
  const sessions = new Set(["s-claude", "s-opencode", "s-router", "s-before-cursor"]);
  const readers = new Map<TranscriptKind, ReaderStatus>([["claude", "ok"], ["opencode", "ok"], ["codex", "ok"]]);

  assert.deepEqual(notCountedProviders(index, sessions, readers, since), ["cursor"]);
  for (const status of ["unsupported", "missing"] as const) {
    const broken = new Map(readers).set("opencode", status);
    assert.deepEqual(notCountedProviders(index, new Set(["s-claude", "s-router"]), broken, since), ["OpenCode", "cursor"]);
  }
});

test("an agent of a working reader with no spend yet is not listed", () => {
  const index = indexAgents([agent("codex", "codex", "s")]);
  const readers = new Map<TranscriptKind, ReaderStatus>([["codex", "ok"]]);

  assert.deepEqual(notCountedProviders(index, new Set(), readers, 0), []);
});
