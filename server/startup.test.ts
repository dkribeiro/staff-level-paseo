import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { OLD_PLUGIN_ON } from "./old-plugin.ts";
import { Startup } from "./startup.ts";

/** An old plugin whose end the test decides. */
function setup(t: TestContext, { oldRuns = false, prepare = async () => {} } = {}) {
  t.mock.method(console, "error", () => {});
  let end = () => {};
  const old = {
    runs: oldRuns,
    running: async () => old.runs,
    gone: (_signal: AbortSignal, onRunning: () => void) => {
      if (!old.runs) return Promise.resolve();
      onRunning();
      return new Promise<void>((resolve) => { end = () => { old.runs = false; resolve(); }; });
    },
  };
  const startup = new Startup({ old, prepare, sleep: async () => {} });
  t.after(() => startup.stop());
  return { startup, old, end: () => end() };
}

test("hooks wait for the start, and then act", async (t) => {
  let prepared = false;
  const { startup } = setup(t, { prepare: async () => { prepared = true; } });
  const asked = startup.active();
  startup.start();
  assert.equal(await asked, true);
  assert.equal(prepared, true);
  await startup.requireActive();
});

test("a hook does not wait for a start that takes too long", async () => {
  const silent = { running: async () => false, gone: () => new Promise<void>(() => {}) };
  const startup = new Startup({ old: silent, prepare: async () => {}, decisionWaitMs: 5 });
  void startup.start();
  const keepAlive = setTimeout(() => {}, 1_000);
  assert.equal(await startup.active(), false);
  clearTimeout(keepAlive);
});

test("while the old plugin runs nothing is prepared, hooks answer at once, and screens say why", async (t) => {
  let prepared = 0;
  const { startup, end } = setup(t, { oldRuns: true, prepare: async () => { prepared += 1; } });
  const started = startup.start();
  assert.equal(await startup.active(), false);
  await assert.rejects(startup.requireActive(), { message: OLD_PLUGIN_ON });
  assert.equal(prepared, 0);
  end();
  await started;
  assert.equal(await startup.active(), true);
  assert.equal(prepared, 1);
});

test("the old plugin switched on again makes this one stand back", async (t) => {
  const { startup, old } = setup(t);
  await startup.start();
  old.runs = true;
  assert.equal(await startup.active(), false);
  await assert.rejects(startup.requireActive(), { message: OLD_PLUGIN_ON });
});

test("a failed preparation is shown and tried again", async (t) => {
  let tries = 0;
  const seen: boolean[] = [];
  const { startup } = setup(t, {
    prepare: async () => {
      tries += 1;
      if (tries === 1) throw new Error("disk full");
      seen.push(await startup.active());
    },
  });
  await startup.start();
  assert.equal(tries, 2);
  assert.deepEqual(seen, [false], "a hook in between leaves its agent alone");
  assert.equal(await startup.active(), true);
});

test("stopping during the wait prepares nothing", async (t) => {
  let prepared = 0;
  const { startup, end } = setup(t, { oldRuns: true, prepare: async () => { prepared += 1; } });
  const started = startup.start();
  startup.stop();
  end();
  await started;
  assert.equal(prepared, 0);
});
