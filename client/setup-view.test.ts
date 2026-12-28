import assert from "node:assert/strict";
import { test } from "node:test";
import type { SetupRequest } from "../shared/features.ts";
import {
  chatText,
  choiceBlocker,
  connectionText,
  copySkillsHint,
  dateLabel,
  draftOf,
  errorText,
  firstLinesText,
  formIsOld,
  helperFromDraft,
  helperNote,
  helperText,
  homePath,
  installButton,
  canAnswer,
  requestOnTop,
  requestsTitle,
  liteModel,
  modelNote,
  modelRuleHint,
  modelsOf,
  offersWrite,
  projectRows,
  providerChoices,
  providerHint,
  providerName,
  requestView,
  reviewSwitch,
  ruleParts,
  sameHelper,
  scheduleText,
  setupBusy,
  shortPath,
  shownChat,
  skillRows,
  skillView,
  superpowersView,
  usageName,
  writeBlocker,
} from "./setup-view.ts";

const helper = { provider: "p", model: "m", effort: "" };
const firstLines = { folder: "/a", total: 10, missing: 3, running: false, git: true, error: null };

test("a server's sentence is shown without what Paseo wraps around it", () => {
  const sentence = "Turn usage-limits off in Settings → Plugins.";
  const wrapped = Object.assign(new Error(`Request failed: ${sentence} requestType=x code=handler_error`), {
    userMessage: `Request failed: ${sentence}`,
  });
  assert.equal(errorText(wrapped), sentence);
  assert.equal(errorText(new Error(sentence)), sentence);
  assert.equal(errorText(sentence), sentence);
});

test("only a skill the user owns or changed offers Replace and Keep", () => {
  assert.deepEqual(skillView("missing").actions, ["install"]);
  assert.deepEqual(skillView("outdated").actions, ["update"]);
  assert.deepEqual(skillView("installed").actions, []);
  assert.deepEqual(skillView("changed").actions, ["replace", "keep"]);
  assert.deepEqual(skillView("foreign").actions, ["replace", "keep"]);
});

const skill = (name: string, folder: string, state: "installed" | "missing" | "foreign" | "changed", kept = false) => (
  { name, folder, state, kept }
);

test("a skill with one state in both folders is one row", () => {
  const rows = skillRows([
    skill("orchestrate", "/h/.claude/skills", "installed"),
    skill("agent-summary", "/h/.claude/skills", "missing"),
    skill("orchestrate", "/h/.agents/skills", "installed"),
    skill("agent-summary", "/h/.agents/skills", "missing"),
  ], "/h");
  assert.deepEqual(rows.map(({ name, state, where, folders }) => [name, state, where, folders.length]), [
    ["agent-summary", "missing", "Not installed in both folders", 2],
    ["orchestrate", "installed", "Installed in both folders", 2],
  ]);
});

test("folders that differ keep a row each, and say which folder as the rest of the screen does", () => {
  const rows = skillRows([
    skill("orchestrate", "/h/.claude/skills", "installed"),
    skill("orchestrate", "/h/.agents/skills", "foreign"),
  ], "/h");
  assert.deepEqual(rows.map(({ where, folders }) => [where, folders.map(({ folder }) => folder)]), [
    ["~/.agents/skills: Not from this plugin", ["/h/.agents/skills"]],
    ["~/.claude/skills: Installed", ["/h/.claude/skills"]],
  ]);
  assert.equal(skillRows([skill("x", "/h/.claude/skills", "installed")], "/h")[0]?.where, "Installed");
});

test("a skill the user kept is not asked about again, and can still be replaced", () => {
  const [row] = skillRows([
    skill("orchestrate", "/h/.claude/skills", "changed", true),
    skill("orchestrate", "/h/.agents/skills", "changed", true),
  ], "/h");
  assert.deepEqual([row?.where, row?.actions], ["You changed it in both folders. Kept as it is.", ["replace"]]);
  const halfKept = skillRows([
    skill("orchestrate", "/h/.claude/skills", "changed"),
    skill("orchestrate", "/h/.agents/skills", "changed", true),
  ], "/h");
  assert.deepEqual(halfKept.map(({ where, actions }) => [where, actions]), [
    ["You changed it in both folders", ["replace", "keep"]],
  ]);
});

