import assert from "node:assert/strict";
import test from "node:test";
import { defaultFeatures, type SkillStatus, type SuperpowersStatus } from "../shared/features.ts";
import type { SavedRequest } from "./setup-agent.ts";
import type { SetupState } from "./setup-questions.ts";
import { SetupRequests } from "./setup-requests.ts";

const NOW = "2026-12-27T00:00:00.000Z";
const SKILL = "skill:/s/orchestrate";

type Installs = SuperpowersStatus["installs"];

/** A chat, the machine it is about, and what was done to it. Things change by hand. */
function setup() {
  const machine = {
    skills: [
      { name: "orchestrate", folder: "/s", state: "foreign", kept: false },
      { name: "agent-summary", folder: "/s", state: "outdated", kept: false },
    ] as SkillStatus[],
    settled: [] as string[],
    commands: { claude: "claude install it", codex: "codex install it" } as Record<string, string>,
    installs: [] as Installs,
    problems: [] as string[],
    fails: null as string | null,
  };
  const chat = { agentId: "agent-1" as string | null, requests: [] as readonly SavedRequest[], saves: 0, answers: Promise.resolve() };
  const done: string[] = [];
  const told: string[] = [];
  const superpowers = (): SuperpowersStatus => ({
    installed: false, foundIn: [], unchecked: [], installs: machine.installs,
    targets: Object.entries(machine.commands).map(([provider, command]) => ({ provider, command, automatic: true })),
  });
  const look = async (): Promise<SetupState> => ({
    features: { ...defaultFeatures(NOW), settledQuestions: machine.settled },
    skills: machine.skills, superpowers: superpowers(), schedules: [], providers: [], helperSupport: [], firstLines: [],
    problems: machine.problems, completed: false,
  });
  const open = () => new SetupRequests({
    setup: {
      look,
      installSkill: async ({ name, folder, replace }) => {
        done.push(`replace ${folder}/${name} ${replace}`);
        if (machine.fails) throw new Error(machine.fails);
        machine.skills = machine.skills.map((skill) => (skill.name === name ? { ...skill, state: "installed" } : skill));
        return { name, folder, state: "installed", kept: false };
      },
      installSuperpowers: async (provider) => {
        done.push(`install ${provider}`);
        if (machine.fails) throw new Error(machine.fails);
        machine.settled = ["superpowers"];
        machine.installs = [{ provider, state: "running" }] as Installs;
        return superpowers();
      },
      superpowersStatus: async () => superpowers(),
    },
    agent: {
      atWork: () => chat.agentId,
      requests: () => (chat.agentId ? chat.requests : []),
      saveRequests: (requests) => { chat.requests = [...requests]; },
      noteSave: () => { chat.saves += 1; },
      tell: async (agentId, text) => { told.push(`${agentId}: ${text}`); await chat.answers; },
    },
    installCheckMs: 2,
    home: "/home/ana",
  });
  const requests = open();
  const ask = async (question: string, answer: string) => {
    requests.ask(await look(), question, answer);
    return chat.requests.at(-1)!.id;
  };
  return { requests, open, ask, look, machine, chat, done, told };
}

async function until(done: () => boolean): Promise<void> {
  while (!done()) await new Promise((resolve) => setTimeout(resolve, 2));
}

test("asking changes nothing on the machine, and asking twice shows one button", async () => {
  const { ask, chat, done, told } = setup();
  const id = await ask(SKILL, "replace");
  assert.equal(await ask(SKILL, "replace"), id);
  assert.deepEqual(chat.requests.map(({ state, change }) => ({ state, change })), [
    { state: "asked", change: { kind: "skill", name: "orchestrate", folder: "/s", was: "foreign" } },
  ]);
  assert.deepEqual([done, told], [[], []]);
});

