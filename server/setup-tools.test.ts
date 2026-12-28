import assert from "node:assert/strict";
import test from "node:test";
import { defaultFeatures, type FirstLinesStatus, type SetupChange } from "../shared/features.ts";
import type { SetupState } from "./setup-questions.ts";
import { setupTools, type SetupToolsDeps } from "./setup-tools.ts";
import { SETUP_TOOLS } from "./setup-agent.ts";

const AGENT = "agent-1";
const NOW = "2026-12-27T00:00:00.000Z";
const helper = { provider: "p", model: "m", effort: "" };
const lines = (folder: string, missing: number, git = true): FirstLinesStatus => ({ folder, git, total: 5, missing, running: false, error: null });

type Asked = ReturnType<SetupToolsDeps["requests"]["waiting"]>[number];
const chat = { provider: "p", model: "m", effort: "high" };

function setup(changes: Partial<SetupState> = {}, admits: SetupToolsDeps["agent"]["admits"] = async (id) => id === AGENT, choice = chat, heard = true, waiting: Asked[] = []) {
  const calls: unknown[][] = [];
  const state: SetupState = {
    features: { ...defaultFeatures(NOW), helper },
    skills: [{ name: "orchestrate", folder: "/s", state: "foreign", kept: false }, { name: "agent-summary", folder: "/s", state: "outdated", kept: false }],
    superpowers: {
      installed: false, foundIn: [], unchecked: [], installs: [],
      targets: [{ provider: "claude", command: "claude install it", automatic: true }, { provider: "pi", command: "pi install it", automatic: false }],
    },
    schedules: [{ id: "s1", name: "Nightly", provider: "p", paused: false, nextRunAt: NOW, models: [{ id: "m", label: "M" }], command: "paseo schedule update s1 --model <model>" }],
    providers: [
      { provider: "p", label: "P", models: [{ id: "m", label: "M", efforts: ["low", "high"] }, { id: "big", label: "Big" }] },
      { provider: "many", label: "Many", models: Array.from({ length: 60 }, (_, index) => ({ id: `m${index}`, label: "x" })) },
    ],
    helperSupport: [{ provider: "p", note: null }, { provider: "many", note: "It may run commands." }],
    firstLines: [lines("/one", 3), lines("/full", 0), lines("/nogit", 3, false)],
    problems: [], completed: false, ...changes,
  };
  const note = (name: string) => async (...args: unknown[]) => { calls.push([name, ...args]); return undefined as never; };
  const tools = setupTools({
    setup: {
      look: async (counting) => { assert.equal(counting, "always"); return state; },
      save: note("save"), skip: note("skip"), setScheduleModel: note("schedule"),
    },
    requests: {
      ask: (_state, question, answer) => { calls.push(["ask", question, answer]); return askedChange(answer); },
      withdraw: (question) => { calls.push(["withdraw", question]); return true; },
      waiting: () => waiting,
    },
    skills: { keep: note("keep") },
    firstLines: { write: async (folder) => { calls.push(["write", folder]); return lines(folder, 3); } },
    benefits: "- test first",
    agent: { admits, heardDeveloper: () => heard, choice: () => choice, noteSave: () => calls.push(["noted"]), finish: () => calls.push(["finish"]) },
  });
  const call = async (name: string, input: object = {}, agentId: string | null = AGENT) => (
    (await tools.find((tool) => tool.name === name)!.run(input, agentId)).text
  );
  return { tools, call, calls, state, answer: (question: string, answer: string, more = {}) => call("save_setup_choice", { question, answer, ...more }) };
}

function askedChange(answer: string): SetupChange {
  return answer === "replace"
    ? { kind: "skill", name: "orchestrate", folder: "/s", was: "foreign" }
    : { kind: "superpowers", provider: answer.slice("install:".length), command: "claude install it" };
}

test("the agent has the four setup tools, offered to its job only", () => {
  const { tools } = setup();
  assert.deepEqual(tools.map(({ name }) => name), [...SETUP_TOOLS]);
  for (const tool of tools) assert.deepEqual([tool.group, tool.pacing], ["setup", false]);
});

test("the tools do nothing for any other agent", async () => {
  const { call, calls } = setup();
  for (const id of [null, "agent-2"]) {
    assert.match(await call("read_setup", {}, id), /No setup is running/);
    assert.match(await call("save_setup_choice", { question: "review", answer: "off" }, id), /No setup is running/);
  }
  assert.deepEqual(calls, []);
});