test("superpowers: each situation has its own view, with the providers' names", () => {
  const target = { provider: "codex", command: "do this", automatic: false };
  const name = (id: string) => ({ codex: "Codex", claude: "Claude" }[id] ?? id);
  const none = { unchecked: [], installs: [] };
  assert.equal(superpowersView(null, "ask", name).kind, "unknown");
  assert.deepEqual(superpowersView({ ...none, installed: true, foundIn: ["claude"], targets: [] }, "ask", name), {
    kind: "present",
    text: "Installed for Claude.",
  });
  assert.equal(superpowersView({ ...none, installed: false, foundIn: [], targets: [] }, "ask", name).kind, "no-harness");
  assert.deepEqual(superpowersView({ ...none, installed: false, foundIn: [], targets: [target] }, "ask", name), {
    kind: "offer",
    text: "Not installed for Codex.",
  });
  assert.equal(superpowersView({ ...none, installed: false, foundIn: [], targets: [target] }, "declined", name).kind, "declined");
});

test("the provider choices are the ones the daemon can run", () => {
  const choices = providerChoices([
    { provider: "a", label: "A", enabled: true, status: "ready" },
    { provider: "b", enabled: false, status: "ready" },
    { provider: "c", enabled: true, status: "unavailable" },
    { provider: "d", enabled: true, status: "loading" },
  ]);
  assert.deepEqual(choices.map(({ value, label }) => [value, label]), [["a", "A"], ["d", "d"]]);
});

test("the provider select says why it has nothing to choose", () => {
  assert.equal(providerHint(undefined, false), "Loading providers…");
  assert.equal(providerHint(undefined, true), "The provider list is unavailable.");
  const none = "No provider can be chosen. Check Providers in Paseo's settings.";
  assert.equal(providerHint([], false), none);
  assert.equal(providerHint([{ provider: "a", enabled: false, status: "ready" }, { provider: "b", enabled: true, status: "unavailable" }], false), none);
  assert.equal(providerHint([{ provider: "a", enabled: true, status: "loading" }], false), undefined);
});

test("models that cannot be selected are left out and older ones come last", () => {
  const models = modelsOf({
    provider: "a",
    enabled: true,
    status: "ready",
    models: [
      { id: "old", label: "Old", legacy: true },
      { id: "hidden", label: "Hidden", isSelectable: false },
      { id: "new", label: "New" },
    ],
  });
  assert.deepEqual(models.map(({ id }) => id), ["new", "old"]);
});

test("nothing is chosen for a user who has not chosen", () => {
  assert.deepEqual(draftOf(null), { provider: "", model: "", effort: null });
  assert.deepEqual(draftOf({ ...helper, effort: "high" }), { provider: "p", model: "m", effort: "high" });
});

test("a model can be saved only when every choice it has was made", () => {
  const plain = { id: "m", label: "M" };
  const thinking = { id: "m", label: "M", thinkingOptions: [{ id: "low", label: "Low" }] };
  assert.equal(helperFromDraft({ provider: "", model: "", effort: null }, undefined), null);
  assert.equal(helperFromDraft({ provider: "p", model: "", effort: null }, undefined), null);
  assert.deepEqual(helperFromDraft({ provider: "p", model: "m", effort: null }, plain), helper);
  assert.equal(helperFromDraft({ provider: "p", model: "m", effort: null }, thinking), null);
  assert.deepEqual(helperFromDraft({ provider: "p", model: "m", effort: "" }, thinking), helper);
  assert.deepEqual(helperFromDraft({ provider: "p", model: "m", effort: "low" }, thinking), { ...helper, effort: "low" });
});

const providers = [{
  provider: "p",
  label: "Prov",
  enabled: true,
  status: "ready",
  models: [{ id: "m", label: "Model M", thinkingOptions: [{ id: "high", label: "High" }] }],
}];