test("two presses at once make the change once, and the agent hears once that it is done", async () => {
  const { requests, ask, chat, done, told } = setup();
  const id = await ask(SKILL, "replace");
  const [first, second] = await Promise.allSettled([requests.answer(id, true), requests.answer(id, true)]);
  assert.deepEqual([first.status, second.status], ["fulfilled", "rejected"]);
  assert.match(String((second as PromiseRejectedResult).reason), /answered already/);
  assert.deepEqual(done, ["replace /s/orchestrate true"]);
  assert.equal(told.length, 1);
  assert.match(told[0]!, /^agent-1: The developer pressed the button, and replacing the skill orchestrate in \/s is done/);
  assert.deepEqual([chat.requests, chat.saves], [[], 1]);
  await assert.rejects(requests.answer(id, true), /answered already/);
  assert.equal(done.length, 1);
});

test("a refusal changes nothing, and the agent hears of it", async () => {
  const { requests, ask, chat, done, told } = setup();
  await requests.answer(await ask(SKILL, "replace"), false);
  assert.deepEqual([done, chat.requests, chat.saves], [[], [], 0]);
  assert.match(told.join(), /refused replacing the skill orchestrate/);
});

test("a press does nothing when it is no longer what the developer read", async () => {
  const changes: Array<[string, string, string, (fakes: ReturnType<typeof setup>) => void]> = [
    ["another state of the skill", SKILL, "replace", ({ machine }) => { machine.skills[0]!.state = "changed"; }],
    ["the skill is the plugin's by now", SKILL, "replace", ({ machine }) => { machine.skills[0]!.state = "installed"; }],
    ["the question was skipped", SKILL, "replace", ({ machine }) => { machine.settled = [SKILL]; }],
    ["the skill was kept", SKILL, "replace", ({ machine }) => { machine.skills[0]!.kept = true; }],
    ["the skills cannot be checked", SKILL, "replace", ({ machine }) => { machine.skills = []; machine.problems = ["The skills could not be checked: offline"]; }],
    ["another command", "superpowers", "install:claude", ({ machine }) => { machine.commands.claude = "claude install something else"; }],
    ["nothing to install there any more", "superpowers", "install:claude", ({ machine }) => { delete machine.commands.claude; }],
  ];
  for (const [what, question, answer, change] of changes) {
    const fakes = setup();
    const id = await fakes.ask(question, answer);
    change(fakes);
    await assert.rejects(fakes.requests.answer(id, true), /^Error: Not done/, what);
    assert.deepEqual([fakes.done, fakes.chat.requests], [[], []], what);
    assert.match(fakes.told.join(), /failed: Not done/, what);
    if (fakes.machine.problems.length > 0) assert.match(fakes.told.join(), /offline/);
  }
});

test("a change that fails tells the developer and the agent why", async () => {
  const { requests, ask, machine, chat, told } = setup();
  const id = await ask(SKILL, "replace");
  machine.fails = "disk full";
  await assert.rejects(requests.answer(id, true), /disk full/);
  assert.match(told.join(), /failed: disk full[^]*try again/);
  assert.deepEqual([chat.requests, chat.saves], [[], 0]);
  machine.fails = null;
  await requests.answer(await ask(SKILL, "replace"), true);
  assert.match(told.at(-1)!, /is done/, "it can be asked for again");
});

test("several requests wait side by side, and each has its own answer", async () => {
  const { requests, ask, chat, done } = setup();
  const one = await ask(SKILL, "replace");
  const two = await ask("skill:/s/agent-summary", "replace");
  const three = await ask("superpowers", "install:codex");
  await requests.answer(two, true);
  assert.deepEqual(chat.requests.map(({ id }) => id), [one, three]);
  await requests.answer(one, false);
  assert.deepEqual(chat.requests.map(({ id }) => id), [three]);
  assert.deepEqual(done, ["replace /s/agent-summary true"]);
});

