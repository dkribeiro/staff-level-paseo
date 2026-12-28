import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { SkillStatus, SuperpowersStatus } from "../shared/features.ts";
import { FeaturesStore } from "./features.ts";
import { LIGHT_GREP_INSTRUCTIONS } from "./light-grep.ts";
import { EVIDENCE_RULE, REVIEW_RULE, SUMMARY_RULE } from "./rules.ts";
import { Setup, type SetupDeps } from "./setup.ts";

const skill = (name: string, state: SkillStatus["state"], folder = "/skills"): SkillStatus => ({ name, folder, state, kept: false });
const notThere: SuperpowersStatus = { installed: false, foundIn: [], targets: [{ provider: "claude", command: "do it", automatic: true }], unchecked: [], installs: [] };
const there: SuperpowersStatus = { installed: true, foundIn: ["claude"], targets: [], unchecked: [], installs: [] };

async function setup(t: TestContext, changes: Partial<SetupDeps> = {}) {
  t.mock.method(console, "error", () => {});
  const directory = await mkdtemp(join(tmpdir(), "setup-"));
  t.after(() => rm(directory, { recursive: true }));
  const installs: Array<{ name: string; folder: string; replace: boolean }> = [];
  const notified: unknown[] = [];
  const features = new FeaturesStore(directory);
  const open = () => new Setup({
    features,
    skills: {
      status: async () => [skill("a", "missing"), skill("a", "missing", "/other"), skill("b", "foreign"), skill("c", "changed"), skill("d", "outdated")],
      install: async (request) => {
        installs.push(request);
        return skill(request.name, "installed", request.folder);
      },
    },
    superpowers: { status: async () => notThere, install: async () => there },
    superpowersBenefits: "good for you",
    home: "/home/ana",
    firstLines: { status: async (folder) => ({ folder, git: true, total: 3, missing: 1, running: false, error: null }) },
    projects: async () => [],
    helperSupport: async () => [{ provider: "good", note: null }, { provider: "free", note: "may run commands" }],
    providers: async () => [{ provider: "p", label: "P", models: [{ id: "m", label: "M" }] }],
    schedules: { newAgentSchedules: async () => [], setScheduleModel: async () => {} },
    notify: async (text) => { notified.push(text); },
    ...changes,
  });
  return { open, features, installs, notified, path: join(directory, "features.json") };
}

async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await done())) await new Promise((resolve) => setTimeout(resolve, 2));
}

/** Skill folders that remember what is in them, and can refuse a copy. */
function disk(states: SkillStatus[]) {
  const places = new Map(states.map((status) => [`${status.folder}/${status.name}`, status]));
  const refused = new Set<string>();
  const copied: string[] = [];
  return {
    copied,
    refused,
    set: (status: SkillStatus) => places.set(`${status.folder}/${status.name}`, status),
    skills: {
      status: async () => [...places.values()],
      install: async ({ name, folder }: { name: string; folder: string }) => {
        const place = `${folder}/${name}`;
        if (refused.has(place)) throw new Error("read-only");
        copied.push(place);
        const status = skill(name, "installed", folder);
        places.set(place, status);
        return status;
      },
    },
  };
}

test("the first start installs the missing skills, in every folder, and a skill deleted later stays deleted", async (t) => {
  const { copied, set, skills } = disk([skill("a", "missing"), skill("a", "missing", "/other"), skill("b", "foreign"), skill("c", "changed"), skill("d", "outdated")]);
  const { open } = await setup(t, { skills });
  await open().start();
  assert.deepEqual(copied, ["/skills/a", "/other/a"]);
  set(skill("a", "missing"));
  set(skill("b", "missing"));
  await open().start();
  assert.equal(copied.length, 2);
});

test("a first copy that could not even check the skills is tried again at the next start, with its reason on the screen", async (t) => {
  const { copied, skills } = disk([skill("a", "missing")]);
  let found = false;
  const { open } = await setup(t, {
    skills: { ...skills, status: async () => (found ? skills.status() : Promise.reject(new Error("no plugin folder"))) },
  });
  const first = open();
  await first.start();
  found = true;
  assert.match((await first.read()).problems.join(), /not copied yet: no plugin folder/);
  const second = open();
  await second.start();
  assert.deepEqual(copied, ["/skills/a"]);
  assert.deepEqual((await second.read()).problems, []);
});