test("the chosen model is said with the names Paseo gives", () => {
  assert.equal(helperText(null, providers), "None yet");
  assert.equal(helperText(helper, providers), "Prov · Model M, the model's default effort");
  assert.equal(helperText({ ...helper, effort: "high" }, providers), "Prov · Model M, effort High");
  assert.equal(helperText({ provider: "q", model: "n", effort: "x" }, providers), "q · n, effort x");
  assert.equal(providerName(providers, "p"), "Prov");
  assert.equal(providerName([], "p"), "p");
});

test("a model that is already saved is not saved again", () => {
  assert.equal(sameHelper(helper, { ...helper }), true);
  assert.equal(sameHelper(helper, { ...helper, effort: "high" }), false);
  assert.equal(sameHelper(null, helper), false);
});

const chat = (state: "active" | "finished" | "ended" | "failed", message: string | null = null) => ({ agentId: "a1", state, message, saves: 0, requests: [] });

test("the screen opens on the chat of an agent at work, and stays there when it ends", () => {
  assert.equal(shownChat(undefined, null), null);
  assert.equal(shownChat(undefined, chat("active")), "a1");
  assert.equal(shownChat(undefined, chat("finished")), null, "a chat of before is not shown again");
  assert.equal(shownChat("a1", chat("finished")), "a1", "the summary stays readable");
  assert.equal(shownChat(null, chat("active")), null, "the developer chose the form");
});

test("the chat's header says where the setup stands", () => {
  const text = (agent: Parameters<typeof chatText>[1], done = false) => chatText("a1", agent, done);
  assert.match(text(chat("active"), true), /has an answer[^]*summary/);
  assert.match(text(chat("active")), /saved at once/);
  assert.match(text(chat("finished")), /done/);
  assert.equal(text(chat("failed", "The agent stopped: no login.")), "The agent stopped: no login.");
  assert.match(text(null), /Loading/);
  assert.match(text({ ...chat("active"), agentId: "started on another device" }), /ended/);
});

test("the form is read again when the agent saved something or ended, and not at the first look", () => {
  assert.equal(formIsOld(undefined, chat("active")), false);
  assert.equal(formIsOld(chat("active"), chat("active")), false);
  assert.equal(formIsOld(chat("active"), { ...chat("active"), saves: 1 }), true);
  assert.equal(formIsOld(chat("active"), chat("ended")), true);
});

test("a schedule says when it runs next, or that it is paused", () => {
  const date = (value: string) => `<${value}>`;
  const schedule = { provider: "p", paused: false, nextRunAt: "tomorrow" };
  assert.equal(scheduleText(schedule, "Pi", date), "Starts a Pi agent. Next run: <tomorrow>.");
  assert.equal(scheduleText({ ...schedule, paused: true, nextRunAt: null }, "Pi", date), "Starts a Pi agent. Paused.");
  assert.equal(scheduleText({ ...schedule, nextRunAt: null }, "Pi", date), "Starts a Pi agent. No next run.");
});

test("the weekly review is on by default and waits for a model", () => {
  assert.match(reviewSwitch({ helper: null, review: { enabled: true } }), /runs only once a model is chosen/);
  assert.match(reviewSwitch({ helper, review: { enabled: true } }), /^Once a week/);
  assert.match(reviewSwitch({ helper: null, review: { enabled: false } }), /^Off/);
});

test("beside the model choice, the weekly review and the plan usage are announced", () => {
  const date = (value: string) => `<${value.slice(0, 10)}>`;
  const features = { helper: null, review: { enabled: true, lastRunAt: null }, installedAt: "2026-12-01T00:00:00.000Z" };
  const soon = Date.parse("2026-12-03T00:00:00.000Z");
  const late = Date.parse("2026-12-20T00:00:00.000Z");
  assert.equal(
    modelNote(features, soon, date),
    "Once you choose a model, the weekly review runs on it and uses your plan. The first run is due <2026-12-08>.",
  );
  assert.equal(
    modelNote(features, late, date),
    "Once you choose a model, the weekly review runs on it and uses your plan. A week has passed since you installed, so the first run is within the hour.",
  );
  assert.equal(modelNote({ ...features, helper }, late, date), "The weekly review runs on this model and uses your plan.");
  assert.equal(
    modelNote({ ...features, review: { enabled: false, lastRunAt: null } }, late, date),
    "These agents use your plan. The weekly review is off.",
  );
});

