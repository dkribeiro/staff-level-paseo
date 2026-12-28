import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { OLD_PLUGIN_ON, OldPlugin } from "./old-plugin.ts";

/** Answers in turn, and repeats the last one. An error is thrown. */
function setup(t: TestContext, answers: Array<boolean | Error>) {
  t.mock.method(console, "error", () => {});
  const waits: number[] = [];
  let asked = 0;
  const old = new OldPlugin({
    isRunning: async () => {
      const answer = answers[Math.min(asked, answers.length - 1)];
      asked += 1;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    sleep: async (ms) => { waits.push(ms); },
  });
  return { old, waits, asked: () => asked };
}

const offline = new Error("offline");

test("the answer is read anew each time", async (t) => {
  const { old } = setup(t, [false, true, false]);
  assert.deepEqual([await old.running(), await old.running(), await old.running()], [false, true, false]);
});

test("when Paseo does not answer, the last answer holds, and without one the old plugin is off", async (t) => {
  assert.equal(await setup(t, [offline]).old.running(), false);
  const { old } = setup(t, [true, offline]);
  await old.running();
  assert.equal(await old.running(), true);
});

test("an answer that never comes does not hold a launch", async (t) => {
  t.mock.method(console, "error", () => {});
  const old = new OldPlugin({ isRunning: () => new Promise(() => {}), answerMs: 5 });
  assert.equal(await old.running(), false);
});

test("without the old plugin there is nothing to wait for", async (t) => {
  const { old, waits } = setup(t, [false]);
  await old.gone(new AbortController().signal);
  assert.deepEqual(waits, []);
});

test("it waits while the old plugin runs, and gives it time to close its files", async (t) => {
  const { old, waits } = setup(t, [true, true, false]);
  await old.gone(new AbortController().signal);
  assert.equal(waits.length, 3);
});

test("at a start of Paseo it asks again before it gives up on an answer", async (t) => {
  const { old, asked } = setup(t, [offline, offline, true, false]);
  await old.gone(new AbortController().signal);
  assert.equal(asked(), 4);
  const silent = setup(t, [offline]);
  await silent.old.gone(new AbortController().signal);
  assert.ok(silent.asked() > 1);
});

test("stopping the plugin ends the wait", async (t) => {
  const stopping = new AbortController();
  t.mock.method(console, "error", () => {});
  const old = new OldPlugin({ isRunning: async () => true, sleep: async () => stopping.abort() });
  await assert.rejects(old.gone(stopping.signal), /abort/i);
});

test("the text for the user says what still works while the old plugin is on", () => {
  assert.match(OLD_PLUGIN_ON, /still refuses an agent without a model, unless you switched that off\./);
  assert.match(OLD_PLUGIN_ON, /usage records, the weekly review and the tools server go on/);
  assert.doesNotMatch(OLD_PLUGIN_ON, /does nothing/);
});
