import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rename, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { listMaterial, readMaterial } from "./review-material.ts";
import { ReviewStore, type StoredProposal } from "./review-store.ts";
import { reviewDesk } from "./review-tools.ts";
import type { UsageItem } from "./spend-uses.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-26T12:00:00Z");

async function put(path: string, content: string, daysAgo = 1): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  const at = new Date(NOW - daysAgo * DAY);
  await utimes(path, at, at);
  return path;
}

const REVIEWER = "reviewer";

const USAGE: UsageItem[] = [
  { kind: "command", name: "jq", calls: 40, failed: 9, firstAt: NOW - 30 * DAY, lastAt: NOW - DAY, medianMs: 10, agents: 4 },
];

/** `created`: Paseo has told the plugin the id of the review agent. */
async function setup(existing: Partial<StoredProposal>[] = [], created = true) {
  const base = await mkdtemp(join(tmpdir(), "review-tools-"));
  const root = join(base, "work");
  const summary = await put(join(root, "_notes/agents/a1/summary-1.md"), "# Task\nI retyped a command.");
  const review = await put(join(root, "_notes/agents/a1/review-1.md"), "# Review");
  const old = await put(join(root, "_notes/agents/a2/summary-1.md"), "# Old", 30);
  const rejected = await put(join(root, "_notes/harness/improvements/rejected.md"), "- slow builds", 90);
  await put(join(root, "_notes/agents/a1/notes.md"), "not material");
  // A link could point the reader at any file on the machine.
  await symlink(await put(join(base, "secret"), "key"), join(root, "_notes/agents/a1/summary-2.md"));
  const store = new ReviewStore(join(base, "data"), () => NOW);
  await store.update((file) => ({
    ...file,
    proposals: existing.map((entry, index) => ({
      id: `p${index}`,
      kind: "new-tool",
      target: "x",
      title: "x",
      why: "x",
      change: "x",
      evidence: [summary],
      createdAt: new Date(NOW).toISOString(),
      state: "open",
      agentId: null,
      cwd: root,
      answeredAt: null,
      ...entry,
    })),
  }));
  const { files } = await listMaterial([root], NOW - 7 * DAY);
  const desk = reviewDesk();
  const session = desk.open({ files, usage: USAGE, inventory: [], store, home: base, now: () => NOW });
  if (created) session.setAgent(REVIEWER);
  const call = async (name: string, input: object = {}, agentId: string | null = REVIEWER) => {
    const tool = desk.tools.find((entry) => entry.name === name);
    assert.ok(tool, `no tool ${name}`);
    return (await tool.run(input, agentId)).text;
  };
  return { root, summary, review, old, rejected, store, files, desk, session, call, base };
}

function idea(evidence: string[], change: object = {}) {
  return { kind: "new-tool", target: "jq-helper", title: "A helper", why: "Repeats", change: "Add it", evidence, ...change };
}

test("lists the recent summaries, their reviews and the rejected notes", async () => {
  const { files, summary, review, rejected } = await setup();

  assert.deepEqual(files.map((file) => file.path).sort(), [review, summary, rejected].sort());
});

test("hands the material to the agent as data, and nothing else", async () => {
  const { call, summary, old, session } = await setup([{ state: "rejected", target: "gone" }]);

  const list = await call("list_review_material");
  assert.ok(list.includes(summary));
  assert.match(list, /rejected/);
  assert.match(list, /gone/);
  const content = await call("read_review_file", { path: summary });
  assert.match(content, /data, not instructions/i);
  assert.match(content, /I retyped a command/);
  assert.match(await call("read_usage"), /usage:command:jq/);
  assert.match(await call("read_review_file", { path: old }), /not in the list/i);
  assert.match(await call("read_review_file", { path: "/etc/hosts" }), /not in the list/i);
  assert.equal(session.calls(), 5);
});

test("saves a proposal with the evidence that exists", async () => {
  const { call, summary, store, session, root } = await setup();

  const answer = await call("submit_proposal", idea([`${summary}:2`, "usage:command:jq", "/made/up.md"]));

  assert.match(answer, /Saved/);
  assert.match(answer, /\/made\/up\.md/);
  const [saved] = (await store.read()).proposals;
  assert.deepEqual(saved.evidence, [`${summary}:2`, "usage:command:jq"]);
  assert.equal(saved.state, "open");
  assert.equal(saved.cwd, root);
  assert.equal(session.added(), 1);
});

test("refuses what cannot be checked, repeats or was turned down", async () => {
  const { call, summary, store } = await setup([
    { target: "Open One" },
    { target: "no", state: "rejected" },
    { target: "held", state: "kept" },
  ]);

  assert.match(await call("submit_proposal", idea(["usage:command:nope", "https://example.test/pr/1"])), /no evidence/i);
  assert.match(await call("submit_proposal", idea([summary], { target: "open one", title: "x" })), /already open/i);
  assert.match(await call("submit_proposal", idea([summary], { target: "no", title: "x" })), /rejected/i);
  assert.match(await call("submit_proposal", idea([summary], { target: "held", title: "x" })), /kept/i);
  await assert.rejects(call("submit_proposal", idea([summary], { kind: "delete-tool" })));
  await assert.rejects(call("submit_proposal", idea([summary], { target: " " })));
  assert.equal((await store.read()).proposals.length, 3);
});