test("every project is listed by name, with its count where there is one", () => {
  const rows = projectRows(
    [
      { projectId: "2", projectDisplayName: "zeta", projectRootPath: "/z" },
      { projectId: "1", projectDisplayName: "b", projectCustomName: "Alpha", projectRootPath: "/a" },
    ],
    [firstLines],
  );
  assert.deepEqual(rows.map(({ name, status }) => [name, status?.missing ?? null]), [["Alpha", 3], ["zeta", null]]);
});

test("the plugin's own project is not listed", () => {
  const project = (projectRootPath: string) => ({ projectId: projectRootPath, projectDisplayName: "x", projectRootPath });
  const rows = projectRows(
    [
      project("/h/.paseo/plugin-data/staff-level-paseo"),
      project("/h/.paseo/plugin-data/staff-level-paseo/review-agent"),
      project("C:\\h\\.paseo\\plugin-data\\staff-level-paseo\\review-agent"),
      project("/w/plugins/staff-level-paseo"),
      project("/h/plugin-data/staff-level-paseo-notes"),
    ],
    [],
  );
  assert.deepEqual(rows.map(({ folder }) => folder), ["/w/plugins/staff-level-paseo", "/h/plugin-data/staff-level-paseo-notes"]);
});

test("a folder outside Git says so and offers no button", () => {
  const outside = { ...firstLines, git: false };
  assert.equal(firstLinesText(outside), "Not in Git, so its files stay as they are.");
  assert.equal(offersWrite(outside), false);
  assert.equal(offersWrite({ ...firstLines, missing: 0 }), false);
  assert.equal(offersWrite(firstLines), true);
  assert.equal(offersWrite(null), true);
});

test("a lite agent needs a typed or a default model", () => {
  assert.equal(liteModel("p/typed", "p/default"), "p/typed");
  assert.equal(liteModel(null, "p/default"), "p/default");
  assert.equal(liteModel("p/typed", ""), "p/typed");
  assert.throws(() => liteModel(null, ""), /^Error: No model is chosen for lite agents: .*Settings → Plugins.*\.$/);
});

test("the count of files without a first line is said in words", () => {
  assert.equal(firstLinesText(null), "Not counted.");
  assert.equal(firstLinesText(firstLines), "3 of 10 Markdown files have no first line.");
  assert.equal(firstLinesText({ ...firstLines, total: 1, missing: 1 }), "1 of 1 Markdown file has no first line.");
  assert.equal(firstLinesText({ ...firstLines, missing: 0 }), "All 10 Markdown files have a first line.");
  assert.equal(firstLinesText({ ...firstLines, total: 0, missing: 0 }), "No Markdown files.");
  assert.match(firstLinesText({ ...firstLines, running: true }), /agent is writing/);
});

test("first lines cannot be written without a model, while they are written, or when none is missing", () => {
  assert.match(writeBlocker(firstLines, false) ?? "", /Choose a model/);
  assert.equal(writeBlocker(firstLines, true), null);
  assert.equal(writeBlocker(null, true), null);
  assert.notEqual(writeBlocker({ ...firstLines, running: true }, true), null);
  assert.notEqual(writeBlocker({ ...firstLines, missing: 0 }, true), null);
});

test("a long path keeps its end", () => {
  assert.equal(shortPath("/Users/someone/work/project/_notes/agents/a1/summary-1.md", 4), "…/_notes/agents/a1/summary-1.md");
  assert.equal(shortPath("/h/.claude/skills", 2), "…/.claude/skills");
  assert.equal(shortPath("C:\\Users\\x\\.claude\\skills", 2), "…/.claude/skills");
  assert.equal(shortPath("/a/b", 4), "/a/b");
  assert.equal(shortPath("usage:skill:x", 4), "usage:skill:x");
});

