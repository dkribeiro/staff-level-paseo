import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ReviewStore, type StoredProposal } from "./review-store.ts";

async function folder(): Promise<string> {
  return mkdtemp(join(tmpdir(), "review-store-"));
}

function proposal(id: string): StoredProposal {
  return {
    id,
    kind: "new-tool",
    target: "t",
    title: "title",
    why: "why",
    change: "change",
    evidence: ["usage:tool:t"],
    createdAt: "2026-12-01T00:00:00.000Z",
    state: "open",
    agentId: null,
    cwd: "/tmp",
    answeredAt: null,
  };
}

test("starts empty and keeps what is written", async () => {
  const directory = await folder();
  const store = new ReviewStore(directory);
  assert.deepEqual((await store.read()).proposals, []);

  await store.update((file) => ({ ...file, proposals: [proposal("a")] }));

  assert.equal((await new ReviewStore(directory).read()).proposals[0].id, "a");
  assert.deepEqual(await readdir(directory), ["proposals.json"]);
});

test("loses no write when two updates overlap", async () => {
  const store = new ReviewStore(await folder());

  await Promise.all(["a", "b", "c"].map((id) => store.update((file) => ({ ...file, proposals: [...file.proposals, proposal(id)] }))));

  assert.deepEqual((await store.read()).proposals.map((entry) => entry.id).sort(), ["a", "b", "c"]);
});

test("moves a corrupt file aside, keeps its content and says so", async () => {
  const directory = await folder();
  await writeFile(join(directory, "proposals.json"), "{ broken");
  const store = new ReviewStore(directory, () => Date.parse("2026-12-26T10:00:00Z"));

  const file = await store.read();

  assert.deepEqual(file.proposals, []);
  const aside = (await readdir(directory)).find((name) => name.startsWith("proposals.json.corrupt-"));
  assert.ok(aside);
  assert.equal(await readFile(join(directory, aside), "utf8"), "{ broken");
  assert.equal(file.setAside, join(directory, aside));
  // The report stays with the saved file.
  assert.equal((await new ReviewStore(directory).read()).setAside, file.setAside);
});

test("two instances in one process can write at the same time", async () => {
  const directory = await folder();
  const stores = [new ReviewStore(directory), new ReviewStore(directory)];

  await Promise.all(Array.from({ length: 100 }, (_, index) => stores[index % 2]!.update((file) => ({ ...file, leftOut: index }))));

  assert.deepEqual(await readdir(directory), ["proposals.json"]);
});
