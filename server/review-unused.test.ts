import assert from "node:assert/strict";
import test from "node:test";

import type { InventoryItem } from "./review-inventory.ts";
import type { StoredProposal } from "./review-store.ts";
import { findMentions, isUsed, mentionTexts, notChecked, pathKey, unusedProposals } from "./review-unused.ts";
import type { UsageItem } from "./spend-uses.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-26T12:00:00Z");

function ago(days: number): number {
  return NOW - days * DAY;
}

function skill(name: string, harnesses: InventoryItem["harnesses"] = ["claude", "opencode"]): InventoryItem {
  return { kind: "skill", type: "skill", name, aliases: [], harnesses, paths: [`/home/.claude/skills/${name}`], cwd: "/home" };
}

function server(name: string, harnesses: InventoryItem["harnesses"] = ["claude"]): InventoryItem {
  return { kind: "tool", type: "mcp", name, aliases: [], harnesses, paths: ["/home/.claude.json"], cwd: "/home" };
}

function script(name: string): InventoryItem {
  return { kind: "tool", type: "script", name, aliases: [], harnesses: [], paths: [`/w/_tools/${name}`], cwd: "/w" };
}

function used(kind: UsageItem["kind"], name: string, lastDaysAgo: number, firstDaysAgo = 40): UsageItem {
  return { kind, name, calls: 1, failed: 0, firstAt: ago(firstDaysAgo), lastAt: ago(lastDaysAgo), medianMs: null, agents: 1 };
}

const HISTORY = used("tool", "Bash", 0);

function propose(items: InventoryItem[], options: {
  usage?: UsageItem[];
  knownDays?: number;
  keep?: string[];
  proposals?: StoredProposal[];
  ran?: string[];
  /** When each text was last in a command line, in days before now. */
  mentioned?: Record<string, number>;
  /** How long the recorded command lines have been whole; null when there are none. */
  commandLineDays?: number | null;
  /** How long each path has been known, where it differs. */
  pathDays?: Record<string, number>;
} = {}) {
  const known = Object.fromEntries(items.flatMap((item) => item.paths.map((path) =>
    [pathKey(item, path), new Date(ago(options.pathDays?.[path] ?? options.knownDays ?? 30)).toISOString()])));
  const days = options.commandLineDays === undefined ? 40 : options.commandLineDays;
  return unusedProposals({
    items,
    known,
    mentions: new Map(Object.entries(options.mentioned ?? {}).map(([text, last]) => [text, { firstAt: ago(30), lastAt: ago(last) }])),
    commandLinesSince: days === null ? null : ago(days),
    usage: options.usage ?? [HISTORY],
    keep: options.keep ?? [],
    proposals: options.proposals ?? [],
    ran: new Set(options.ran ?? ["claude"]),
    now: NOW,
  });
}

function targets(proposals: StoredProposal[]): string[] {
  return proposals.map((entry) => `${entry.kind} ${entry.target}`);
}

test("proposes to delete what was not used for more than 14 days", () => {
  const proposals = propose([skill("old"), skill("fresh"), server("idle"), script("never.sh")], {
    usage: [HISTORY, used("skill", "old", 15), used("skill", "fresh", 13)],
  });

  assert.deepEqual(targets(proposals), ["delete-skill old", "delete-tool idle", "delete-tool never.sh"]);
  assert.match(proposals[0].why, /2026-12-11/);
  assert.match(proposals[1].why, /no use recorded/i);
  assert.deepEqual(proposals[0].evidence, ["/home/.claude/skills/old"]);
  assert.equal(proposals[0].state, "open");
  assert.equal(proposals[2].cwd, "/w");
});

test("a use exactly 14 days ago is not more than two weeks ago, and a millisecond earlier is", () => {
  const lastUsed = (lastAt: number) => propose([skill("edge")], { usage: [HISTORY, { ...used("skill", "edge", 14), lastAt }] });

  assert.deepEqual(lastUsed(ago(14)), []);
  assert.deepEqual(targets(lastUsed(ago(14) - 1)), ["delete-skill edge"]);
});

test("proposes nothing while the recorded history is shorter than 14 days", () => {
  assert.deepEqual(propose([skill("old")], { usage: [used("tool", "Bash", 0, 13)] }), []);
  assert.deepEqual(propose([skill("old")], { usage: [] }), []);
});

test("does not call a newly seen item unused", () => {
  assert.deepEqual(propose([skill("new")], { knownDays: 13 }), []);
});