test("the reason goes away when the user installs the skills by hand", async (t) => {
  const { skills } = disk([skill("a", "missing")]);
  let found = false;
  const { open } = await setup(t, {
    skills: { ...skills, status: async () => (found ? skills.status() : Promise.reject(new Error("no plugin folder"))) },
  });
  const started = open();
  await started.start();
  assert.equal((await started.read()).problems.length, 1);
  found = true;
  await started.installSkill({ name: "a", folder: "/skills", replace: false });
  assert.deepEqual((await started.read()).problems, []);
});

test("a copy that failed is tried again at each start, and does not bring back what the user deleted since", async (t) => {
  const { copied, refused, set, skills } = disk([skill("a", "missing"), skill("a", "missing", "/other"), skill("b", "foreign")]);
  refused.add("/other/a");
  const { open } = await setup(t, { skills });
  await open().start();
  assert.deepEqual(copied, ["/skills/a"]);
  set(skill("a", "missing"));
  set(skill("b", "missing"));
  const second = open();
  await second.start();
  assert.deepEqual(copied, ["/skills/a"]);
  assert.deepEqual((await second.read()).problems, ["The skill a was not installed in /other: read-only"]);
  refused.clear();
  await open().start();
  assert.deepEqual(copied, ["/skills/a", "/other/a"]);
  set(skill("a", "missing", "/other"));
  await open().start();
  assert.equal(copied.length, 2);
});

test("a skill that the user installed by hand and deleted stays deleted, also while other copies fail", async (t) => {
  const { copied, refused, set, skills } = disk([skill("a", "missing"), skill("b", "missing")]);
  refused.add("/skills/a").add("/skills/b");
  const { open } = await setup(t, { skills });
  const started = open();
  await started.start();
  refused.delete("/skills/a");
  await started.installSkill({ name: "a", folder: "/skills", replace: false });
  set(skill("a", "missing"));
  await open().start();
  assert.deepEqual(copied, ["/skills/a"]);
});

test("a stop between creating the choices and copying loses no skill", async (t) => {
  const { copied, skills } = disk([skill("a", "missing"), skill("b", "missing")]);
  const { open, features } = await setup(t, { skills });
  await features.read();
  await open().start();
  assert.deepEqual(copied, ["/skills/a", "/skills/b"]);
});

const helper = { provider: "p", model: "m", effort: "" };
const nightly = { id: "s1", name: "Nightly", provider: "p", model: null, paused: false, nextRunAt: "2026-12-28T03:00:00.000Z" };
/** Nothing on the machine asks for a choice. */
const quiet: Partial<SetupDeps> = {
  skills: { status: async () => [skill("a", "installed")], install: async ({ name, folder }) => skill(name, "installed", folder) },
  superpowers: { status: async () => there, install: async () => there },
};
test("the snapshot names the home folder, so that the screen can write it as ~", async (t) => {
  const { open } = await setup(t);
  assert.equal((await open().read()).home, "/home/ana");
});

const openIds = async (setup: Setup) => (await setup.read()).open.map(({ id }) => id);

test("each start of the plugin asks the user once, until the setup is complete; looking at the screen is no answer", async (t) => {
  const { open, notified } = await setup(t, quiet);
  const first = open();
  await first.start();
  await first.start();
  assert.equal(notified.length, 1);
  const second = open();
  await second.start();
  assert.equal(notified.length, 2);
  assert.deepEqual(await openIds(second), ["helper", "light-grep"]);
  await second.save({ helper, lightGrep: { enabled: false, folders: [] } });
  assert.deepEqual(await openIds(second), ["review"]);
  await open().start();
  assert.equal(notified.length, 3);
  await second.save({ review: { enabled: true } });
  const { open: left, features } = await second.read();
  assert.deepEqual(left, []);
  assert.ok(features.setupCompletedAt);
  await open().start();
  assert.equal(notified.length, 3);
});

