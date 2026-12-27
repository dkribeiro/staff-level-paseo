import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { FeaturesStore } from "./features.ts";
import { listInventory } from "./review-inventory.ts";
import { Setup } from "./setup.ts";
import { SkillInstaller, skillTargets } from "./skills.ts";

async function put(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "skills-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundleDir = join(root, "bundle");
  const claude = join(root, "claude", "skills");
  const agents = join(root, "agents", "skills");
  const dataDir = join(root, "data");
  await put(join(bundleDir, "alpha", "SKILL.md"), "v1");
  await put(join(bundleDir, "alpha", "tool", "run.sh"), "echo");
  await chmod(join(bundleDir, "alpha", "tool", "run.sh"), 0o755);
  const installer = () => new SkillInstaller({ bundleDir, targets: [claude, agents], dataDir });
  const state = async (folder: string) => (await installer().status()).find((s) => s.folder === folder)?.state;
  const install = (folder: string, replace = false) => installer().install({ name: "alpha", folder, replace });
  const backups = () => readdir(join(dataDir, "skill-backups")).catch(() => []);
  return { root, bundleDir, claude, agents, dataDir, installer, state, install, backups };
}

test("installs a missing skill with its file modes and nothing left over", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.installer().status(), [
    { name: "alpha", folder: f.claude, state: "missing", kept: false },
    { name: "alpha", folder: f.agents, state: "missing", kept: false },
  ]);
  assert.deepEqual(await f.install(f.claude), { name: "alpha", folder: f.claude, state: "installed", kept: false });
  assert.equal(await readFile(join(f.claude, "alpha", "SKILL.md"), "utf8"), "v1");
  assert.equal((await stat(join(f.claude, "alpha", "tool", "run.sh"))).mode & 0o777, 0o755);
  assert.equal((await stat(join(f.claude, "alpha"))).mode, (await stat(join(f.bundleDir, "alpha"))).mode);
  assert.deepEqual(await readdir(f.claude), ["alpha"]);
  assert.equal(await f.state(f.agents), "missing");
});

test("updates what it wrote and the user did not touch", async (t) => {
  const f = await fixture(t);
  await f.install(f.claude);
  await put(join(f.bundleDir, "alpha", "SKILL.md"), "v2");
  assert.equal(await f.state(f.claude), "outdated");
  assert.equal((await f.install(f.claude)).state, "installed");
  assert.equal(await readFile(join(f.claude, "alpha", "SKILL.md"), "utf8"), "v2");
});

test("keeps a skill the user changed until Replace, which backs it up", async (t) => {
  const f = await fixture(t);
  await f.install(f.claude);
  await put(join(f.claude, "alpha", "SKILL.md"), "mine");
  assert.equal(await f.state(f.claude), "changed");
  assert.equal((await f.install(f.claude)).state, "changed");
  assert.equal(await readFile(join(f.claude, "alpha", "SKILL.md"), "utf8"), "mine");

  assert.equal((await f.install(f.claude, true)).state, "installed");
  const [backup, ...rest] = await f.backups();
  assert.equal(rest.length, 0);
  assert.equal(await readFile(join(f.dataDir, "skill-backups", backup, "SKILL.md"), "utf8"), "mine");
});

test("treats a folder it did not write as foreign, even after an identical one", async (t) => {
  const f = await fixture(t);
  await put(join(f.claude, "alpha", "SKILL.md"), "theirs");
  assert.equal(await f.state(f.claude), "foreign");
  assert.equal((await f.install(f.claude)).state, "foreign");
  assert.equal(await readFile(join(f.claude, "alpha", "SKILL.md"), "utf8"), "theirs");

  // Same content as the bundle, written by the user: nothing to do, and not adopted.
  await put(join(f.agents, "alpha", "SKILL.md"), "v1");
  await put(join(f.agents, "alpha", "tool", "run.sh"), "echo");
  assert.equal((await f.install(f.agents)).state, "installed");
  await put(join(f.bundleDir, "alpha", "SKILL.md"), "v2");
  assert.equal(await f.state(f.agents), "foreign");
});

test("files that tools drop into a skill folder are not a change by the user", async (t) => {
  const f = await fixture(t);
  await f.install(f.claude);
  await put(join(f.claude, "alpha", ".DS_Store"), "x");
  await put(join(f.claude, "alpha", "tool", "__pycache__", "a.pyc"), "x");
  assert.equal(await f.state(f.claude), "installed");
});

