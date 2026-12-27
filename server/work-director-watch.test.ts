// Where the bundled work director's watch looks for Paseo's files.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const ORCHESTRATOR = "11111111-1111-4111-8111-111111111111";
const copies = [
  { which: "bundled", skill: fileURLToPath(new URL("../skills/work-director", import.meta.url)), plugin: "staff-level-paseo" },
  // The repository's own copy, which a published package does not have.
  { which: "repository", skill: fileURLToPath(new URL("../../../skills/work-director", import.meta.url)), plugin: "usage-limits" },
].filter(({ skill }) => existsSync(skill));

/** The verdict for a front whose orchestrator's record and pause are only in `paseoHome`. */
async function verdict(t: TestContext, skill: string, plugin: string, where: (root: string) => { paseoHome: string; env: NodeJS.ProcessEnv }) {
  const root = await mkdtemp(join(tmpdir(), "watch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { paseoHome, env: extra } = where(root);
  const { PASEO_HOME: _unused, ...inherited } = process.env;
  const env = { ...inherited, HOME: join(root, "home"), WORK_DIRECTOR_ROOT: root, ...extra };
  await mkdir(join(root, "_notes", "harness", "work-director"), { recursive: true });
  await writeFile(join(root, "_notes", "harness", "work-director", "config.json"), "{}");
  await mkdir(join(paseoHome, "agents", "p"), { recursive: true });
  await writeFile(join(paseoHome, "agents", "p", `${ORCHESTRATOR}.json`), JSON.stringify({ lastStatus: "idle", lastActivityAt: new Date().toISOString() }));
  await mkdir(join(paseoHome, "plugin-data", plugin), { recursive: true });
  await writeFile(join(paseoHome, "plugin-data", plugin, "automation.json"), JSON.stringify({ waiting: [{ agentId: ORCHESTRATOR }] }));
  const python = (script: string, ...args: string[]) => run("python3", ["-I", "-B", join(skill, script), ...args], { env, cwd: root });
  await python("state.py", "domain", "web", "wks_1");
  await python("state.py", "add", "f", "--goal", "g", "--domain", "web", "--source", "command:test", "--state", "running", "--started-by", "user");
  await python("state.py", "edit", "f", "--orchestrator", ORCHESTRATOR, "--cause", "test");
  return JSON.parse((await python("watch.py", "--json")).stdout)[0].verdict as string;
}

for (const { which, skill, plugin } of copies) {
  test(`${which}: watch reads Paseo's files from PASEO_HOME`, async (t) => {
    const found = await verdict(t, skill, plugin, (root) => ({ paseoHome: join(root, "paseo"), env: { PASEO_HOME: join(root, "paseo") } }));
    assert.equal(found, "paused");
  });

  test(`${which}: watch reads ~/.paseo when PASEO_HOME is not set or empty`, async (t) => {
    for (const env of [{}, { PASEO_HOME: "" }]) {
      assert.equal(await verdict(t, skill, plugin, (root) => ({ paseoHome: join(root, "home", ".paseo"), env })), "paused");
    }
  });
}