test("the notice names what the look at the machine found open", async (t) => {
  const { open, features, notified } = await setup(t, { ...quiet, skills: { status: async () => [skill("b", "foreign")], install: async () => skill("b", "installed") } });
  await features.update((saved) => ({ ...saved, helper, settledQuestions: ["review", "light-grep"] }));
  await open().start();
  assert.match(String(notified), /skills that differ/);
  assert.doesNotMatch(String(notified), /light grep/);
});

test("a user whose setup was done by the old rule gets the open questions and the notice again", async (t) => {
  const { open, features, notified, path } = await setup(t, quiet);
  const { setupCompletedAt, settledQuestions, ...old } = await features.read();
  await writeFile(path, JSON.stringify({ ...old, helper, setupDoneAt: "2026-12-26T00:00:00.000Z" }));
  const started = open();
  await started.start();
  assert.equal(notified.length, 1);
  assert.deepEqual(await openIds(started), ["review", "light-grep"]);
});

test("no notice when what was left got solved outside the plugin", async (t) => {
  const { open, features, notified } = await setup(t, quiet);
  await features.update((saved) => ({ ...saved, helper, settledQuestions: ["review", "light-grep"] }));
  await open().start();
  assert.equal(notified.length, 0);
  assert.ok((await features.read()).setupCompletedAt);
});

test("a question can be skipped, one that does not exist cannot, and the rest can be skipped at once", async (t) => {
  const { open, features } = await setup(t);
  const started = open();
  assert.deepEqual(await openIds(started), ["helper", "light-grep", "superpowers", "skill:/skills/b", "skill:/skills/c", "skill:/skills/d"]);
  await started.skip("light-grep");
  await started.skip("skill:/skills/b");
  assert.deepEqual(await openIds(started), ["helper", "superpowers", "skill:/skills/c", "skill:/skills/d"]);
  await assert.rejects(started.skip("skill:/skills/zzz"), /not one of the setup questions/);
  await started.skipRest();
  assert.deepEqual(await openIds(started), []);
  assert.equal((await features.read()).helper, null);
});

test("the setup is not complete while a check fails, and the developer can still end it", async (t) => {
  const { open, features } = await setup(t, { ...quiet, schedules: { newAgentSchedules: async () => { throw new Error("offline"); }, setScheduleModel: async () => {} } });
  await features.update((saved) => ({ ...saved, helper, settledQuestions: ["review", "light-grep"] }));
  const snapshot = await open().read();
  assert.deepEqual([snapshot.open, snapshot.features.setupCompletedAt], [[], null]);
  assert.match(snapshot.problems.join(), /schedules[^]*offline/);
  assert.ok((await open().skipRest()).setupCompletedAt);
});

test("starting to install the superpowers skills answers their question", async (t) => {
  const { open } = await setup(t, { superpowers: { status: async () => notThere, install: async () => notThere } });
  const started = open();
  await started.installSuperpowers("claude");
  assert.ok(!(await openIds(started)).includes("superpowers"));
});

test("a schedule without a model gets one of its provider's models, and only that", async (t) => {
  const set: string[][] = [];
  const saved = [nightly, { ...nightly, id: "s2", model: "m" }];
  const { open } = await setup(t, {
    ...quiet,
    schedules: { newAgentSchedules: async () => saved as never, setScheduleModel: async (id, model) => { set.push([id, model]); } },
  });
  const { schedules, open: left } = await open().read();
  assert.deepEqual(schedules.map(({ id, name, nextRunAt }) => [id, name, nextRunAt]), [["s1", "Nightly", nightly.nextRunAt]]);
  assert.ok(left.some(({ id }) => id === "schedule:s1"));
  await assert.rejects(open().setScheduleModel("s1", "other"), /not a model of p/);
  await assert.rejects(open().setScheduleModel("s2", "m"), /has a model already, or is gone/);
  await open().setScheduleModel("s1", "m");
  assert.deepEqual(set, [["s1", "m"]]);
});

