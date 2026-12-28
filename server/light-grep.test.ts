import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test, { after, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { LIGHT_GREP_INSTRUCTIONS, lightGrepLaunch, lightGrepTool, readMarkdownTool, setFirstLineTool, unreadNote } from "./light-grep.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "light-grep-")));
after(() => rmSync(root, { recursive: true, force: true }));
const plugin = fileURLToPath(new URL("..", import.meta.url));
const data = join(root, "data");
const options = { enabled: true, pluginDir: async () => plugin, dataDir: data, platform: "darwin", environment: { ZDOTDIR: "/daemon" } } as const;
const launch = (request: Parameters<typeof lightGrepLaunch>[0]) => lightGrepLaunch(request, options);

function put(path: string, text: string): void {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
const git = (folder: string, ...args: string[]) => execFileSync("git", args, { cwd: join(root, folder), stdio: "ignore" });
const list = async (folder: string) => (await lightGrepTool().run({ folder }, null)).text;

test("nothing changes while light grep is off, or on Windows", async () => {
  assert.deepEqual(await lightGrepLaunch({ provider: "claude", env: {} }, { ...options, enabled: false }), {});
  assert.deepEqual(await lightGrepLaunch({ provider: "claude", env: {} }, { ...options, platform: "win32" }), {});
});

test("Claude gets the hook plugin beside the ones it has, and keeps its shell's folder", async () => {
  const { env, wrap } = await launch({ provider: "claude", env: { CLAUDE_CODE_PLUGIN_DIRS: "/mine" } });
  assert.equal(wrap, undefined);
  const programs = env?.STAFF_LIGHT_GREP_DIR ?? "";
  assert.equal(env?.CLAUDE_CODE_PLUGIN_DIRS, `/mine${delimiter}${join(programs, "claude")}`);
  assert.equal(env?.STAFF_LIGHT_GREP_NODE, process.execPath);
  assert.ok(!("ZDOTDIR" in (env ?? {})));
});

const RULE = `Evidence: "prove" it, it's 100% \`needed\` $HOME.\nNo guess.`;

test("the rule for Claude's subagents goes along without light grep, and brings nothing of it", async () => {
  const off = { ...options, enabled: false, subagentRule: RULE };
  const { env, wrap } = await lightGrepLaunch({ provider: "claude", env: { CLAUDE_CODE_PLUGIN_DIRS: "/mine" } }, off);
  assert.equal(wrap, undefined);
  assert.deepEqual(Object.keys(env ?? {}).sort(), ["CLAUDE_CODE_PLUGIN_DIRS", "STAFF_SUBAGENT_CONTEXT"]);
  const [mine, plugin = "", ...more] = env?.CLAUDE_CODE_PLUGIN_DIRS?.split(delimiter) ?? [];
  assert.deepEqual([mine, more], ["/mine", []]);
  const { hooks } = JSON.parse(readFileSync(join(plugin, "hooks/hooks.json"), "utf8"));
  assert.deepEqual(Object.keys(hooks), ["SubagentStart"]);
  // Claude Code runs the command in a shell and reads what it prints.
  const printed = execFileSync("/bin/sh", ["-c", hooks.SubagentStart[0].hooks[0].command], { encoding: "utf8", env });
  assert.deepEqual(JSON.parse(printed), { hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: RULE } });
  for (const provider of ["codex", "opencode", "pi", "omp"]) {
    assert.deepEqual(await lightGrepLaunch({ provider, env: {} }, off), {}, provider);
  }
  assert.deepEqual(await lightGrepLaunch({ provider: "claude", env: {} }, { ...off, platform: "win32" }), {});
});

test("light grep and the rule go together", async () => {
  const both = await lightGrepLaunch({ provider: "claude", env: {} }, { ...options, subagentRule: RULE });
  const programs = both.env?.STAFF_LIGHT_GREP_DIR ?? "";
  assert.equal(both.env?.CLAUDE_CODE_PLUGIN_DIRS, [join(programs, "claude"), join(programs, "claude-subagents")].join(delimiter));
  const { env } = await lightGrepLaunch({ provider: "claude", env: {} }, options);
  assert.ok(!("STAFF_SUBAGENT_CONTEXT" in (env ?? {})));
});

test("the programs run from one copy in the data folder, with their hidden files", async () => {
  const opened = await Promise.all([1, 2, 3].map(() => launch({ provider: "claude", env: {} })));
  const programs = opened[0]?.env?.STAFF_LIGHT_GREP_DIR ?? "";
  assert.equal(dirname(programs), join(data, "light-grep"));
  assert.equal(readdirSync(join(data, "light-grep")).length, 1);
  for (const file of ["zsh/.zshenv", "claude/.claude-plugin/plugin.json"]) {
    assert.equal(readFileSync(join(programs, file), "utf8"), readFileSync(join(plugin, "server/light-grep", file), "utf8"));
  }
});

test("Codex, OpenCode and Pi start their shells through light grep, which knows the user's own files", async () => {
  for (const provider of ["codex", "opencode", "pi"]) {
    const { env, wrap } = await launch({ provider, env: { BASH_ENV: "/mine.sh" } });
    const programs = env?.STAFF_LIGHT_GREP_DIR ?? "";
    assert.equal(env?.ZDOTDIR, join(programs, "zsh"));
    assert.equal(env?.STAFF_LIGHT_GREP_ZDOTDIR, "/daemon");
    assert.equal(env?.BASH_ENV, join(programs, "bash-env.sh"));
    assert.equal(env?.STAFF_LIGHT_GREP_BASH_ENV, "/mine.sh");
    assert.ok(!("OPENCODE_CONFIG_CONTENT" in (env ?? {})));
    assert.equal(wrap, undefined);
  }
});

test("an OpenCode with a server of its own also gets the plugin, and keeps its settings", async () => {
  const request = { provider: "opencode", wrap: ["sandbox"] as const, env: { OPENCODE_CONFIG_CONTENT: '{"model":"m","plugin":["mine"]}' } };
  const { env, wrap } = await launch(request);
  assert.equal(wrap, undefined);
  const config = JSON.parse(env?.OPENCODE_CONFIG_CONTENT ?? "");
  assert.equal(config.model, "m");
  assert.equal(config.plugin[0], "mine");
  assert.match(config.plugin[1], /^file:\/\/.*\/opencode$/);
});

test("Oh My Pi gets its extension by a wrap, only when there is no other", async () => {
  assert.deepEqual(await launch({ provider: "omp", env: {}, wrap: ["sandbox"] }), {});
  const { wrap } = await launch({ provider: "omp", env: {} });
  const printed = execFileSync(wrap?.[0] ?? "", [...(wrap ?? []).slice(1), "/bin/echo", "a b", "c"], { encoding: "utf8" });
  assert.match(printed, /^a b c --extension .*\/omp\.mjs\n$/);
});

test("light_grep lists first lines with paths, and leaves out what Git ignores", async () => {
  put("repo/a.md", "<!-- When to read: before a release -->\n# A\n");
  put("repo/docs/b.md", "# B\n");
  put("repo/docs/new file.md", "# Not in Git yet\n");
  put("repo/node_modules/x/c.md", "# C\n");
  put("repo/secret/d.md", "# D\n");
  put("repo/e.ts", "e\n");
  put("repo/.gitignore", "secret\n");
  put("repo/gone.md", "# Gone\n");
  git("repo", "init", "-q");
  git("repo", "add", "a.md", "docs/b.md", "gone.md");
  rmSync(join(root, "repo/gone.md"));
  put("repo/inner/f.md", "# Inner\n");
  git("repo/inner", "init", "-q");
  const at = (path: string) => join(root, "repo", path);
  assert.equal(await list(join(root, "repo")), [
    `${at("a.md")}: When to read: before a release`,
    `${at("docs/b.md")}: # B`,
    `${at("docs/new file.md")}: # Not in Git yet`,
    `${at("inner/f.md")}: # Inner`,
  ].join("\n"));
  assert.equal(await list(at("docs")), `${at("docs/b.md")}: # B\n${at("docs/new file.md")}: # Not in Git yet`);
});

test("review 10: light_grep lists the files in a submodule, and skips one that is not checked out", async () => {
  put("parent/top.md", "# Top\n");
  put("parent/sub/in.md", "# In\n");
  put("parent/sub/.gitignore", "out.md\n");
  put("parent/sub/out.md", "# Out\n");
  git("parent/sub", "init", "-q");
  git("parent/sub", "add", ".");
  git("parent/sub", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "x");
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: join(root, "parent/sub"), encoding: "utf8" }).trim();
  git("parent", "init", "-q");
  git("parent", "add", "top.md");
  mkdirSync(join(root, "parent/empty"));
  for (const name of ["sub", "empty", "gone"]) git("parent", "update-index", "--add", "--cacheinfo", `160000,${commit},${name}`);
  assert.equal(await list(join(root, "parent")), `${join(root, "parent/sub/in.md")}: # In\n${join(root, "parent/top.md")}: # Top`);
});

