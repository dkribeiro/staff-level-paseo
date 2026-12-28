import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { applyChange, FeaturesStore } from "./features.ts";

const NOW = "2026-12-26T10:00:00.000Z";

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "features-"));
  t.after(() => rm(root, { recursive: true }));
  const directory = join(root, "data");
  const open = (now = NOW) => new FeaturesStore(directory, () => Date.parse(now));
  return { directory, path: join(directory, "features.json"), open };
}

test("the first read creates the file, with the weekly review waiting for a model and the rest off", async (t) => {
  const { open, path } = await setup(t);
  await open().read();
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(saved, {
    helper: null, lightGrep: { enabled: false, folders: [] }, review: { enabled: true, lastRunAt: null },
    keep: [], superpowers: "ask", setupCompletedAt: null, settledQuestions: [], installedAt: NOW, settledSkills: [],
    requireModel: true, copySkills: true,
  });
});

test("choosing a model keeps the review on, and switching it off lasts", async (t) => {
  const { open } = await setup(t);
  const helper = { provider: "house", model: "small", effort: "" };
  const chosen = await open().update((features) => applyChange(features, { helper }));
  assert.deepEqual([chosen.helper, chosen.review.enabled], [helper, true]);
  await open().update((features) => applyChange(features, { review: { enabled: false } }));
  assert.equal((await open().read()).review.enabled, false);
});

test("reading before the first start gives a lasting install date", async (t) => {
  const { open } = await setup(t);
  assert.equal((await open().read()).installedAt, NOW);
  assert.equal((await open("2027-01-01T00:00:00.000Z").read()).installedAt, NOW);
});

test("updates that overlap are all kept, and leave no temporary file", async (t) => {
  const { open, directory } = await setup(t);
  const store = open();
  await Promise.all(["skill:a", "skill:b", "tool:c"].map((item) => (
    store.update((features) => ({ ...features, keep: [...features.keep, item] }))
  )));
  assert.deepEqual((await open().read()).keep, ["skill:a", "skill:b", "tool:c"]);
  assert.deepEqual(await readdir(directory), ["features.json"]);
});

test("a change that throws writes nothing and does not block the next one", async (t) => {
  const { open } = await setup(t);
  const store = open();
  await assert.rejects(store.update(() => { throw new Error("no"); }), /no/);
  assert.deepEqual((await store.update((features) => ({ ...features, keep: ["tool:x"] }))).keep, ["tool:x"]);
});

test("a file that cannot be read is reported and never overwritten", async (t) => {
  const { open, path } = await setup(t);
  await open().read();
  await writeFile(path, "{broken");
  await assert.rejects(open().read(), /features\.json/);
  await assert.rejects(open().update((features) => features), /features\.json/);
  assert.equal(await readFile(path, "utf8"), "{broken");
});

test("a change from the setup screen keeps what the server owns", async (t) => {
  const { open } = await setup(t);
  const features = { ...await open().read(), keep: ["skill:a"], review: { enabled: true, lastRunAt: NOW } };
  const changed = applyChange(features, { review: { enabled: false }, superpowers: "declined" });
  assert.deepEqual(changed, { ...features, review: { enabled: false, lastRunAt: NOW }, superpowers: "declined" });
  assert.deepEqual(applyChange(changed, { helper: null }), changed);
});

test("settings saved before the two switches load with both on, and another change does not touch them", async (t) => {
  const { open, path } = await setup(t);
  const { requireModel, copySkills, ...old } = await open().read();
  await writeFile(path, JSON.stringify({ ...old, keep: ["tool:a"] }));
  const loaded = await open().read();
  assert.deepEqual([loaded.requireModel, loaded.copySkills, loaded.keep], [true, true, ["tool:a"]]);
  const off = applyChange(loaded, { requireModel: false, copySkills: false });
  assert.deepEqual([off.requireModel, off.copySkills], [false, false]);
  assert.deepEqual(applyChange(off, { superpowers: "declined" }), { ...off, superpowers: "declined" });
});

test("the model rule holds unless the file says that it is off, and asking creates no file", async (t) => {
  t.mock.method(console, "error", () => {});
  const { open, path } = await setup(t);
  const store = open();
  assert.equal(await store.requiresModel(), true);
  await assert.rejects(readFile(path), /ENOENT/);
  await store.update((features) => applyChange(features, { requireModel: false }));
  assert.equal(await store.requiresModel(), false);
  await writeFile(path, "{broken");
  assert.equal(await store.requiresModel(), true);
});