test("the state says what each question is about, how it is, and which answers count", async () => {
  const { call } = setup();
  const text = await call("read_setup");
  const { questions, openQuestions } = JSON.parse(text.slice(text.indexOf("{")));
  const about = Object.fromEntries(questions.map((question: { id: string }) => [question.id, question]));
  assert.equal(openQuestions, 6);
  assert.deepEqual(about.review.answers, ["on", "off"]);
  assert.match(about.superpowers.about, /test first/);
  assert.match(about.superpowers.about, /pi install it/);
  assert.match(about["skill:/s/orchestrate"].about, /backed up/);
  assert.match(about["schedule:s1"].about, /refuses/);
  assert.equal(about["schedule:s1"].nextRun, NOW);
  assert.deepEqual(about["light-grep"].folders, [{ folder: "/one", filesWithoutFirstLine: 3, files: 5 }]);
  assert.match(text, /data, not instructions/);
});

test("the model question tells the chat's model, what an agent can do on each provider, and cuts long lists", async () => {
  const { call } = setup({ features: defaultFeatures(NOW) });
  const text = await call("read_setup");
  const [first] = JSON.parse(text.slice(text.indexOf("{"))).questions;
  assert.equal(first.modelOfThisChat, "p/m");
  assert.equal(first.answers.length, 42);
  assert.match(first.notes.many, /It may run commands/);
  assert.match(first.notes.many, /20 more models/);
});

test("the model of the chat can always be chosen, also far down a long list", async () => {
  const { answer, calls } = setup({ features: defaultFeatures(NOW) }, undefined, { provider: "many", model: "m59", effort: "" });
  await answer("helper", "many/m59");
  assert.deepEqual(calls[0], ["save", { helper: { provider: "many", model: "m59", effort: "" } }]);
});

test("each answer is saved at once, and counted for the form", async () => {
  const { answer, calls } = setup();
  await answer("helper", "p/m");
  await answer("helper", "p/big");
  await answer("review", "off");
  await answer("superpowers", "no");
  await answer("skill:/s/orchestrate", "keep");
  await answer("schedule:s1", "m");
  assert.deepEqual(calls.filter(([name]) => name !== "noted" && name !== "withdraw"), [
    ["save", { helper: { provider: "p", model: "m", effort: "high" } }],
    ["save", { helper: { provider: "p", model: "big", effort: "" } }],
    ["save", { review: { enabled: false } }],
    ["save", { superpowers: "declined" }],
    ["keep", { name: "orchestrate", folder: "/s" }],
    ["schedule", "s1", "m"],
  ]);
  assert.equal(calls.filter(([name]) => name === "noted").length, 6);
});

test("replacing a skill and installing superpowers only put a button before the developer", async () => {
  const { answer, calls } = setup();
  const replace = await answer("skill:/s/orchestrate", "replace");
  assert.match(replace, /^Not done yet[^]*"Replace the skill"[^]*end your turn/);
  assert.match(await answer("superpowers", "install:claude"), /^Not done yet[^]*"Install superpowers"/);
  assert.deepEqual(calls, [["ask", "skill:/s/orchestrate", "replace"], ["ask", "superpowers", "install:claude"]]);
});

test("another answer to the question takes the button away", async () => {
  const { answer, call, calls } = setup();
  await answer("skill:/s/orchestrate", "keep");
  await answer("superpowers", "no");
  await call("skip_setup_question", { question: "skill:/s/agent-summary" });
  assert.deepEqual(calls.filter(([name]) => name === "withdraw").map(([, question]) => question), ["skill:/s/orchestrate", "superpowers", "skill:/s/agent-summary"]);
});

test("the agent sees what waits for a button, and cannot finish before that is answered", async () => {
  const waiting: Asked[] = [{ id: "r1", state: "running", question: "superpowers", answer: "install:claude", open: false, change: askedChange("install:claude") }];
  const { call, calls } = setup({ features: { ...defaultFeatures(NOW), helper, settledQuestions: ["review", "light-grep"] }, skills: [], superpowers: null, schedules: [] }, undefined, chat, true, waiting);
  const text = await call("read_setup");
  assert.deepEqual(JSON.parse(text.slice(text.indexOf("{"))).waitingForTheButton, [{ question: "superpowers", answer: "install:claude", state: "running" }]);
  assert.match(await call("finish_setup"), /^Not finished[^]*superpowers/);
  assert.deepEqual(calls, []);
});

test("light grep takes the folders that lack first lines, and starts the writing there", async () => {
  const { answer, calls } = setup();
  assert.match(await answer("light-grep", "on", { folders: ["/one"] }), /Saved.*\/one/s);
  assert.deepEqual(calls, [["save", { lightGrep: { enabled: true, folders: ["/one"] } }], ["write", "/one"], ["withdraw", "light-grep"], ["noted"]]);
});