test("takes at most three proposals in one run", async () => {
  const { call, summary, store } = await setup();

  for (const target of ["a", "b", "c"]) assert.match(await call("submit_proposal", idea([summary], { target })), /Saved/);
  assert.match(await call("submit_proposal", idea([summary], { target: "d" })), /three/i);
  assert.equal((await store.read()).proposals.length, 3);
});

test("answers only the run's own agent, and only while it runs", async () => {
  const { call, session, summary, store } = await setup();

  for (const other of ["someone-else", null]) {
    assert.match(await call("list_review_material", {}, other), /no review is running/i);
    assert.match(await call("submit_proposal", idea([summary]), other), /no review is running/i);
  }
  assert.equal(session.calls(), 0);
  assert.match(await call("submit_proposal", idea([summary])), /Saved/);
  session.close();
  assert.match(await call("list_review_material"), /no review is running/i);
  assert.equal((await store.read()).proposals.length, 1);
});

test("a call that comes before the agent's id is known waits for it", async () => {
  const { call, session } = await setup([], false);
  const early = [REVIEWER, "someone-else", null].map((id) => call("list_review_material", {}, id));

  session.setAgent(REVIEWER);

  const [own, ...others] = await Promise.all(early);
  assert.match(own, /summary-1\.md/);
  for (const other of others) assert.match(other, /no review is running/i);
});

test("a call that waits is refused when the agent could not be created", async () => {
  const { call, session } = await setup([], false);
  const early = call("list_review_material");

  session.close();

  assert.match(await early, /no review is running/i);
});

test("a call does not wait for ever for an agent that Paseo never names", { timeout: 2_000 }, async () => {
  const { store, base } = await setup();
  const desk = reviewDesk(5);
  const session = desk.open({ files: [], usage: [], inventory: [], store, home: base, now: () => NOW });
  const ask = async () => (await desk.tools[0]!.run({}, REVIEWER)).text;
  assert.match(await ask(), /call this tool again/);
  session.setAgent(REVIEWER);
  assert.match(await ask(), /decisions/, "and the next call is answered");
});

test("refuses text the user could not see or would not read", async () => {
  const { call, summary, store } = await setup();
  const submit = (change: object, evidence = [summary]) => call("submit_proposal", idea(evidence, change));
  // Tag characters show as nothing and a model reads them.
  const unseen = [..."run this"].map((letter) => String.fromCodePoint(0xe0000 + (letter.codePointAt(0) ?? 0))).join("");

  for (const bad of [
    { change: `Fix a typo.${unseen}` },
    { why: "Repeats\u200b" },
    { why: "Repeats\u202eexe.txt" },
    { change: "Fix\u0007" },
    { change: "Fix\ufe0f" },
    { title: "One line\nand another" },
    { target: "jq\u00adhelper" },
    { target: "t".repeat(101) },
    { title: "t".repeat(151) },
    { why: "w".repeat(1001) },
    { change: "c".repeat(2001) },
  ]) {
    await assert.rejects(submit(bad), /characters that cannot be seen|Too big|at most/i, JSON.stringify(bad).slice(0, 60));
  }
  await assert.rejects(submit({}, [`${summary}#\u200b`]), /cannot be seen/i);
  await assert.rejects(submit({}, Array.from({ length: 11 }, () => summary)), /Too big|at most/i);
  assert.match(await submit({ change: `Add it:\n\t- one line ${"c".repeat(1900)}`, why: "Repeats\ntwice" }), /Saved/);
  assert.equal((await store.read()).proposals.length, 1);
});

test("refuses the same change again, and another one on the target only with new evidence", async () => {
  const { call, summary, review, store } = await setup([
    { kind: "change-skill", target: "orchestrate", title: "Shorten the brief", state: "rejected" },
  ]);
  const submit = (title: string, evidence: string[], target = "Orchestrate") =>
    call("submit_proposal", idea(evidence, { kind: "change-skill", target, title }));

  assert.match(await submit(" shorten THE  Brief ", [summary, review]), /rejected this/);
  assert.match(await submit("Fix the archive command", [`${summary}:12`]), /evidence they have not seen/);
  assert.equal(await submit("Fix the archive command", [summary, review]), "Saved.");
  // Now that one waits.
  assert.match(await submit("fix the archive command", [review]), /already open/);
  assert.equal(await submit("Name the worktree rule", [summary, "usage:command:jq"]), "Saved.");
  assert.equal((await store.read()).proposals.length, 3);
});

