import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { copyOldData, dataDir } from "./data-dir.ts";

async function home(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "staff-level-paseo-"));
  t.after(() => rm(directory, { recursive: true }));
  return directory;
}

const paseo = (root: string) => join(root, ".paseo");

async function oldFolder(root: string): Promise<string> {
  const folder = join(root, ".paseo", "plugin-data", "usage-limits");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "automation.json"), "{\"version\":2}");
  await writeFile(join(folder, "spend.db"), "db");
  await writeFile(join(folder, "spend.db-wal"), "wal");
  await writeFile(join(folder, "spend.db-shm"), "shm");
  await writeFile(join(folder, "mcp-token"), "secret");
  await chmod(join(folder, "mcp-token"), 0o600);
  return folder;
}

test("the data folder carries the plugin's id", () => {
  assert.equal(dataDir("/home/u/.paseo"), "/home/u/.paseo/plugin-data/staff-level-paseo");
});

test("the old folder is copied once, stays, and keeps private files private", async (t) => {
  const root = await home(t);
  const old = await oldFolder(root);
  assert.equal(await copyOldData(paseo(root), root), true);
  // SQLite rebuilds the shared-memory file from the write-ahead log.
  assert.deepEqual((await readdir(dataDir(paseo(root)))).sort(), ["automation.json", "mcp-token", "spend.db", "spend.db-wal"]);
  assert.equal((await stat(join(dataDir(paseo(root)), "mcp-token"))).mode & 0o777, 0o600);
  assert.equal((await readdir(old)).length, 5);

  await writeFile(join(old, "automation.json"), "changed later");
  assert.equal(await copyOldData(paseo(root), root), false);
  assert.equal(await readFile(join(dataDir(paseo(root)), "automation.json"), "utf8"), "{\"version\":2}");
});

test("without an old folder nothing is copied or created", async (t) => {
  const root = await home(t);
  assert.equal(await copyOldData(paseo(root), root), false);
  await assert.rejects(stat(dataDir(paseo(root))), /ENOENT/);
});

test("a copy that was cut short is done again", async (t) => {
  const root = await home(t);
  await oldFolder(root);
  const partial = `${dataDir(paseo(root))}.copying`;
  await mkdir(partial, { recursive: true });
  await writeFile(join(partial, "left-over"), "");
  assert.equal(await copyOldData(paseo(root), root), true);
  assert.ok(!(await readdir(dataDir(paseo(root)))).includes("left-over"));
  await assert.rejects(stat(partial), /ENOENT/);
});

test("a Paseo home elsewhere gets the old data too, which was always in ~/.paseo", async (t) => {
  const root = await home(t);
  await oldFolder(root);
  const elsewhere = join(root, "blue");
  assert.equal(await copyOldData(elsewhere, root), true);
  assert.equal(await readFile(join(elsewhere, "plugin-data", "staff-level-paseo", "automation.json"), "utf8"), "{\"version\":2}");
});