test("the setup agent gets the first line counts also while light grep is off", async (t) => {
  const { open } = await setup(t, { projects: async () => ["/one"] });
  assert.deepEqual((await open().look("always")).firstLines.map(({ folder }) => folder), ["/one"]);
});

test("a copy that fails is a problem on the screen, and the rest goes on", async (t) => {
  const installed: string[] = [];
  const { open, notified } = await setup(t, {
    skills: {
      status: async () => [skill("a", "missing"), skill("b", "missing")],
      install: async ({ name, folder }) => {
        if (name === "a") throw new Error("disk full");
        installed.push(name);
        return skill(name, "installed", folder);
      },
    },
  });
  const started = open();
  await started.start();
  assert.deepEqual(installed, ["b"]);
  assert.equal(notified.length, 1);
  assert.deepEqual((await started.read()).problems, ["The skill a was not installed in /skills: disk full"]);
  await started.installSkill({ name: "b", folder: "/skills", replace: false });
  assert.equal((await started.read()).problems.length, 1);
});

test("a copy that works later clears its problem", async (t) => {
  let full = true;
  const { open } = await setup(t, {
    skills: {
      status: async () => [skill("a", "missing")],
      install: async ({ name, folder }) => {
        if (full) throw new Error("disk full");
        return skill(name, "installed", folder);
      },
    },
  });
  const started = open();
  await started.start();
  full = false;
  await started.installSkill({ name: "a", folder: "/skills", replace: false });
  assert.deepEqual((await started.read()).problems, []);
});

test("nothing about the skills or the notice stops the start", async (t) => {
  const broken = async () => { throw new Error("broken"); };
  const { open } = await setup(t, { skills: { status: broken, install: broken }, notify: broken });
  await open().start();
});

test("the screen gets every part that can be read, and why another cannot", async (t) => {
  const { open, features } = await setup(t, {
    superpowers: { status: async () => { throw new Error("no command"); }, install: async () => there },
    firstLines: {
      status: async (folder) => {
        if (folder === "/gone") throw new Error("no folder");
        return { folder, git: true, total: 3, missing: 1, running: false, error: null };
      },
    },
  });
  await features.update((saved) => ({ ...saved, lightGrep: { enabled: true, folders: ["/docs", "/gone"] } }));
  const snapshot = await open().read();
  assert.equal(snapshot.skills.length, 5);
  assert.equal(snapshot.superpowers, null);
  assert.equal(snapshot.superpowersBenefits, "good for you");
  assert.deepEqual(snapshot.firstLines, [{ folder: "/docs", git: true, total: 3, missing: 1, running: false, error: null }]);
  assert.equal(snapshot.problems.length, 2);
  assert.match(snapshot.problems.join("\n"), /no command[^]*\/gone: no folder/);
});

test("a folder that no longer exists is left out without an error, and any other failure is told", async (t) => {
  const gone = join(tmpdir(), "setup-no-such-folder");
  const { open, features } = await setup(t, {
    ...quiet,
    firstLines: {
      status: async (folder) => {
        if (folder === "/no-git") throw Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT", path: "git" });
        await stat(folder);
        throw new Error("unexpected");
      },
    },
  });
  await features.update((saved) => ({ ...saved, lightGrep: { enabled: true, folders: [gone, "/no-git"] } }));
  const { problems, firstLines, features: after } = await open().read();
  assert.deepEqual([problems, firstLines], [["/no-git: spawn git ENOENT"], []]);
  assert.deepEqual(after.lightGrep.folders, [gone, "/no-git"], "a drive can come back");
});

test("installed superpowers are remembered, however they got there", async (t) => {
  const found = await setup(t, { superpowers: { status: async () => there, install: async () => there } });
  assert.equal((await found.open().read()).features.superpowers, "installed");
  assert.equal((await found.features.read()).superpowers, "installed");

  const asked = await setup(t);
  assert.equal((await asked.open().read()).features.superpowers, "ask");
  await asked.open().installSuperpowers("claude");
  assert.equal((await asked.features.read()).superpowers, "installed");
});