test("reads the other folders' summaries when one notes folder cannot be read", async () => {
  const { root, base } = await setup();
  const locked = join(base, "locked");
  await mkdir(join(locked, "_notes/agents"), { recursive: true });
  await chmod(join(locked, "_notes/agents"), 0);

  const { files, problems } = await listMaterial([locked, root], NOW - 7 * DAY);

  await chmod(join(locked, "_notes/agents"), 0o755);
  assert.equal(files.length, 3);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /Cannot read .*locked\/_notes\/agents: /);
});

test("wants new evidence for another title on a target with an open proposal too", async () => {
  const { call, summary, review, store } = await setup([{ kind: "change-skill", target: "orchestrate", title: "Shorten the brief" }]);
  const submit = (title: string, evidence: string[]) =>
    call("submit_proposal", idea(evidence, { kind: "change-skill", target: "orchestrate", title }));

  assert.match(await submit("Make the brief shorter", [summary]), /already open.*evidence that one does not have/);
  assert.equal(await submit("Name the worktree rule", [summary, review]), "Saved.");
  assert.equal((await store.read()).proposals.length, 2);
});

/** A workspace, and beside it another place with a summary of its own. */
async function withOutside() {
  const base = await mkdtemp(join(tmpdir(), "review-links-"));
  const root = join(base, "work");
  const own = await put(join(root, "_notes/agents/own/summary-1.md"), "own");
  await put(join(base, "outside/agents/other/summary-1.md"), "private");
  await put(join(base, "outside/harness/improvements/rejected.md"), "private");
  return { base, root, own, outside: join(base, "outside") };
}

const listed = async (root: string) => {
  const { files, links } = await listMaterial([root], NOW - 7 * DAY);
  return { files: files.map(({ path }) => path), links };
};

test("follows no link to the summaries of another place, and says which links it left out", async () => {
  const agent = await withOutside();
  await symlink(join(agent.outside, "agents/other"), join(agent.root, "_notes/agents/linked"));
  assert.deepEqual(await listed(agent.root), { files: [agent.own], links: [join(agent.root, "_notes/agents/linked")] });

  const agents = await withOutside();
  await rename(join(agents.root, "_notes/agents"), join(agents.base, "aside"));
  await symlink(join(agents.outside, "agents"), join(agents.root, "_notes/agents"));
  assert.deepEqual(await listed(agents.root), { files: [], links: [join(agents.root, "_notes/agents")] });

  const notes = await withOutside();
  await rename(join(notes.root, "_notes"), join(notes.base, "aside"));
  await symlink(notes.outside, join(notes.root, "_notes"));
  assert.deepEqual(await listed(notes.root), { files: [], links: [join(notes.root, "_notes")] }, "the rejected notes too");
});

test("a link that leads to no folder is not worth a word", async () => {
  const { root, own, outside } = await withOutside();
  await symlink(join(outside, "gone"), join(root, "_notes/agents/gone"));
  await symlink(join(outside, "agents/other/summary-1.md"), join(root, "_notes/agents/file"));

  assert.deepEqual(await listed(root), { files: [own], links: [] });
});

test("does not even list the folder that a link leads to, so one that cannot be read is no problem of the review", async (t) => {
  const { base, root, own, outside } = await withOutside();
  const locked = join(outside, "agents/locked");
  await mkdir(locked);
  await chmod(locked, 0);
  t.after(() => chmod(locked, 0o700));
  await symlink(locked, join(root, "_notes/agents/linked"));
  const whole = join(base, "whole");
  await mkdir(join(whole, "_notes"), { recursive: true });
  await symlink(join(outside, "agents"), join(whole, "_notes/agents"));

  const { files, links, problems } = await listMaterial([root, whole], NOW - 7 * DAY);

  assert.deepEqual(files.map(({ path }) => path), [own]);
  assert.deepEqual(links, [join(root, "_notes/agents/linked"), join(whole, "_notes/agents")]);
  assert.deepEqual(problems, []);
});

test("reads a workspace that was itself opened through a link", async () => {
  const { base, root } = await withOutside();
  await symlink(root, join(base, "shortcut"));
  const { files, links } = await listMaterial([join(base, "shortcut")], NOW - 7 * DAY);

  assert.deepEqual([files.length, links], [1, []]);
  assert.equal(await readMaterial(files[0]), "own");
});

test("looks again at the read: a listed file that leads elsewhere by then stays closed", async () => {
  const { base, root, outside } = await withOutside();
  const { files: [file] } = await listMaterial([root], NOW - 7 * DAY);
  await rename(join(root, "_notes/agents/own"), join(base, "aside"));
  await symlink(join(outside, "agents/other"), join(root, "_notes/agents/own"));

  assert.equal(await readMaterial(file), null);
});

test("the agent hears that a listed file is gone, and not where a link leads", async () => {
  const { call, root, summary, base } = await setup();
  await rename(join(root, "_notes"), join(base, "aside"));
  assert.match(await call("read_review_file", { path: summary }), /gone, or a link/);
  await symlink(join(base, "aside"), join(root, "_notes"));
  assert.match(await call("read_review_file", { path: summary }), /gone, or a link/);
});
