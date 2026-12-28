import assert from "node:assert/strict";
import test from "node:test";
import { defaultFeatures, type Features, type ScheduleWithoutModel, type SkillStatus, type SuperpowersStatus } from "../shared/features.ts";
import { isCompleted, listedProviders, noticeText, openQuestions, questionsFor, withoutModel, type SetupFacts } from "./setup-questions.ts";

const NOW = "2026-12-27T00:00:00.000Z";
const helper = { provider: "p", model: "m", effort: "" };
const superpowers: SuperpowersStatus = {
  installed: false, foundIn: [], unchecked: [], installs: [],
  targets: [{ provider: "claude", command: "claude install it", automatic: true }, { provider: "pi", command: "pi install it", automatic: false }],
};
const skill = (state: SkillStatus["state"], kept = false): SkillStatus => ({ name: "orchestrate", folder: "/s", state, kept });
const schedule: ScheduleWithoutModel = {
  id: "s1", name: "Nightly", provider: "p", paused: false, nextRunAt: NOW, models: [{ id: "m", label: "M" }], command: "x",
};

function facts(features: Partial<Features> = {}, changes: Partial<SetupFacts> = {}): SetupFacts {
  return { features: { ...defaultFeatures(NOW), ...features }, skills: [], superpowers: null, schedules: [], ...changes };
}
const open = (...args: Parameters<typeof facts>) => openQuestions(facts(...args)).map(({ id }) => id);
/** Every choice made that needs no check of the machine. */
const chosen = { helper, settledQuestions: ["review", "light-grep"] };

test("a new user is asked for the model and light grep, and for the review only once it can run", () => {
  assert.deepEqual(open(), ["helper", "light-grep"]);
  assert.deepEqual(open({ helper }), ["review", "light-grep"]);
  assert.deepEqual(open({ settledQuestions: ["helper"] }), ["light-grep"]);
});

test("a choice that differs from the default is an answer, also from before the questions were counted", () => {
  assert.deepEqual(open({ helper, review: { enabled: false, lastRunAt: null }, lightGrep: { enabled: true, folders: [] } }), []);
});

test("superpowers are asked about only where they are missing and nobody answered", () => {
  assert.deepEqual(open(chosen, { superpowers }), ["superpowers"]);
  assert.deepEqual(open({ ...chosen, superpowers: "declined" }, { superpowers }), []);
  assert.deepEqual(open({ ...chosen, settledQuestions: [...chosen.settledQuestions, "superpowers"] }, { superpowers }), []);
  assert.deepEqual(open(chosen, { superpowers: { ...superpowers, installed: true, targets: [] } }), []);
  assert.deepEqual(open(chosen, { superpowers: { ...superpowers, targets: [] } }), []);
});

test("each copy of a skill that differs is a question, unless it was kept or skipped", () => {
  for (const state of ["outdated", "changed", "foreign"] as const) {
    assert.deepEqual(open(chosen, { skills: [skill(state)] }), ["skill:/s/orchestrate"], state);
  }
  assert.deepEqual(open(chosen, { skills: [skill("installed"), skill("missing"), skill("changed", true)] }), []);
  const settledQuestions = [...chosen.settledQuestions, "skill:/s/orchestrate"];
  assert.deepEqual(open({ ...chosen, settledQuestions }, { skills: [skill("foreign")] }), []);
});