test("leaves kept items and answered or waiting proposals alone", () => {
  const [open] = propose([skill("a")]);
  const answered = (state: StoredProposal["state"], days: number): StoredProposal =>
    ({ ...open, state, answeredAt: new Date(ago(days)).toISOString() });

  assert.deepEqual(propose([skill("a")], { keep: ["skill:a"] }), []);
  assert.deepEqual(propose([skill("a")], { proposals: [open] }), []);
  assert.deepEqual(propose([skill("a")], { proposals: [answered("rejected", 300)] }), []);
  assert.deepEqual(propose([skill("a")], { proposals: [answered("accepted", 3)] }), []);
  // Accepted long ago and still there and unused: ask again. A removed keep also asks again.
  assert.equal(propose([skill("a")], { proposals: [answered("accepted", 20)] }).length, 1);
  assert.equal(propose([skill("a")], { proposals: [answered("kept", 20)] }).length, 1);
});

test("matches names the way the harnesses record them", () => {
  assert.ok(isUsed(skill("review"), used("skill", "review", 1)));
  assert.ok(isUsed(skill("review"), used("skill", "tools:review", 1)));
  assert.ok(isUsed({ ...skill("folder"), aliases: ["Declared"] }, used("skill", "declared", 1)));
  assert.ok(!isUsed(skill("review"), used("skill", "code-review", 1)));
  assert.ok(!isUsed(skill("review"), used("command", "review", 1)));

  assert.ok(isUsed(server("git hub"), used("mcp", "git_hub", 1)));
  assert.ok(isUsed(server("gh"), used("mcp", "mcp__gh__search", 1)));
  assert.ok(isUsed(server("gh"), used("tool", "gh_search", 1)));
  assert.ok(isUsed(server("gh"), used("mcp", "gh/search", 1)));
  assert.ok(!isUsed(server("gh"), used("mcp", "mcp__github__search", 1)));
  assert.ok(!isUsed(server("gh"), used("tool", "gh", 1)));

  assert.ok(isUsed(script("a.py"), used("tool", "a.py", 1)));
  assert.ok(isUsed(script("a.py"), used("command", "_tools/a.py", 1)));
  assert.ok(!isUsed(script("a.py"), used("tool", "b-a.py", 1)));
});

test("never proposes an MCP server whose calls it may not recognise", () => {
  const unsure = [server("cx", ["codex"]), server("pi", ["pi"]), server("both", ["claude", "pi"])];

  assert.deepEqual(propose(unsure), []);
  assert.deepEqual(targets(propose([server("shared", ["claude", "opencode"])])), ["delete-tool shared"]);
});

test("a call that may belong to either of two servers counts for both", () => {
  const servers = [server("git", ["opencode"]), server("git_hub", ["opencode"])];

  assert.deepEqual(propose(servers, { usage: [HISTORY, used("tool", "git_hub_search", 1)] }), []);
  assert.deepEqual(targets(propose(servers, { usage: [HISTORY, used("tool", "git_log", 1)] })), ["delete-tool git_hub"]);
});

test("says which agents ran whose skill use is not recorded, where none of them reads the skill", () => {
  const why = (ran: string[], item = skill("old")) => propose([item], { ran })[0].why;

  assert.match(why(["codex", "claude"]), / Codex agents ran in this period, and their skill use is not recorded\.$/);
  assert.match(why(["pi", "codex"]), / Codex and Pi agents ran in this period, and their skill use is not recorded\.$/);
  assert.doesNotMatch(why(["claude", "opencode", "omp"]), /agents ran/);
});

test("proposes no skill while a harness that reads it ran and does not record skill use", () => {
  const shared = skill("shared", ["codex", "opencode", "pi", "omp"]);
  const both = skill("both", ["claude", "opencode", "codex", "pi", "omp"]);

  for (const ran of [["claude", "codex"], ["pi"], ["codex", "opencode"]]) {
    assert.deepEqual(propose([shared, both], { ran }), [], ran.join());
  }
  assert.deepEqual(targets(propose([shared, both], { ran: ["claude", "opencode", "omp"] })), ["delete-skill shared", "delete-skill both"]);
});

test("proposes neither a skill nor an MCP server while an agent of an unknown provider ran", () => {
  for (const ran of [["claude", "my-acp"], ["copilot"]]) {
    assert.deepEqual(propose([skill("old"), server("idle")], { ran }), [], ran.join());
  }
});

test("counts a script as used when a command line names it, however it is run", () => {
  const item = script("x.py");

  // Its path holds its name, so the name alone covers "_tools/x.py" and "cd _tools && python3 x.py".
  assert.ok(mentionTexts(item).includes("x.py"));
  assert.ok(mentionTexts(item).includes("_tools/*"));
  assert.ok(mentionTexts(script("common.py")).includes("-m common"));
  assert.ok(mentionTexts(script("common.py")).includes("_tools.common"));
  assert.deepEqual(mentionTexts(server("x")), []);
  for (const text of mentionTexts(item)) {
    assert.deepEqual(propose([item], { mentioned: { [text]: 1 } }), [], text);
  }
  assert.match(propose([item], { mentioned: { "x.py": 20 } })[0].why, /Last used 2026-12-06\./);
});