test("saving changes the choices, and an item can leave the keep list", async (t) => {
  const { open, features } = await setup(t);
  await features.update((saved) => ({ ...saved, keep: ["skill:a", "tool:b"] }));
  const helper = { provider: "p", model: "m", effort: "" };
  assert.deepEqual((await open().save({ helper })).helper, helper);
  assert.deepEqual((await open().removeKeep("skill:a")).keep, ["tool:b"]);
});

test("the screen gets the words that the plugin adds to agents", async (t) => {
  const { open } = await setup(t);
  assert.deepEqual((await open().read()).rules, [EVIDENCE_RULE, REVIEW_RULE, SUMMARY_RULE]);
  await open().save({ lightGrep: { enabled: true, folders: [] } });
  assert.deepEqual((await open().read()).rules, [EVIDENCE_RULE, REVIEW_RULE, SUMMARY_RULE, LIGHT_GREP_INSTRUCTIONS]);
});

test("light grep counts every project and picked folder once, and only while it is on", async (t) => {
  const { open } = await setup(t, { projects: async () => ["/one", "/two"] });
  await open().save({ lightGrep: { enabled: false, folders: ["/two", "/three"] } });
  assert.deepEqual((await open().read()).firstLines, []);
  await open().save({ lightGrep: { enabled: true, folders: ["/two", "/three"] } });
  assert.deepEqual((await open().read()).firstLines.map(({ folder }) => folder), ["/one", "/two", "/three"]);
});

test("a project that is slow to count does not hold the screen, and few are counted at once", async (t) => {
  let running = 0;
  let most = 0;
  const slow = new Set(["/p3"]);
  const { open } = await setup(t, {
    projects: async () => Array.from({ length: 12 }, (_, index) => `/p${index}`),
    checkWaitMs: 50,
    firstLines: {
      status: async (folder) => {
        most = Math.max(most, ++running);
        if (slow.has(folder)) return new Promise(() => {});
        await new Promise((resolve) => setImmediate(resolve));
        running -= 1;
        return { folder, git: true, total: 1, missing: 0, running: false, error: null };
      },
    },
  });
  await open().save({ lightGrep: { enabled: true, folders: [] } });
  const { firstLines, problems } = await open().read();
  assert.equal(firstLines.length, 11);
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /^\/p3: /);
  assert.equal(most, 4);
});

test("picked folders are counted when the projects cannot be listed", async (t) => {
  const { open } = await setup(t, { projects: async () => { throw new Error("offline"); } });
  await open().save({ lightGrep: { enabled: true, folders: ["/docs"] } });
  const { firstLines, problems } = await open().read();
  assert.deepEqual(firstLines.map(({ folder }) => folder), ["/docs"]);
  assert.match(problems.join(), /projects[^]*offline/);
});

test("a check that hangs becomes a problem, and the rest of the screen still comes", async (t) => {
  const hang = () => new Promise<never>(() => {});
  const { open } = await setup(t, {
    checkWaitMs: 30,
    skills: { status: hang, install: hang },
    superpowers: { status: hang, install: hang },
    projects: hang,
  });
  await open().save({ lightGrep: { enabled: true, folders: [] } });
  const snapshot = await open().read();
  assert.deepEqual(snapshot.skills, []);
  assert.equal(snapshot.superpowers, null);
  assert.equal(snapshot.rules.length, 4);
  assert.equal(snapshot.problems.length, 3);
  assert.match(snapshot.problems.join("\n"), /skills could not[^]*superpowers[^]*projects/);
});

test("a check of the skills that fails is tried again while the plugin runs", async (t) => {
  const { copied, skills } = disk([skill("a", "missing")]);
  let tries = 0;
  const { open, features } = await setup(t, {
    retryMs: 5,
    skills: { ...skills, status: async () => (++tries < 3 ? Promise.reject(new Error("offline")) : skills.status()) },
  });
  const started = open();
  await started.start();
  assert.deepEqual(copied, []);
  await until(async () => (await features.read()).settledSkills === null);
  assert.deepEqual(copied, ["/skills/a"]);
  started.stop();
  assert.deepEqual((await started.read()).problems, []);
});