test("the button of an install answers at once, and the agent hears when the install has ended", async () => {
  for (const [end, message] of [[[], /is done/], [[{ provider: "claude", state: "failed", reason: "no network" }], /failed: no network/]] as Array<[Installs, RegExp]>) {
    const { requests, ask, machine, chat, told } = setup();
    await requests.answer(await ask("superpowers", "install:claude"), true);
    assert.deepEqual([chat.requests.map(({ state }) => state), told], [["running"], []]);
    machine.installs = end;
    await until(() => told.length > 0);
    assert.match(told.join(), message);
    assert.deepEqual(chat.requests, []);
    await requests.stop();
  }
});

test("a second install waits for the first, and can go on although the question has its answer by then", async () => {
  const { requests, ask, machine, chat, done, told } = setup();
  const claude = await ask("superpowers", "install:claude");
  const codex = await ask("superpowers", "install:codex");
  await requests.answer(claude, true);
  await assert.rejects(requests.answer(codex, true), /still running/);
  assert.deepEqual(chat.requests.map(({ state }) => state), ["running", "asked"]);
  machine.installs = [];
  delete machine.commands.claude;
  await until(() => told.length > 0);
  await requests.answer(codex, true);
  assert.deepEqual(done, ["install claude", "install codex"]);
  await requests.stop();
});

test("the button of an install stays while an install from the form runs", async () => {
  const { requests, ask, machine, chat, done, told } = setup();
  const claude = await ask("superpowers", "install:claude");
  machine.installs = [{ provider: "codex", state: "running" }] as Installs;
  machine.settled = ["superpowers"];
  const pressed = requests.answer(claude, true);
  // The form's own answer arrives while the press looks at the machine.
  await requests.answeredInForm("superpowers", "install:codex");
  await assert.rejects(pressed, /^Error: Another install is still running\. Press again when it is done\.$/);
  assert.deepEqual([chat.requests.map(({ id, state }) => [id, state]), done, told], [[[claude, "asked"]], [], []]);
  machine.installs = [];
  await requests.answer(claude, true);
  assert.deepEqual(done, ["install claude"]);
  await requests.stop();
});

test("after a reload a request can still be pressed, and a change that was cut off is told", async () => {
  const { requests, open, ask, chat, done, told } = setup();
  await requests.answer(await ask("superpowers", "install:claude"), true);
  const id = await ask(SKILL, "replace");
  await requests.stop();
  assert.deepEqual(told, []);
  const reloaded = open();
  await reloaded.resume();
  assert.match(told.join(), /restarted during installing superpowers for claude/);
  assert.deepEqual(chat.requests.map((request) => request.id), [id]);
  await reloaded.answer(id, true);
  assert.deepEqual(done, ["install claude", "replace /s/orchestrate true"]);
});

test("a stop waits for the message about what was cut off", async () => {
  const { open, ask, chat, told } = setup();
  for (const name of ["orchestrate", "agent-summary"]) await ask(`skill:/s/${name}`, "replace");
  chat.requests = chat.requests.map((request) => ({ ...request, state: "running" }));
  let answer = () => {};
  chat.answers = new Promise((resolve) => { answer = resolve; });
  const reloaded = open();
  void reloaded.resume();
  assert.deepEqual(chat.requests, [], "all are removed before the first wait");
  assert.equal(told.length, 1);
  assert.match(told[0]!, /during replacing the skill orchestrate in \/s and replacing the skill agent-summary in \/s, so/);
  let stopped = false;
  const stopping = reloaded.stop().then(() => { stopped = true; });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(stopped, false);
  answer();
  await stopping;
});

test("a plugin that was stopped while it started leaves what was cut off to the next one", async () => {
  const { requests, ask, chat, told } = setup();
  await ask(SKILL, "replace");
  chat.requests = chat.requests.map((request) => ({ ...request, state: "running" }));
  await requests.stop();
  await requests.resume();
  assert.deepEqual([chat.requests.length, told], [1, []]);
});

test("a stop of the plugin waits for a skill that is being replaced", async () => {
  const { requests, ask, chat, told } = setup();
  const pressed = requests.answer(await ask(SKILL, "replace"), true);
  await requests.stop();
  assert.deepEqual([chat.requests.length, told.length], [0, 1]);
  await pressed;
});