test("never deletes through a symlinked skill folder", async (t) => {
  const f = await fixture(t);
  const repo = join(f.root, "repo", "alpha");
  await put(join(repo, "SKILL.md"), "repo");
  await mkdir(f.claude, { recursive: true });
  await symlink(repo, join(f.claude, "alpha"));
  assert.equal(await f.state(f.claude), "foreign");
  assert.equal((await f.install(f.claude, true)).state, "installed");
  assert.equal(await readFile(join(repo, "SKILL.md"), "utf8"), "repo");
  assert.equal((await lstat(join(f.claude, "alpha"))).isSymbolicLink(), false);
  const [backup] = await f.backups();
  assert.equal(await readFile(join(f.dataDir, "skill-backups", backup, "SKILL.md"), "utf8"), "repo");
});

test("a link is never updated without Replace, and a dangling one is left alone", async (t) => {
  const f = await fixture(t);
  await f.install(f.claude);
  const moved = join(f.root, "moved");
  await mkdir(moved, { recursive: true });
  await writeFile(join(moved, "SKILL.md"), "v1");
  await mkdir(join(moved, "tool"));
  await writeFile(join(moved, "tool", "run.sh"), "echo");
  await rm(join(f.claude, "alpha"), { recursive: true });
  await symlink(moved, join(f.claude, "alpha"));
  await put(join(f.bundleDir, "alpha", "SKILL.md"), "v2");
  assert.equal(await f.state(f.claude), "changed");

  await rm(moved, { recursive: true });
  assert.equal(await f.state(f.claude), "changed");
  assert.equal((await f.install(f.claude)).state, "changed");
  assert.equal((await lstat(join(f.claude, "alpha"))).isSymbolicLink(), true);

  assert.equal((await f.install(f.claude, true)).state, "installed");
  assert.equal((await lstat(join(f.claude, "alpha"))).isSymbolicLink(), false);
});

test("two targets that are one folder count once", async (t) => {
  const f = await fixture(t);
  await mkdir(f.agents, { recursive: true });
  await mkdir(dirname(f.claude), { recursive: true });
  await symlink(f.agents, f.claude);
  assert.deepEqual(await f.installer().status(), [{ name: "alpha", folder: f.claude, state: "missing", kept: false }]);
  await f.install(f.claude);
  assert.equal(await f.state(f.claude), "installed");
  await put(join(f.bundleDir, "alpha", "SKILL.md"), "v2");
  assert.equal((await f.install(f.agents)).state, "installed");
  assert.equal((await lstat(f.claude)).isSymbolicLink(), true);
});

test("a skill linked from one target into the other stays linked", async (t) => {
  const f = await fixture(t);
  await f.install(f.agents);
  await mkdir(f.claude, { recursive: true });
  await symlink(relative(f.claude, join(f.agents, "alpha")), join(f.claude, "alpha"));
  await put(join(f.bundleDir, "alpha", "SKILL.md"), "v2");
  assert.deepEqual(await f.installer().status(), [{ name: "alpha", folder: f.agents, state: "outdated", kept: false }]);
  await f.install(f.claude);
  assert.equal((await lstat(join(f.claude, "alpha"))).isSymbolicLink(), true);
  assert.equal(await readFile(join(f.claude, "alpha", "SKILL.md"), "utf8"), "v2");
});

test("writes only bundled skills into its own targets", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.installer().install({ name: "../x", folder: f.claude, replace: true }), /Unknown skill/);
  await assert.rejects(f.installer().install({ name: "alpha", folder: f.root, replace: true }), /Unknown skills folder/);
});

test("can be told how to find its bundle", async (t) => {
  const f = await fixture(t);
  const installer = new SkillInstaller({ bundleDir: async () => f.bundleDir, targets: [f.claude], dataDir: f.dataDir });
  assert.equal((await installer.install({ name: "alpha", folder: f.claude, replace: false })).state, "installed");
});

/** An installer that lets `act` happen between the check and the copy. */
function interrupted(f: Awaited<ReturnType<typeof fixture>>, act: (destination: string) => Promise<void>) {
  return new SkillInstaller({ bundleDir: f.bundleDir, targets: [f.claude, f.agents], dataDir: f.dataDir, beforeSwap: act });
}

test("a folder the user creates while a missing skill is copied stays", async (t) => {
  const f = await fixture(t);
  const installer = interrupted(f, (destination) => put(join(destination, "MINE.md"), "mine"));
  assert.equal((await installer.install({ name: "alpha", folder: f.claude, replace: false })).state, "foreign");
  assert.equal(await readFile(join(f.claude, "alpha", "MINE.md"), "utf8"), "mine");
  assert.deepEqual(await readdir(f.claude), ["alpha"]);
});