test("a rule's name is set apart from its text", () => {
  assert.deepEqual(ruleParts("Evidence: assume nothing: check."), { title: "Evidence", text: "Assume nothing: check." });
  assert.deepEqual(ruleParts("A rule without a name."), { title: null, text: "A rule without a name." });
});

test("superpowers: a coding agent that could not be checked is not reported as absent", () => {
  const name = (id: string) => ({ codex: "Codex", claude: "Claude" }[id] ?? id);
  const unchecked = [{ provider: "codex", reason: "timed out" }];
  const status = { installed: false, foundIn: [], targets: [], unchecked, installs: [] };
  assert.deepEqual(superpowersView(status, "ask", name), { kind: "unchecked", text: "Could not check for Codex." });
  assert.equal(superpowersView({ ...status, foundIn: ["claude"] }, "ask", name).text, "Installed for Claude. Could not check for Codex.");
});

test("superpowers: one install runs at a time, and a failed one can be tried again", () => {
  const running = [{ provider: "claude", state: "running" as const, reason: "" }];
  assert.deepEqual(installButton([], "claude"), { label: "Install", disabled: false, failure: null });
  assert.deepEqual(installButton(running, "claude"), { label: "Installing…", disabled: true, failure: null });
  assert.deepEqual(installButton(running, "opencode"), { label: "Install", disabled: true, failure: null });
  assert.deepEqual(installButton([{ provider: "claude", state: "failed", reason: "no network" }], "claude"), {
    label: "Install",
    disabled: false,
    failure: "The install failed: no network",
  });
});

test("the setup is read again while the server still works on something", () => {
  const idle = { firstLines: [], superpowers: null };
  assert.equal(setupBusy(idle), false);
  assert.equal(setupBusy({ ...idle, firstLines: [{ running: true }] }), true);
  assert.equal(setupBusy({ ...idle, superpowers: { installs: [{ state: "done" }] } }), false);
  assert.equal(setupBusy({ ...idle, superpowers: { installs: [{ state: "running" }] } }), true);
});

test("the picker says what the agents could do on the chosen provider, before Save", () => {
  const support = [{ provider: "a", note: null }, { provider: "b", note: "It may run commands." }];
  assert.equal(helperNote(support, "b"), "It may run commands.");
  assert.equal(helperNote(support, "a"), null);
  assert.equal(helperNote(support, ""), null);
  // The check failed or was too slow: that is not the same as nothing to say.
  for (const list of [support, []]) assert.match(helperNote(list, "unlisted") ?? "", /could not check what the agents can do/);
});

test("a failed run of first lines says why, beside what is still missing", () => {
  assert.equal(firstLinesText({ ...firstLines, error: "The agent did not finish: timeout." }),
    "3 of 10 Markdown files have no first line. The agent did not finish: timeout.");
});

test("the daemon connection is not claimed while the last read failed", () => {
  assert.equal(connectionText(true, null), "Connected");
  assert.equal(connectionText(false, null), "Disconnected");
  assert.equal(connectionText(true, new Error("No answer.")), "Unknown");
  assert.equal(connectionText(false, new Error("No answer.")), "Unknown");
});

test("a usage row has Paseo's name for the account, else a proper one", () => {
  assert.equal(usageName([{ provider: "claude", label: "Claude Code", enabled: true, status: "ready" }], "claude"), "Claude Code");
  assert.equal(usageName([], "google"), "Google");
});

test("the home folder is written as ~, in a path and in a sentence", () => {
  assert.equal(homePath("/Users/ana/.claude/skills", "/Users/ana"), "~/.claude/skills");
  assert.equal(homePath("/Users/ana", "/Users/ana"), "~");
  assert.equal(homePath("Skill a in /Users/ana/.agents/skills", "/Users/ana"), "Skill a in ~/.agents/skills");
  assert.equal(homePath("C:\\Users\\ana\\code", "C:\\Users\\ana"), "~\\code");
  assert.equal(homePath("/Users/anabel/code", "/Users/ana"), "/Users/anabel/code");
  assert.equal(homePath("/srv/code", ""), "/srv/code");
});

