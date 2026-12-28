import assert from "node:assert/strict";
import test from "node:test";
import { setupForm } from "./setup-form.ts";

const SKILL = { name: "orchestrate", folder: "/s", replace: true };

/** Writes down each call, in order. `fails` makes the choice itself fail. */
function setup({ fails = false } = {}) {
  const calls: unknown[][] = [];
  const record = (name: string, failing = false) => async (...args: unknown[]) => {
    if (failing) throw new Error("disk full");
    calls.push([name, ...args]);
    return `${name} result`;
  };
  const deps = {
    setup: {
      save: record("save", fails), skip: record("skip", fails),
      installSkill: record("installSkill", fails), installSuperpowers: record("installSuperpowers", fails),
    },
    skills: { keep: record("keep", fails) },
    requests: { savedInForm: record("savedInForm"), answeredInForm: record("answeredInForm") },
  };
  return { form: setupForm(deps as unknown as Parameters<typeof setupForm>[0]), calls };
}

type Form = ReturnType<typeof setupForm>;
const CASES: Array<[string, (form: Form) => Promise<unknown>, unknown[][]]> = [
  ["save", (form) => form.save({ copySkills: false }), [["save", { copySkills: false }], ["savedInForm", { copySkills: false }]]],
  ["skip", (form) => form.skip({ question: "review" }), [["skip", "review"], ["answeredInForm", "review"]]],
  ["installSkill", (form) => form.installSkill(SKILL), [["installSkill", SKILL], ["answeredInForm", "skill:/s/orchestrate"]]],
  ["keep", (form) => form.keepSkill(SKILL), [["keep", SKILL], ["answeredInForm", "skill:/s/orchestrate"]]],
  ["installSuperpowers", (form) => form.installSuperpowers({ provider: "claude" }), [["installSuperpowers", "claude"], ["answeredInForm", "superpowers", "install:claude"]]],
];

test("each answer in the form is saved first, and then takes the chat's button away", async () => {
  for (const [name, press, expected] of CASES) {
    const { form, calls } = setup();
    assert.equal(await press(form), `${name} result`);
    assert.deepEqual(calls, expected, name);
  }
});

test("an answer that could not be saved leaves the chat's button", async () => {
  for (const [name, press] of CASES) {
    const { form, calls } = setup({ fails: true });
    await assert.rejects(press(form), /disk full/, name);
    assert.deepEqual(calls, [], name);
  }
});
