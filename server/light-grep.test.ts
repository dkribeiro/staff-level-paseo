import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { LIGHT_GREP_INSTRUCTIONS, lightGrepLaunch, lightGrepTool, readMarkdownTool, setFirstLineTool } from "./light-grep.ts";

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