test("the notice names what is open, and says so when only a check failed", () => {
  const notice = (...args: Parameters<typeof facts>) => noticeText(openQuestions(facts(...args)));
  assert.match(notice(), /^Still to choose: the model for the plugin's own agents, light grep\./);
  const text = notice(chosen, { skills: [skill("foreign"), { ...skill("foreign"), folder: "/t" }], schedules: [schedule] });
  assert.match(text, /^Still to choose: skills that differ from the plugin's, schedules without a model\./);
  assert.doesNotMatch(text, /Nightly/);
  assert.match(notice(chosen), /check failed/);
});

test("a question lists the only answers that count", () => {
  const all = questionsFor(facts(chosen, { superpowers, skills: [skill("outdated"), { ...skill("foreign"), folder: "/t" }], schedules: [schedule] }), []);
  assert.deepEqual(Object.fromEntries(all.map(({ id, answers }) => [id, answers])), {
    helper: [],
    review: ["on", "off"],
    "light-grep": ["on", "off"],
    superpowers: ["install:claude", "no"],
    "skill:/s/orchestrate": ["replace"],
    "skill:/t/orchestrate": ["replace", "keep"],
    "schedule:s1": ["m"],
  });
});

test("a skill question names its folder with ~, because the agent repeats the title, and keeps the full path in its id", () => {
  const skills = [{ ...skill("foreign"), folder: "/home/ana/.claude/skills" }];
  const { id, title } = questionsFor(facts(chosen, { skills }), [], "/home/ana").at(-1)!;
  assert.deepEqual([id, title], ["skill:/home/ana/.claude/skills/orchestrate", "Skill orchestrate in ~/.claude/skills"]);
});

test("the model question lists the models of the providers", () => {
  const providers = [{ provider: "p", label: "P", models: [{ id: "m", label: "M" }, { id: "a/b", label: "AB" }] }, { provider: "q", label: "Q", models: null }];
  assert.deepEqual(questionsFor(facts(), providers)[0]?.answers, ["p/m", "p/a/b"]);
});

test("setup is complete when nothing is open, and never while a check failed", () => {
  assert.equal(isCompleted(facts(chosen), true), true);
  assert.equal(isCompleted(facts(chosen), false), false);
  assert.equal(isCompleted(facts(chosen, { schedules: [schedule] }), true), false);
});

const saved = { id: "s1", name: "Nightly", provider: "p", model: null, paused: false, nextRunAt: NOW };
const provider = { provider: "p", label: "P", models: [{ id: "m", label: "M" }] };

test("the schedules without a model are the ones the plugin would refuse", () => {
  const ids = (schedules: typeof saved[], providers = [provider] as Parameters<typeof withoutModel>[1]) => withoutModel(schedules, providers).map(({ id }) => id);
  assert.deepEqual(ids([saved, { ...saved, id: "s2", model: "m" as never }, { ...saved, id: "s3", model: "default" as never }]), ["s1", "s3"]);
  assert.deepEqual(ids([saved], [{ ...provider, models: [] }]), [], "a provider without models needs no choice");
  assert.deepEqual(ids([saved], [{ ...provider, models: null }]), ["s1"], "models that could not be read");
});

test("a schedule comes with its provider's models, and the command that sets one by hand", () => {
  assert.deepEqual(withoutModel([{ ...saved, name: null as never }], [provider]), [{
    id: "s1", name: "Schedule without a name", provider: "p", paused: false, nextRunAt: NOW,
    models: [{ id: "m", label: "M" }], command: "paseo schedule update s1 --model <model>",
  }]);
});

test("only providers and models that can be chosen are listed, and models not read yet are not taken for none", () => {
  const model = (id: string, more = {}) => ({ provider: "p", id, label: id.toUpperCase(), ...more });
  assert.deepEqual(listedProviders([
    { provider: "p", label: "P", enabled: true, status: "ready", models: [model("old", { legacy: true }), model("m", { thinkingOptions: [{ id: "low", label: "Low" }] }), model("no", { isSelectable: false })] },
    { provider: "none", enabled: true, status: "ready", models: [] },
    { provider: "slow", enabled: true, status: "loading" },
    { provider: "broken", enabled: true, status: "error", models: [] },
    { provider: "off", enabled: false, status: "ready", models: [model("m")] },
    { provider: "gone", enabled: true, status: "unavailable" },
  ]), [
    { provider: "p", label: "P", models: [{ id: "m", label: "M", efforts: ["low"] }, { id: "old", label: "OLD", efforts: [] }] },
    { provider: "none", label: "none", models: [] },
    { provider: "slow", label: "slow", models: null },
    { provider: "broken", label: "broken", models: null },
  ]);
});