test("outside a repository, each repository inside keeps its own ignored files", async () => {
  put("work/top.md", "# Top\n");
  put("work/node_modules/x.md", "# X\n");
  put("work/one/in.md", "# In\n");
  put("work/one/out.md", "# Out\n");
  put("work/one/.gitignore", "out.md\n");
  git("work/one", "init", "-q");
  assert.equal(await list(join(root, "work")), `${join(root, "work/one/in.md")}: # In\n${join(root, "work/top.md")}: # Top`);
});

test("a long list is cut and says how to go on", async () => {
  for (let index = 0; index < 401; index += 1) put(`many/${String(index).padStart(3, "0")}.md`, "# Many\n");
  const lines = (await list(join(root, "many"))).split("\n");
  assert.equal(lines.filter((line) => line.endsWith("# Many")).length, 400);
  assert.match(lines.at(-1) ?? "", /400 of 401 Markdown files\. Narrow the folder/);
});

/** Takes permissions away from folders until the test ends. */
function lock(t: TestContext, paths: string[], mode = 0o000): void {
  t.after(() => {
    for (const path of paths) chmodSync(join(root, path), 0o700);
  });
  for (const path of paths) chmodSync(join(root, path), mode);
}
const unread = (...paths: string[]) => `Not listed, because these folders could not be read:\n${paths.map((path) => join(root, path)).join("\n")}`;

