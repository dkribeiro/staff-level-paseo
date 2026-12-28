import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { FeaturesStore } from "./features.ts";
import { lightGrepLaunch } from "./light-grep.ts";
import { agentRefusal } from "./light-grep/claude/agent-model.mjs";
import { shorterResult } from "./light-grep/omp.mjs";
import openCode, { shorterText } from "./light-grep/opencode/server.js";
import { TOOL_NOTICE } from "./light-grep/summary.mjs";

const programs = fileURLToPath(new URL("./light-grep", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "light-grep-hook-"));
after(() => rmSync(root, { recursive: true, force: true }));

function put(path: string, text: string): string {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}
const doc = put("docs/a.md", "<!-- When to read: before a release -->\nneedle\nneedle\n");
const code = put("a.ts", "needle\n");

function hook(event: unknown, env: Record<string, string> = {}) {
  const { stdout, status } = spawnSync(process.execPath, [join(programs, "claude/hook.mjs")], {
    input: typeof event === "string" ? event : JSON.stringify(event),
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: root, ...env },
  });
  assert.equal(status, 0);
  return stdout === "" ? null : JSON.parse(stdout).hookSpecificOutput;
}

const grepped = (input: object, response: object) => hook({
  hook_event_name: "PostToolUse", tool_name: "Grep", cwd: root, tool_input: input, tool_response: response,
});

test("Claude's Grep shows a Markdown file's first line and keeps other matches", () => {
  const response = { mode: "content", numFiles: 0, filenames: [], content: "docs/a.md:2:needle\ndocs/a.md:3:needle\na.ts:1:needle", numLines: 3, totalLines: 3 };
  assert.deepEqual(grepped({ pattern: "needle", output_mode: "content" }, response), {
    hookEventName: "PostToolUse",
    updatedToolOutput: {
      ...response,
      content: `${TOOL_NOTICE}\ndocs/a.md: When to read: before a release (2 matches)\na.ts:1:needle`,
      numLines: 3,
    },
  });
});

test("Claude's Grep of one Markdown file has no names in its lines", () => {
  const found = grepped({ pattern: "needle", path: doc, output_mode: "content" }, { mode: "content", content: "2:needle\n3:needle", numLines: 2 });
  assert.equal(found.updatedToolOutput.content, `${TOOL_NOTICE}\n${doc}: When to read: before a release (2 matches)`);
});

test("Claude's Grep stays as it is without Markdown content", () => {
  assert.equal(grepped({ pattern: "needle" }, { mode: "files_with_matches", filenames: ["docs/a.md"], numFiles: 1 }), null);
  assert.equal(grepped({ pattern: "needle" }, { mode: "content", content: "a.ts:1:needle" }), null);
  assert.equal(grepped({ pattern: "needle", path: code }, { mode: "content", content: "1:needle" }), null);
  assert.equal(grepped({ pattern: "needle", "-o": true }, { mode: "content", content: "docs/a.md:2:needle" }), null);
});

test("the session's shell file loads light grep once and keeps what is there", () => {
  const file = put("env file.sh", "export A=1");
  const env = { CLAUDE_ENV_FILE: file, STAFF_LIGHT_GREP_DIR: "/it's/here" };
  hook({ hook_event_name: "SessionStart" }, env);
  hook({ hook_event_name: "SessionStart" }, env);
  assert.equal(readFileSync(file, "utf8"), "export A=1\nif [ -r '/it'\\''s/here/shell.sh' ]; then . '/it'\\''s/here/shell.sh'; fi\n");
});

test("a subagent call without a model is refused, and the reason says what to do", () => {
  const call = (input: object) => hook({ hook_event_name: "PreToolUse", tool_name: "Agent", cwd: root, tool_input: input });
  const refused = call({ prompt: "x", subagent_type: "general-purpose" });
  assert.equal(refused.permissionDecision, "deny");
  assert.match(refused.permissionDecisionReason, /`model`/);
  assert.equal(call({ prompt: "x", model: "haiku" }), null);
  assert.equal(call({ prompt: "x", subagent_type: "fork" }), null);
});

test("a hook that gets something it does not know prints nothing", () => {
  assert.equal(hook("not json"), null);
  assert.equal(hook({ hook_event_name: "PostToolUse" }), null);
});

