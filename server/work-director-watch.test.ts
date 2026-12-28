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

/** Runs watch.py with its limit on commands cut to some seconds, and leaves shorter limits alone. */
const shortWaits = (seconds: number) => `
import runpy, subprocess, sys
real = subprocess.run
def run(*args, **options):
    if options.get("timeout", 0) >= 30:
        options["timeout"] = ${seconds}
    return real(*args, **options)
subprocess.run = run
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
`;

/** The watch of running fronts that have tickets, with this tracker command. */
async function watched(t: TestContext, fronts: string[], seconds: number, queryCommand: (root: string) => string[]) {
  const root = await mkdtemp(join(tmpdir(), "watch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: join(root, "home"), PASEO_HOME: join(root, "paseo"), WORK_DIRECTOR_ROOT: root };
  const config = join(root, "_notes", "harness", "work-director");
  await mkdir(config, { recursive: true });
  await writeFile(join(config, "config.json"), JSON.stringify({ tracker: { queryCommand: queryCommand(root) } }));
  const [{ skill }] = copies;
  const python = (...args: string[]) => run("python3", ["-I", "-B", ...args], { env, cwd: root });
  await python(join(skill, "state.py"), "domain", "web", "wks_1");
  for (const front of fronts) {
    await python(join(skill, "state.py"), "add", front, "--goal", "g", "--domain", "web", "--source", "command:test", "--state", "running", "--started-by", "user", "--tickets", front);
  }
  return JSON.parse((await python("-c", shortWaits(seconds), join(skill, "watch.py"), "--json")).stdout);
}

test("bundled: a tracker command that does not finish is an error, not a watch that waits", async (t) => {
  // It answers, but only after the shortened limit.
  const [front] = await watched(t, ["f"], 1, () => ["python3", "-c", "import time; time.sleep(4); print('A-1\\topen')"]);
  assert.equal(front.verdict, "error");
  // As long as one request of sources.py, so that the verdict arrives before the caller gives up.
  assert.match(front.facts.error, /did not finish in 30 seconds/);
});

test("bundled: fronts are read at the same time, so that several that hang cost one limit", async (t) => {
  // Each command answers only once all three have started.
  const together = `
import os, sys, time
open(os.path.join(sys.argv[1], "started-" + str(os.getpid())), "w").close()
while len([name for name in os.listdir(sys.argv[1]) if name.startswith("started-")]) < 3:
    time.sleep(0.05)
print("A-1\\topen")
`;
  const fronts = await watched(t, ["a", "b", "c"], 10, (root) => ["python3", "-c", together, root]);
  assert.deepEqual(fronts.map(({ front, verdict }: { front: string; verdict: string }) => [front, verdict]),
    [["a", "no-orchestrator"], ["b", "no-orchestrator"], ["c", "no-orchestrator"]]);
});