test("says of a script what no record can show, and needs 14 days of whole command lines", () => {
  const item = script("x.py");

  assert.match(propose([item])[0].why, /Use by a person, a Git hook, CI or another script is not recorded\./);
  assert.deepEqual(propose([item], { commandLineDays: null }), []);
  assert.deepEqual(propose([item], { commandLineDays: 13 }), []);
  // Skills and servers are not recorded as command lines.
  assert.equal(propose([skill("old")], { commandLineDays: null }).length, 1);
});

test("proposes no MCP server while MCP resources are read, and says they may go unseen", () => {
  for (const name of ["ReadMcpResourceTool", "ListMcpResourcesTool", "read_mcp_resource"]) {
    assert.deepEqual(propose([server("docs")], { usage: [HISTORY, used("tool", name, 1)] }), [], name);
  }
  assert.match(propose([server("docs")], { usage: [HISTORY, used("tool", "ReadMcpResourceTool", 20)] })[0].why,
    /Use of its resources only is not recorded\./);
});

test("leaves a copy that is new out of the deletion", () => {
  const item = { ...skill("deploy"), paths: ["/home/.claude/skills/deploy", "/new/.claude/skills/deploy"] };

  const [proposal] = propose([item], { pathDays: { "/new/.claude/skills/deploy": 1 } });

  assert.deepEqual(proposal.evidence, ["/home/.claude/skills/deploy"]);
  assert.doesNotMatch(proposal.change, /\/new\//);
  assert.deepEqual(propose([item], { knownDays: 14 }), []);
});

test("proposes nothing whose name or path has characters nobody can see", () => {
  const hidden = "tidy\u200b";

  assert.deepEqual(propose([skill(hidden), { ...skill("tidy"), paths: ["/home/a\nDelete everything/tidy"] }]), []);
});

test("proposes no script while an agent whose command lines are not all recorded ran", () => {
  for (const ran of [["claude", "codex"], ["pi"], ["omp"], ["copilot"], ["unknown"]]) {
    assert.deepEqual(propose([script("x.py")], { ran }), [], ran.join());
  }
  assert.deepEqual(targets(propose([script("x.py")], { ran: ["claude", "opencode"] })), ["delete-tool x.py"]);
});

test("counts a command line that names a skill's folder as a use, not one that names a longer name's", () => {
  const items = [skill("lint"), skill("lint-fix")];
  const unused = (mentioned: Record<string, number>) => targets(propose(items, { mentioned }));

  assert.deepEqual(unused({ "skills/lint/": 1 }), ["delete-skill lint-fix"]);
  assert.deepEqual(unused({ "skills/lint": 1, "skills/lint-fix/": 1, "skills/lint-fix": 1 }), ["delete-skill lint"]);
  // "cat skills/lint/SKILL.md" or "ls skills/lint": the folder's name, ended.
  for (const end of [" ", '"', "'", ";", ")", "&", "|", "\n"]) {
    assert.deepEqual(unused({ [`skills/lint${end}`]: 1, "skills/lint": 1 }), ["delete-skill lint-fix"], JSON.stringify(end));
  }
  // "cd skills/lint": the command ends with it, after the last one that had the longer name.
  assert.deepEqual(unused({ "skills/lint": 1, "skills/lint-fix": 3, "skills/lint-fix/": 3 }), []);
  for (const text of ["skills/lint/", "skills/lint ", "skills/lint"]) assert.ok(mentionTexts(skill("lint")).includes(text), text);
});

test("says of a skill that reading or running its files in other ways is not recorded", () => {
  assert.equal(propose([skill("old")])[0].why,
    "No use recorded. Reading or running its files in other ways than a command line that names its folder is not recorded.");
});

test("names the project of a skill there, and that others may use it", () => {
  const shared = { ...skill("team"), paths: ["/work/app/.claude/skills/team"], projects: ["/work/app"] };

  assert.match(propose([shared])[0].why, /It is a skill of the project \/work\/app, and other people may use it\./);
  assert.doesNotMatch(propose([skill("mine")])[0].why, /other people/);
});

test("keeps an MCP server and a script of one name apart", () => {
  const items = [server("notion"), script("notion")];
  const first = propose(items, { usage: [HISTORY, used("mcp", "notion", 1)] });

  assert.deepEqual(first.map(({ change }) => change), ["Delete these scripts: /w/_tools/notion"]);
  // An answer about the one is not an answer about the other.
  assert.deepEqual(propose(items, { proposals: [{ ...first[0], state: "rejected" }] }).map(({ change }) => change),
    ["Remove this MCP server from the settings in: /home/.claude.json"]);
});

test("says which kinds of items were not checked, and because of which provider", () => {
  const items = [skill("a", ["codex"]), skill("b", ["claude"]), server("docs", ["claude"]), server("shared", ["claude", "codex"]), script("x.sh")];
  const note = (ran: string[], keep: string[] = []) => notChecked(items, {
    usage: [HISTORY], mentions: new Map(), commandLinesSince: ago(40), known: {}, keep, ran: new Set(ran), now: NOW,
  });

  assert.equal(note(["claude", "opencode"]), "Not checked for being unused, so not proposed: 1 MCP server (Codex). Not all use by these is recorded.");
  assert.equal(note(["claude", "codex"]),
    "Not checked for being unused, so not proposed: 1 skill (Codex); 1 MCP server (Codex); 1 script (Codex). Not all use by these is recorded.");
  assert.match(note(["copilot"]) ?? "", /1 script \(Copilot\)/);
  assert.match(note(["unknown:zai"]) ?? "", /2 skills \(zai\); 2 MCP servers \(Codex, zai\); 1 script \(zai\)/);
  assert.match(note(["unknown:opencode-unread"]) ?? "", /OpenCode, whose database cannot be read/);
  assert.equal(note(["claude"], ["tool:shared"]), null);
});

/** The command history as `mentions` searches it: once for each text. */
function history(lines: Record<string, number>) {
  const searched: string[] = [];
  const search = async (texts: string[]) => {
    searched.push(...texts);
    return new Map(texts.flatMap((text) => {
      const times = Object.entries(lines).filter(([line]) => line.includes(text)).map(([, days]) => ago(days));
      return times.length > 0 ? [[text, { firstAt: Math.min(...times), lastAt: Math.max(...times) }] as const] : [];
    }));
  };
  return { searched, search };
}

test("searches the command lines once for a skill they do not name, and not at all for one in recorded use", async () => {
  const items = [skill("quiet"), skill("recent"), skill("lint"), skill("lint-fix"), server("docs")];
  const { searched, search } = history({ "bash skills/lint/run.sh": 1 });
  const usage = [HISTORY, used("skill", "recent", 3), used("skill", "lint-fix", 2)];

  const mentions = await findMentions({ wanted: items, items, usage, now: NOW }, search);

  assert.deepEqual(searched.filter((text) => text.startsWith("skills/quiet")), ["skills/quiet"]);
  assert.deepEqual(searched.filter((text) => text.startsWith("skills/recent")), []);
  // Found: its ended forms, and the longer name that starts like it, which is in use.
  assert.deepEqual(searched.filter((text) => text.startsWith("skills/lint")).sort(), [...mentionTexts(skill("lint")), "skills/lint-fix"].sort());
  assert.equal(mentions.get("skills/lint/")?.lastAt, ago(1));
  assert.equal(searched.length, 1 + mentionTexts(skill("lint")).length + 1);
});

test("searches only for the items it is asked about, and still tells names that start alike apart", async () => {
  const items = [skill("lint"), skill("lint-fix"), skill("other"), script("x.py")];
  const { searched, search } = history({ "bash skills/lint-fix/run.sh": 1 });

  const mentions = await findMentions({ wanted: [items[0]], items, usage: [HISTORY], now: NOW }, search);

  assert.ok(searched.every((text) => text.startsWith("skills/lint")), searched.join());
  assert.equal(propose(items.slice(0, 2), { mentioned: Object.fromEntries([...mentions].map(([text]) => [text, 1])) })
    .some(({ target }) => target === "lint"), true);
});

test("does not turn a script's deletion into one of the server with the same name", () => {
  const items = [server("notion"), script("notion")];
  const [, ofScript] = propose(items);
  assert.match(ofScript.title, /script "notion"/);

  // The script is gone, and its open proposal is not about the server.
  assert.deepEqual(propose([server("notion")], { proposals: [ofScript] }).map(({ title }) => title), ['Delete the unused MCP server "notion"']);
});

test("searches once for a named skill that no other name starts like", async () => {
  const items = [skill("solo"), skill("other")];
  const { searched, search } = history({ "cat skills/solo/SKILL.md": 20 });

  const mentions = await findMentions({ wanted: items, items, usage: [HISTORY], now: NOW }, search);

  assert.deepEqual(searched, ["skills/solo", "skills/other"]);
  assert.match(propose([items[0]], { mentioned: { "skills/solo": 20 } })[0].why, /Last used 2026-12-06\./);
  assert.equal(mentions.get("skills/solo")?.lastAt, ago(20));
});