test("agent types with a model of their own may leave it out", () => {
  const project = join(root, "project");
  put("project/.claude/agents/own.md", "---\nname: own\nmodel: haiku\n---\n");
  put("project/.claude/agents/none.md", "---\nname: none\n---\n");
  put("project/.claude/agents/same.md", "---\nname: same\nmodel: inherit # as the parent\n---\n");
  put("config/agents/mine.md", "---\nname: mine\nmodel: \"sonnet\"\n---\n");
  put("config/agents/none.md", "---\nname: none\nmodel: opus\n---\n");
  put("installed/agents/checker.md", "---\nname: checker\nmodel: haiku\n---\n");
  put("config/plugins/installed_plugins.json", JSON.stringify({ plugins: { "tools@shop": [{ installPath: join(root, "installed") }] } }));
  const env = { CLAUDE_CONFIG_DIR: join(root, "config") };
  const allowed = (type: string) => agentRefusal({ subagent_type: type }, join(project, "src"), env) === null;
  assert.ok(allowed("own") && allowed("mine") && allowed("tools:checker") && allowed("statusline-setup"));
  assert.ok(!allowed("same") && !allowed("Explore") && !allowed("other:checker"));
  assert.ok(!allowed("none"), "the project's definition goes before the user's");
  assert.equal(agentRefusal({}, project, { ...env, CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" }), null);
});

test("review 13: built-in types with their own model, and plugin agents in a subfolder, may leave it out", () => {
  const env = { CLAUDE_CONFIG_DIR: join(root, "nested-config") };
  put("nested/agents/review/security.md", "---\nname: security\nmodel: haiku\n---\n");
  put("nested/agents/review/plain.md", "---\nname: plain\n---\n");
  put("nested-config/plugins/installed_plugins.json", JSON.stringify({ plugins: { "tools@shop": [{ installPath: join(root, "nested") }] } }));
  const allowed = (type: string) => agentRefusal({ subagent_type: type }, root, env) === null;
  // https://code.claude.com/docs/en/sub-agents#built-in-subagents
  for (const type of ["statusline-setup", "claude-code-guide", "web-fetch", "tools:review:security"]) assert.ok(allowed(type), type);
  for (const type of ["claude", "Explore", "Plan", "general-purpose", "tools:security", "tools:other:security", "tools:review:plain"]) {
    assert.ok(!allowed(type), type);
  }
});

test("review 4: the harness tools leave a binary Markdown file alone", () => {
  const binary = put("docs/binary.md", "head\0hidden\nneedle\n");
  assert.equal(grepped({ pattern: "needle", path: binary }, { mode: "content", content: "2:needle" }), null);
  assert.equal(shorterText(`${binary}:\n  Line 2: needle`), `${binary}:\n  Line 2: needle`);
  assert.equal(shorterResult({ toolName: "grep", details: { cwd: root, fileMatches: [{ path: "docs/binary.md", count: 1 }] } }), undefined);
});

test("OpenCode's grep shows a Markdown file's first line and keeps other matches", () => {
  const text = `Found 3 matches\n${doc}:\n  Line 2: needle\n  Line 3: needle\n\n${code}:\n  Line 1: needle`;
  assert.equal(shorterText(text), `${TOOL_NOTICE}\nFound 3 matches\n${doc}: When to read: before a release (2 matches)\n${code}:\n  Line 1: needle`);
  const plain = `Found 1 matches\n${code}:\n  Line 1: needle`;
  assert.equal(shorterText(plain), plain);
});

test("the OpenCode plugin changes only a grep that worked", async () => {
  let change = (_event: unknown) => {};
  await openCode.setup({ tool: { hook: async (_name: string, run: typeof change) => { change = run; } } });
  const event = (tool: string, status: string) => {
    const made = { tool, status, result: { content: [{ type: "text", text: `${doc}:\n  Line 2: needle` }] } };
    change(made);
    return made.result.content[0]?.text ?? "";
  };
  assert.match(event("grep", "completed"), /\(1 match\)/);
  assert.doesNotMatch(event("read", "completed"), /\(1 match\)/);
  assert.doesNotMatch(event("grep", "error"), /\(1 match\)/);
});

test("Oh My Pi's grep changes only when every match is in Markdown", () => {
  const result = (...paths: string[]) => shorterResult({
    toolName: "grep", isError: false, details: { cwd: root, fileMatches: paths.map((path) => ({ path, count: 2 })) },
  });
  assert.equal(result("docs/a.md")?.content[0]?.text, `${TOOL_NOTICE}\ndocs/a.md: When to read: before a release (2 matches)`);
  assert.equal(result("docs/a.md", "a.ts"), undefined);
  assert.equal(result(), undefined);
});

test("Claude's subagents need a model only while the model rule is on, also in an agent that is open", async () => {
  const dataDir = join(root, "data with space");
  const pluginDir = async () => fileURLToPath(new URL("..", import.meta.url));
  const { env = {} } = await lightGrepLaunch({ provider: "claude", env: {} }, { enabled: true, pluginDir, dataDir, platform: "darwin", environment: {} });
  const installed = env.CLAUDE_CODE_PLUGIN_DIRS ?? "";
  const { hooks } = JSON.parse(readFileSync(join(installed, "hooks/hooks.json"), "utf8"));
  /** What the installed hook says to a subagent without a model, run as Claude Code runs it, with one launch's settings. */
  const decision = () => {
    const printed = execFileSync("/bin/sh", ["-c", hooks.PreToolUse[0].hooks[0].command], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Agent", cwd: root, tool_input: { prompt: "x" } }),
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: root, CLAUDE_PLUGIN_ROOT: installed, ...env },
    });
    return printed === "" ? "goes on" : JSON.parse(printed).hookSpecificOutput.permissionDecision;
  };
  const features = new FeaturesStore(dataDir);
  const rule = (requireModel: boolean) => features.update((saved) => ({ ...saved, requireModel }));

  assert.equal(decision(), "deny", "without a file");
  await rule(false);
  assert.equal(decision(), "goes on");
  await rule(true);
  assert.equal(decision(), "deny");
  writeFileSync(join(dataDir, "features.json"), "{ half");
  assert.equal(decision(), "deny", "with a file that cannot be read");
});