test("a request ends with its chat, and the next agent hears nothing of it", async () => {
  const { requests, ask, chat, done, told, machine } = setup();
  const id = await ask(SKILL, "replace");
  chat.agentId = null;
  await assert.rejects(requests.answer(id, true), /chat has ended/);
  assert.deepEqual(done, []);
  chat.agentId = "agent-1";
  chat.requests = [];
  await requests.answer(await ask("superpowers", "install:claude"), true);
  chat.agentId = "agent-2";
  chat.requests = [];
  machine.installs = [];
  await until(() => told.length > 0);
  assert.match(told.join(), /^agent-1: /);
  assert.equal(chat.saves, 0);
  await requests.stop();
});

test("an answer in the form takes the button away, and the agent goes on", async () => {
  const { requests, ask, chat, told } = setup();
  await ask(SKILL, "replace");
  await ask("superpowers", "install:claude");
  await requests.answeredInForm("review");
  assert.deepEqual([chat.requests.length, told], [2, []]);
  await requests.answeredInForm(SKILL);
  await requests.savedInForm({ superpowers: "declined" });
  assert.deepEqual(chat.requests, []);
  assert.equal(told.length, 2);
  await ask(SKILL, "replace");
  await requests.savedInForm({ requireModel: false });
  assert.equal(chat.requests.length, 1);
  await requests.savedInForm({ copySkills: false });
  assert.deepEqual(chat.requests, []);
});

test("the chat hears once that copying is switched off, and not that questions were answered", async () => {
  const { requests, ask, chat, told } = setup();
  await ask(SKILL, "replace");
  await ask("skill:/s/agent-summary", "replace");
  const superpowers = await ask("superpowers", "install:claude");
  await requests.savedInForm({ copySkills: false });
  assert.deepEqual(chat.requests.map(({ id }) => id), [superpowers]);
  assert.equal(told.length, 1);
  assert.match(told[0]!, /^agent-1: The developer switched off "Copy the plugin's skills" in the form, so no skill is replaced\./);
  assert.doesNotMatch(told[0]!, /answered/);
  await requests.savedInForm({ copySkills: false });
  assert.equal(told.length, 1, "nothing was waiting");
});

test("an install from the form takes away the button for the same place only", async () => {
  const { requests, ask, chat, machine } = setup();
  await ask("superpowers", "install:claude");
  const codex = await ask("superpowers", "install:codex");
  machine.settled = ["superpowers"];
  await requests.answeredInForm("superpowers", "install:claude");
  assert.deepEqual(chat.requests.map(({ id }) => id), [codex]);
  await requests.answer(codex, true);
  await requests.stop();
});

test("the developer reads the plugin's messages too: no folder of theirs in full, and no internal id", async () => {
  const { requests, ask, machine, told } = setup();
  const folder = "/home/ana/.claude/skills";
  const place = () => { machine.skills = machine.skills.map((skill) => ({ ...skill, folder, state: "foreign" })); };
  place();
  const question = `skill:${folder}/orchestrate`;
  await requests.answer(await ask(question, "replace"), false);
  await requests.answer(await ask(question, "replace"), true);
  place();
  const failing = await ask(question, "replace");
  machine.fails = `cannot write ${folder}/orchestrate`;
  await assert.rejects(requests.answer(failing, true));
  await ask(question, "replace");
  await requests.answeredInForm(question);
  await ask("superpowers", "install:claude");
  await requests.savedInForm({ superpowers: "declined" });
  assert.equal(told.length, 5);
  for (const text of told) assert.doesNotMatch(text, /\/home\/ana|skill:|read_setup/, text);
  for (const text of told.slice(0, 4)) assert.match(text, /the skill orchestrate in ~\/\.claude\/skills/);
  assert.match(told[3]!, /answered the question about the skill orchestrate/);
  assert.match(told[4]!, /answered the superpowers question in the form/);
});
