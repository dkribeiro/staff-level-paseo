import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { InstalledPlugin } from "./daemon.ts";
import { oldPluginRunning, pluginDir } from "./plugin-dir.ts";

async function installed(t: TestContext, manifestId: string, changes: Partial<InstalledPlugin> = {}): Promise<InstalledPlugin> {
  const path = await mkdtemp(join(tmpdir(), "plugin-dir-"));
  t.after(() => rm(path, { recursive: true }));
  await writeFile(join(path, "paseo-plugin.json"), JSON.stringify({ id: manifestId }));
  return { id: manifestId, path, enabled: true, status: "running", ...changes };
}

const list = (...plugins: InstalledPlugin[]) => ({ plugins: async () => plugins });

test("the plugin finds its folder by its manifest, also under another id and while it starts", async (t) => {
  const other = await installed(t, "other");
  const own = await installed(t, "staff-level-paseo", { id: "renamed", status: "failed" });
  assert.equal(await pluginDir(list(other, own)), own.path);
});

test("a copy that is switched off is not the plugin that runs", async (t) => {
  const off = await installed(t, "staff-level-paseo", { enabled: false, status: "disabled" });
  const own = await installed(t, "staff-level-paseo", { id: "second" });
  assert.equal(await pluginDir(list(off, own)), own.path);
  await assert.rejects(pluginDir(list(off)), /folder/);
});

test("the old version counts while it runs, even when its folder is gone", async (t) => {
  const gone: InstalledPlugin = { id: "usage-limits", path: "/nowhere", enabled: true, status: "running" };
  assert.equal(await oldPluginRunning(list(gone)), true);
  assert.equal(await oldPluginRunning(list({ ...gone, status: "failed" })), false);
  assert.equal(await oldPluginRunning(list(await installed(t, "usage-limits", { id: "mine" }))), true);
  assert.equal(await oldPluginRunning(list(await installed(t, "staff-level-paseo"))), false);
});
