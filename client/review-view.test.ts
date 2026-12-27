import assert from "node:assert/strict";
import { test } from "node:test";
import type { Proposal } from "../shared/features.ts";
import {
  acceptText,
  answersFor,
  evidenceLink,
  keepLabel,
  kindLabel,
  nextRunText,
  proposalsIn,
  runBlocker,
} from "./review-view.ts";

const proposal: Proposal = {
  id: "1",
  kind: "new-skill",
  target: "x",
  title: "Add x",
  why: "because",
  change: "write it",
  evidence: [],
  createdAt: "2026-12-01T00:00:00.000Z",
  state: "open",
  agentId: null,
};

const DAY_MS = 86_400_000;
const now = Date.parse("2026-12-10T00:00:00.000Z");
const date = (value: string) => `<${value.slice(0, 10)}>`;
const scheduled = {
  enabled: true,
  hasModel: true,
  lastRunAt: "2026-12-08T00:00:00.000Z",
  installedAt: "2026-11-01T00:00:00.000Z",
  now,
  date,
};

test("proposals of one state come newest first", () => {
  const list = proposalsIn([
    proposal,
    { ...proposal, id: "2", createdAt: "2026-12-05T00:00:00.000Z" },
    { ...proposal, id: "3", state: "accepted" },
  ], "open");
  assert.deepEqual(list.map(({ id }) => id), ["2", "1"]);
});

test("only an unused item can be kept forever", () => {
  assert.deepEqual(answersFor("new-skill"), ["accept", "reject"]);
  assert.deepEqual(answersFor("change-tool"), ["accept", "reject"]);
  assert.deepEqual(answersFor("delete-skill"), ["accept", "reject", "keep"]);
  assert.deepEqual(answersFor("delete-tool"), ["accept", "reject", "keep"]);
});

test("kinds and kept items are said in words", () => {
  assert.equal(kindLabel("delete-tool"), "Delete an unused tool");
  assert.equal(keepLabel("skill:agent-summary"), "Skill: agent-summary");
  assert.equal(keepLabel("tool:a:b"), "Tool: a:b");
  assert.equal(keepLabel("odd"), "odd");
});

test("the next run is said for every situation", () => {
  assert.equal(nextRunText({ ...scheduled, enabled: false }), "Not scheduled: the weekly review is off.");
  assert.equal(nextRunText({ ...scheduled, hasModel: false }), "Not scheduled: no model chosen.");
  assert.equal(nextRunText(scheduled), "<2026-12-15>");
  assert.match(nextRunText({ ...scheduled, lastRunAt: new Date(now - 8 * DAY_MS).toISOString() }), /^Due/);
  // Before the first run, the week counts from the installation.
  assert.equal(nextRunText({ ...scheduled, lastRunAt: null, installedAt: "2026-12-09T00:00:00.000Z" }), "<2026-12-16>");
});

test("a review cannot be started without a model or while one runs", () => {
  assert.match(runBlocker({ running: false, hasModel: false }) ?? "", /Choose a model/);
  assert.match(runBlocker({ running: true, hasModel: true }) ?? "", /running/);
  assert.equal(runBlocker({ running: false, hasModel: true }), null);
});

test("evidence links where the client can open it", () => {
  const id = "44444444-2222-4333-8444-555555555555";
  assert.deepEqual(evidenceLink("https://example.com/a"), { kind: "url", href: "https://example.com/a" });
  assert.deepEqual(evidenceLink(id), { kind: "agent", agentId: id });
  assert.deepEqual(evidenceLink(`agent:${id}`), { kind: "agent", agentId: id });
  assert.deepEqual(evidenceLink(`/w/_notes/agents/${id}/summary-1.md`), { kind: "agent", agentId: id });
  assert.deepEqual(evidenceLink(`/w/_notes/agents/${id}/review-2.md:14`), { kind: "agent", agentId: id });
  assert.deepEqual(evidenceLink("usage:skill:orchestrate"), { kind: "text" });
  assert.deepEqual(evidenceLink("/some/skills/x"), { kind: "text" });
  assert.deepEqual(evidenceLink(`see https://example.com/a and more`), { kind: "text" });
});

test("the text beside Accept promises a question only for an agent that asks", () => {
  assert.equal(
    acceptText(true),
    "Accept starts an agent on your chosen model, in the provider's normal asking mode, that makes this change. Reject means it is not proposed again.",
  );
  assert.equal(
    acceptText(false),
    "Accept starts an agent on your chosen model that makes this change. This provider may change files without asking you first. Reject means it is not proposed again.",
  );
});