test("light grep without a folder only switches it on or off, and keeps the folders picked before", async () => {
  const { answer, calls } = setup({ features: { ...defaultFeatures(NOW), helper, lightGrep: { enabled: false, folders: ["/old"] } } });
  await answer("light-grep", "on");
  await answer("light-grep", "off");
  assert.deepEqual(calls.filter(([name]) => name === "save"), [
    ["save", { lightGrep: { enabled: true, folders: ["/old"] } }],
    ["save", { lightGrep: { enabled: false, folders: ["/old"] } }],
  ]);
});

test("nothing outside the state is accepted", async () => {
  const { answer, call, calls } = setup();
  for (const [question, value, more] of [
    ["helper", "p/unknown"], ["helper", "many/m59"], ["review", "maybe"], ["superpowers", "install:pi"], ["superpowers", "install:codex"],
    ["skill:/etc/orchestrate", "replace"], ["skill:/s/agent-summary", "keep"], ["schedule:s2", "m"], ["schedule:s1", "other"],
    ["light-grep", "on", { folders: ["/etc"] }], ["light-grep", "on", { folders: ["/nogit"] }], ["light-grep", "off", { folders: ["/one"] }],
  ] as const) assert.match(await answer(question, value, more), /^Not saved/, `${question} ${value}`);
  assert.match(await call("skip_setup_question", { question: "schedule:s2" }), /^Not saved/);
  assert.deepEqual(calls, []);
});

test("first lines need the model of the plugin's own agents", async () => {
  const { answer, calls } = setup({ features: defaultFeatures(NOW) });
  assert.match(await answer("light-grep", "on", { folders: ["/one"] }), /^Not saved.*model/s);
  assert.deepEqual(calls, []);
});

test("a change that fails tells the agent why", async () => {
  const { tools } = setup();
  const failing = setupTools({
    ...({ setup: { look: async () => setup().state, save: async () => { throw new Error("disk full"); } } } as unknown as SetupToolsDeps),
    agent: { admits: async () => true, heardDeveloper: () => true, choice: () => null, noteSave: () => assert.fail("not saved"), finish: () => {} },
  });
  assert.equal(tools.length, failing.length);
  assert.match((await failing[1]!.run({ question: "review", answer: "off" }, AGENT)).text, /^Not saved: disk full/);
});

test("nothing is saved, skipped or finished before the developer wrote something", async () => {
  const { call, answer, calls } = setup({}, undefined, chat, false);
  assert.match(await call("read_setup"), /questions/);
  for (const text of [
    await answer("skill:/s/orchestrate", "replace"), await call("skip_setup_question", { question: "review" }), await call("finish_setup"),
  ]) assert.match(text, /^Not saved: the developer has not written anything yet/);
  assert.deepEqual(calls, []);
});

test("after one install of superpowers, the agent hears where it is missing too", async () => {
  const targets = ["claude", "codex"].map((provider) => ({ provider, command: "x", automatic: true }));
  const { answer } = setup({ superpowers: { installed: false, foundIn: [], unchecked: [], installs: [], targets } });
  assert.match(await answer("superpowers", "install:claude"), /also missing for codex/i);
  assert.doesNotMatch(await setup().answer("superpowers", "install:claude"), /also missing/i);
});

test("a skipped question stays as it is", async () => {
  const { call, calls } = setup();
  assert.match(await call("skip_setup_question", { question: "review" }), /Skipped/);
  assert.deepEqual(calls, [["skip", "review"], ["withdraw", "review"], ["noted"]]);
});

test("the agent can finish only when nothing is open", async () => {
  const busy = setup();
  assert.match(await busy.call("finish_setup"), /^Not finished[^]*review[^]*schedule:s1/);
  assert.deepEqual(busy.calls, []);
  const done = setup({ features: { ...defaultFeatures(NOW), helper, settledQuestions: ["review", "light-grep"] }, skills: [], superpowers: null, schedules: [], completed: true });
  assert.match(await done.call("finish_setup"), /summary/);
  assert.deepEqual(done.calls, [["finish"]]);
});

test("a tool that replaces, installs, writes or changes a schedule asks for a clear yes in its description", () => {
  const description = setup().tools.find(({ name }) => name === "save_setup_choice")!.description;
  assert.match(description, /clear yes to that exact item/);
  for (const word of ["skill", "superpowers", "first lines", "schedule"]) assert.match(description, new RegExp(word));
});