test("a folder inside that cannot be read is named, and the rest is listed", async (t) => {
  put("closed/a.md", "# A\n");
  put("closed/shut/b.md", "# B\n");
  put("closed/flat/c.md", "# C\n");
  lock(t, ["closed/shut"]);
  lock(t, ["closed/flat"], 0o400);
  assert.equal(await list(join(root, "closed")), `${join(root, "closed/a.md")}: # A\n\n${unread("closed/flat", "closed/shut")}`);
});

test("in a repository, folders that cannot be read are named too, with tracked files or new ones", async (t) => {
  put("held/a.md", "# A\n");
  put("held/kept/deeper/b.md", "# B\n");
  put("held/new/c.md", "# C\n");
  git("held", "init", "-q");
  git("held", "add", "a.md", "kept");
  lock(t, ["held/kept", "held/new"]);
  assert.equal(await list(join(root, "held")), `${join(root, "held/a.md")}: # A\n\n${unread("held/kept", "held/new")}`);
});

test("a folder of a repository names only what is in it", async (t) => {
  put("part/in/a.md", "# A\n");
  put("part/in/shut/b.md", "# B\n");
  git("part", "init", "-q");
  lock(t, ["part/in/shut"]);
  assert.equal(await list(join(root, "part/in")), `${join(root, "part/in/a.md")}: # A\n\n${unread("part/in/shut")}`);
});

test("with nothing else to list, the folder that cannot be read is still named", async (t) => {
  put("void/shut/b.md", "# B\n");
  lock(t, ["void/shut"]);
  const text = await list(join(root, "void"));
  assert.match(text, /^No Markdown files/);
  assert.ok(text.endsWith(unread("void/shut")), text);
});