test("a button that waits for a model choice says what is missing", () => {
  const plain = { id: "m", label: "M" };
  const withEffort = { id: "m", label: "M", thinkingOptions: [{ id: "low", label: "Low" }] };
  assert.equal(choiceBlocker({ provider: "", model: "", effort: null }, undefined), "Choose a provider and a model first.");
  assert.equal(choiceBlocker({ provider: "p", model: "", effort: null }, undefined), "Choose a model first.");
  assert.equal(choiceBlocker({ provider: "p", model: "m", effort: null }, withEffort), "Choose an effort first.");
  assert.equal(choiceBlocker({ provider: "p", model: "m", effort: "" }, withEffort), null);
  assert.equal(choiceBlocker({ provider: "p", model: "m", effort: null }, plain), null);
});

test("a date has the hour without a leading zero, as the usage screen writes it", () => {
  const value = new Date(2026, 0, 3, 7, 18).toISOString();
  assert.equal(dateLabel(value), new Date(value).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }));
});

const askedSkill: SetupRequest = { id: "r1", state: "asked", change: { kind: "skill", name: "orchestrate", folder: "/home/ana/.claude/skills", was: "foreign" } };
const askedInstall: SetupRequest = { id: "r2", state: "asked", change: { kind: "superpowers", provider: "p", command: "p install it" } };

test("a request says what will happen before the developer presses, and its button is named after the action", () => {
  const skill = requestView(askedSkill, "/home/ana", String);
  assert.match(skill.title, /orchestrate/);
  assert.match(skill.text, /~\/\.claude\/skills[^]*not from this plugin[^]*old copy is backed up first/);
  assert.deepEqual([skill.command, skill.yes, skill.no], [null, "Replace the skill", "Do not replace"]);
  const install = requestView(askedInstall, "/home/ana", () => "Prov");
  assert.deepEqual([install.title, install.command], ["Install superpowers for Prov?", "p install it"]);
  assert.deepEqual([install.yes, install.no], ["Install superpowers", "Do not install"]);
});

test("a screen reader hears which skill or place each button is for", () => {
  const labels = ["/one", "/two"].flatMap((folder) => {
    const { yesLabel, noLabel } = requestView({ ...askedSkill, change: { ...askedSkill.change, folder } as SetupRequest["change"] }, "/home/ana", String);
    return [yesLabel, noLabel];
  });
  assert.equal(new Set(labels).size, 4);
});

test("a change that is being made cannot be refused, and a running install holds the others back", () => {
  for (const request of [askedSkill, askedInstall]) {
    const view = requestView({ ...request, state: "running" }, "/home/ana", String);
    assert.equal(view.no, null);
    assert.match(view.yes, /ing…$/);
  }
  const running = { ...askedInstall, id: "r3", state: "running" } as const;
  assert.equal(canAnswer(askedInstall, [askedSkill, askedInstall]), true);
  assert.equal(canAnswer(askedInstall, [{ ...askedSkill, state: "running" }, askedInstall]), true);
  assert.equal(canAnswer(askedInstall, [running, askedInstall]), false);
  assert.equal(canAnswer(askedSkill, [running, askedSkill]), true);
  assert.equal(canAnswer(running, [running]), false);
});

test("each switch says what off means", () => {
  assert.match(modelRuleHint(false), /^Off\.[^]*without this plugin/);
  assert.match(copySkillsHint(false), /^Off\.[^]*stay[^]*install one/);
  for (const hint of [modelRuleHint, copySkillsHint]) assert.doesNotMatch(hint(true), /Off/);
});

test("over the chat, one request shows at a time: the first that can be answered, and how many there are", () => {
  const running = { ...askedInstall, id: "r3", state: "running" } as const;
  assert.equal(requestOnTop([]), null);
  assert.equal(requestOnTop([askedSkill, askedInstall]), askedSkill);
  assert.equal(requestOnTop([running, askedSkill]), askedSkill, "an install can take minutes");
  assert.equal(requestOnTop([askedInstall, running]), running, "what the other one waits for");
  assert.match(requestsTitle(2), /: 1 of 2$/);
  assert.doesNotMatch(requestsTitle(1), /of/);
});