test("setup choices that cannot be read stop nothing else, and count again once the file is repaired", async (t) => {
  const { copied, skills } = disk([skill("a", "missing")]);
  const { open, notified, path } = await setup(t, { retryMs: 5, skills });
  await writeFile(path, "{ broken");
  const started = open();
  await started.start();
  await assert.rejects(started.read(), /features\.json/);
  assert.equal(await readFile(path, "utf8"), "{ broken");
  assert.deepEqual([copied, notified], [[], []]);
  await rm(path);
  // The notice can come one retry before the copy: the file may be repaired between their two reads.
  await until(() => notified.length === 1 && copied.length > 0);
  started.stop();
  assert.deepEqual(copied, ["/skills/a"]);
});

test("a notice that hangs does not hold the start", async (t) => {
  const { open } = await setup(t, { noticeWaitMs: 5, notify: () => new Promise(() => {}) });
  await open().start();
});

test("before a helper is chosen, the screen gets what the plugin's own agents could do on each provider", async (t) => {
  const { open } = await setup(t);
  assert.deepEqual((await open().read()).helperSupport, [{ provider: "good", note: null }, { provider: "free", note: "may run commands" }]);
  const failing = await setup(t, { helperSupport: async () => { throw new Error("offline"); } });
  const { helperSupport, problems } = await failing.open().read();
  assert.deepEqual(helperSupport, []);
  assert.match(problems.join(), /providers[^]*offline/);
});

test("the setup is complete only when the skills were checked and nothing is wrong with them", async (t) => {
  const finish = async (problem: () => Promise<string | null>) => {
    const { open, features } = await setup(t, { ...quiet, skills: { ...quiet.skills!, problem } });
    await features.update((saved) => ({ ...saved, helper, settledQuestions: ["review", "light-grep"] }));
    const { features: after, problems } = await open().read();
    return { completed: after.setupCompletedAt !== null, problems: problems.join() };
  };
  assert.deepEqual(await finish(async () => null), { completed: true, problems: "" });
  assert.deepEqual(await finish(async () => "the record of the skills is damaged"), { completed: false, problems: "the record of the skills is damaged" });
  const failed = await finish(async () => { throw new Error("no access"); });
  assert.equal(failed.completed, false);
  assert.match(failed.problems, /skills could not be checked: no access/);
});

test("with the copying of skills off, the start copies none and the setup asks nothing about them", async (t) => {
  const { copied, skills } = disk([skill("a", "missing"), skill("b", "foreign")]);
  const { open, features } = await setup(t, { ...quiet, skills: { ...skills, problem: async () => "damaged" } });
  await features.update((saved) => ({ ...saved, copySkills: false, helper, settledQuestions: ["review", "light-grep"] }));
  const started = open();
  await started.start();
  assert.deepEqual(copied, []);
  const snapshot = await started.read();
  assert.deepEqual([snapshot.open, snapshot.skills.length], [[], 2]);
  assert.ok(snapshot.features.setupCompletedAt, "what is wrong with the skills holds nothing up");
  assert.equal((await started.installSkill({ name: "b", folder: "/skills", replace: true })).state, "installed", "by hand it still works");
  await started.save({ copySkills: true });
  await open().start();
  assert.deepEqual(copied, ["/skills/b", "/skills/a"]);
});

test("with the model rule off, no schedule is read or asked about", async (t) => {
  let reads = 0;
  const { open } = await setup(t, {
    ...quiet, schedules: { newAgentSchedules: async () => { reads += 1; return [nightly] as never; }, setScheduleModel: async () => {} },
  });
  const started = open();
  await started.save({ requireModel: false });
  const { schedules, open: left } = await started.read();
  assert.deepEqual([reads, schedules, left.map(({ id }) => id)], [0, [], ["helper", "light-grep"]]);
  await started.save({ requireModel: true });
  assert.ok((await openIds(started)).includes("schedule:s1"));
});