test("an edit made while an outdated skill is updated stays", async (t) => {
  const f = await fixture(t);
  await f.install(f.claude);
  await put(join(f.bundleDir, "alpha", "SKILL.md"), "v2");
  const installer = interrupted(f, (destination) => put(join(destination, "SKILL.md"), "mine"));
  assert.equal((await installer.install({ name: "alpha", folder: f.claude, replace: false })).state, "changed");
  assert.equal(await readFile(join(f.claude, "alpha", "SKILL.md"), "utf8"), "mine");
  assert.deepEqual(await readdir(f.claude), ["alpha"]);
});

test("Replace backs up what is there at the moment it is replaced", async (t) => {
  const f = await fixture(t);
  await put(join(f.claude, "alpha", "SKILL.md"), "theirs");
  const installer = interrupted(f, (destination) => put(join(destination, "LATE.md"), "late"));
  assert.equal((await installer.install({ name: "alpha", folder: f.claude, replace: true })).state, "installed");
  const [backup, ...rest] = await f.backups();
  assert.equal(rest.length, 0);
  assert.equal(await readFile(join(f.dataDir, "skill-backups", backup, "LATE.md"), "utf8"), "late");
  assert.deepEqual(await readdir(f.claude), ["alpha"]);
});

test("Claude's skills go where CLAUDE_CONFIG_DIR says, the same folder the review reads", async (t) => {
  const f = await fixture(t);
  const home = join(f.root, "home");
  const env = { CLAUDE_CONFIG_DIR: join(f.root, "config") };
  assert.deepEqual(skillTargets(home, {}), [join(home, ".claude", "skills"), join(home, ".agents", "skills")]);
  const targets = skillTargets(home, env);
  assert.deepEqual(targets, [join(env.CLAUDE_CONFIG_DIR, "skills"), join(home, ".agents", "skills")]);
  await new SkillInstaller({ bundleDir: f.bundleDir, targets, dataDir: f.dataDir }).install({ name: "alpha", folder: targets[0], replace: false });
  const { items } = await listInventory({ home, env, roots: [] });
  assert.deepEqual(items.find((item) => item.name === "alpha")?.paths, [join(targets[0], "alpha")]);
});

test("Keep is remembered until the folder or the bundled skill changes", async (t) => {
  const f = await fixture(t);
  await put(join(f.claude, "alpha", "SKILL.md"), "theirs");
  const keep = () => f.installer().keep({ name: "alpha", folder: f.claude });
  const kept = async () => (await f.installer().status()).find((s) => s.folder === f.claude)?.kept;
  // Asking to write without Replace is not a choice to keep.
  assert.equal((await f.install(f.claude)).kept, false);

  assert.deepEqual(await keep(), { name: "alpha", folder: f.claude, state: "foreign", kept: true });
  assert.equal(await kept(), true);
  assert.equal((await f.install(f.claude)).kept, true);

  await put(join(f.claude, "alpha", "SKILL.md"), "theirs, edited");
  assert.equal(await kept(), false);
  await keep();

  await put(join(f.bundleDir, "alpha", "SKILL.md"), "v2");
  assert.equal(await kept(), false);
  assert.equal((await keep()).kept, true);
  assert.equal(await readFile(join(f.claude, "alpha", "SKILL.md"), "utf8"), "theirs, edited");

  assert.equal((await f.install(f.claude, true)).kept, false);
});

test("Keep has nothing to remember for a skill the user did not change", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.installer().keep({ name: "alpha", folder: f.claude })).kept, false);
  await f.install(f.claude);
  assert.deepEqual(await f.installer().keep({ name: "alpha", folder: f.claude }), { name: "alpha", folder: f.claude, state: "installed", kept: false });
  await assert.rejects(f.installer().keep({ name: "alpha", folder: f.root }), /Unknown skills folder/);
});

/** The setup screen's server side over a real installer. */
function setupOver(f: Awaited<ReturnType<typeof fixture>>, installer: SkillInstaller) {
  return new Setup({
    features: new FeaturesStore(f.dataDir),
    skills: installer,
    superpowers: { status: async () => ({ installed: false, foundIn: [], targets: [], unchecked: [], installs: [] }), install: async () => assert.fail() },
    superpowersBenefits: "",
    home: "/home/ana",
    firstLines: { status: async () => assert.fail() },
    projects: async () => [],
    helperSupport: async () => [],
    providers: async () => [],
    schedules: { newAgentSchedules: async () => [], setScheduleModel: async () => {} },
    notify: async () => {},
  });
}