test("a submodule that cannot be read is named", async (t) => {
  put("holder/top.md", "# Top\n");
  put("holder/sub/in.md", "# In\n");
  git("holder", "init", "-q");
  git("holder", "add", "top.md");
  git("holder", "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
  lock(t, ["holder/sub"]);
  assert.equal(await list(join(root, "holder")), `${join(root, "holder/top.md")}: # Top\n\n${unread("holder/sub")}`);
});

test("the note on thousands of folders that cannot be read is made at once", () => {
  const folders = Array.from({ length: 10_000 }, (_, index) => join(root, "many", `d${index}`));
  const before = Date.now();
  const note = unreadNote([...folders, ...folders.slice(0, 5)]);
  assert.ok(Date.now() - before < 2000, `took ${Date.now() - before} ms`);
  assert.match(note, /\nand 9980 more$/);
});

test("a folder inside a named one is left out, also with a neighbour that sorts between the two", () => {
  const note = unreadNote(["side/a/x", "side/a b", "side/a", "side/a b"].map((path) => join(root, path)));
  assert.equal(note, `\n\n${unread("side/a", "side/a b")}`);
});

test("a link to a pipe is not read, which would never end", async (t) => {
  put("piped/a.md", "# A\n");
  const pipe = join(root, "piped/pipe");
  execFileSync("mkfifo", [pipe]);
  symlinkSync("pipe", join(root, "piped/b.md"));
  git("piped", "init", "-q");
  // Ends the wait of a read that did open the pipe, so that this test then fails and does not hang.
  const writer = spawn("sh", ["-c", 'sleep 2; echo "# Read" > "$0"', pipe], { stdio: "ignore" });
  t.after(() => writer.kill());
  assert.equal(await list(join(root, "piped")), `${join(root, "piped/a.md")}: # A`);
});

test("a broken submodule is named, and the rest is listed", async () => {
  put("torn/top.md", "# Top\n");
  put("torn/sub/in.md", "# In\n");
  put("torn/sub/.git", "gitdir: ../gone\n");
  git("torn", "init", "-q");
  git("torn", "add", "top.md");
  git("torn", "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
  assert.equal(await list(join(root, "torn")), `${join(root, "torn/top.md")}: # Top\n\n${unread("torn/sub")}`);
});

test("Git is asked for files in its own language, because its warnings are read", async (t) => {
  put("spoken/a.md", "# A\n");
  git("spoken", "init", "-q");
  // A git that notes the language it was asked in, and then does git's work.
  const log = join(root, "languages");
  put("spy/git", `#!/bin/sh\necho "$LC_ALL $*" >> '${log}'\nPATH="$SPY_PATH" exec git "$@"\n`);
  chmodSync(join(root, "spy/git"), 0o755);
  const saved = { PATH: process.env.PATH, LC_ALL: process.env.LC_ALL, SPY_PATH: process.env.SPY_PATH };
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  Object.assign(process.env, { PATH: `${join(root, "spy")}${delimiter}${saved.PATH}`, SPY_PATH: saved.PATH, LC_ALL: "pt_BR.UTF-8" });
  await list(join(root, "spoken"));
  const listings = readFileSync(log, "utf8").split("\n").filter((line) => line.includes("ls-files"));
  assert.deepEqual([listings.length, listings.filter((line) => !line.startsWith("C "))], [2, []]);
});

test("a folder that cannot be listed gets a plain answer", async () => {
  put("code/a.ts", "");
  assert.match(await list("docs"), /absolute path/);
  assert.match(await list(join(root, "nowhere")), /Cannot list/);
  assert.match(await list(join(root, "code/a.ts")), /not a folder/);
  assert.match(await list(join(root, "code")), /No Markdown files/);
});

test("the tools have the groups that decide which agent gets them", async () => {
  assert.equal(lightGrepTool().group, "light-grep");
  const calls: unknown[] = [];
  const tool = setFirstLineTool({ set: async (...call) => { calls.push(call); return "Done"; } });
  assert.equal(tool.group, "first-lines");
  assert.equal((await tool.run({ path: "a.md", text: "before x" }, "agent-1")).text, "Done");
  assert.deepEqual(calls, [["agent-1", "a.md", "before x"]]);
  await assert.rejects(tool.run({ path: "a.md" }, "agent-1"));
  const read = readMarkdownTool({ read: async (agentId, path) => `${agentId} ${path}` });
  assert.deepEqual([read.name, read.group], ["read_markdown_file", "first-lines"]);
  assert.equal((await read.run({ path: "a.md" }, "agent-1")).text, "agent-1 a.md");
});

test("the instructions name the tool, the way to all matches, and the line for a new file", () => {
  for (const part of ["light_grep", "--full", "<!-- When to read:"]) assert.ok(LIGHT_GREP_INSTRUCTIONS.includes(part));
});