test("a failed copy leaves the problems once the skill is there", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = await fixture(t);
  let fail = true;
  const installer = new SkillInstaller({
    bundleDir: f.bundleDir,
    targets: [f.claude],
    dataDir: f.dataDir,
    beforeSwap: async () => {
      if (fail) throw new Error("disk full");
    },
  });
  const setup = setupOver(f, installer);
  await assert.rejects(setup.installSkill({ name: "alpha", folder: f.claude, replace: false }), /disk full/);
  assert.match((await setup.read()).problems.join(), /alpha was not installed.*disk full/);
  // The user puts their own copy there by hand.
  await put(join(f.claude, "alpha", "SKILL.md"), "by hand");
  assert.deepEqual((await setup.read()).problems, []);

  // A Replace that failed stays a problem until the skill is the plugin's.
  await assert.rejects(setup.installSkill({ name: "alpha", folder: f.claude, replace: true }), /disk full/);
  assert.equal((await setup.read()).problems.length, 1);
  fail = false;
  await installer.install({ name: "alpha", folder: f.claude, replace: true });
  assert.deepEqual((await setup.read()).problems, []);
});

test("a damaged record is named, not overwritten, and does not stop the states", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = await fixture(t);
  await f.install(f.claude);
  await put(join(f.claude, "alpha", "SKILL.md"), "mine");
  const record = join(f.dataDir, "skills.json");
  const named = (error: Error) => error.message.includes(record) && /repair|move/i.test(error.message);
  for (const damage of ["{oops", "null"]) {
    await writeFile(record, damage);
    // Not "foreign": the plugin may have written it, so nothing may treat it as the user's to delete.
    assert.deepEqual((await f.installer().status()).map((s) => s.state), ["changed", "missing"]);
    await assert.rejects(f.install(f.claude, true), named);
    await assert.rejects(f.install(f.agents), named);
    assert.equal(await readFile(record, "utf8"), damage);
    assert.equal(await f.state(f.agents), "missing");
    assert.equal(await readFile(join(f.claude, "alpha", "SKILL.md"), "utf8"), "mine");
    assert.ok((await setupOver(f, f.installer()).read()).problems.some((problem) => problem.includes(record)));
  }

  await rm(record);
  assert.equal(await f.state(f.claude), "foreign");
  const kept = join(f.dataDir, "skills-kept.json");
  await writeFile(kept, "{oops");
  assert.equal(await f.state(f.claude), "foreign");
  await assert.rejects(f.installer().keep({ name: "alpha", folder: f.claude }), (error: Error) => error.message.includes(kept));
  assert.equal(await readFile(kept, "utf8"), "{oops");
});

test("installs at the same time do not disturb each other", async (t) => {
  const f = await fixture(t);
  const installer = f.installer();
  await Promise.all([f.claude, f.agents, f.claude].map((folder) => installer.install({ name: "alpha", folder, replace: false })));
  await put(join(f.bundleDir, "alpha", "SKILL.md"), "v2");
  assert.deepEqual((await installer.status()).map((s) => s.state), ["outdated", "outdated"]);
});

test("the bundled skills are generic and name the plugin's data folder", async () => {
  const bundle = fileURLToPath(new URL("../skills", import.meta.url));
  assert.deepEqual((await readdir(bundle)).sort(), ["agent-summary", "orchestrate", "work-director"]);
  const files = (await readdir(bundle, { recursive: true, withFileTypes: true })).filter((e) => e.isFile());
  for (const file of files) {
    const path = join(file.parentPath, file.name);
    assert.doesNotMatch(path, /\.DS_Store|__pycache__/);
    assert.doesNotMatch(await readFile(path, "utf8"), /usage plugin|usage-limits|\/Users\/|\b(opus|sonnet|haiku|fable|gpt-\d|codex|gemini)\b/i, path);
  }
  const read = (path: string) => readFile(join(bundle, path), "utf8");
  assert.match(await read("work-director/watch.py"), /plugin-data\/staff-level-paseo\/automation\.json/);
  assert.doesNotMatch(await read("work-director/watch.py"), /expanduser\(f?"~\/\.paseo\//);
  assert.match(await read("agent-summary/SKILL.md"), /plugin-data\/staff-level-paseo\/spend\.db/);
});
