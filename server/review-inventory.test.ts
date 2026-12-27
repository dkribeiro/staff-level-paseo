import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { listInventory, type InventoryItem } from "./review-inventory.ts";

async function put(path: string, content: string): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  return path;
}

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "review-inventory-"));
  return { home: join(base, "home"), project: join(base, "project") };
}

function named(items: InventoryItem[]): string[] {
  return items.map((item) => `${item.kind}:${item.name}`).sort();
}

function find(items: InventoryItem[], name: string): InventoryItem {
  const item = items.find((entry) => entry.name === name);
  assert.ok(item, `no ${name}`);
  return item;
}

test("lists the user's and the projects' skills, once per name", async () => {
  const { home, project } = await setup();
  await put(join(home, ".claude/skills/alpha/SKILL.md"), "---\nname: alpha-skill\n---\n");
  await put(join(home, ".agents/skills/beta/SKILL.md"), "no frontmatter");
  await put(join(home, ".claude/skills/not-a-skill/readme.md"), "x");
  await put(join(project, ".claude/skills/gamma/SKILL.md"), "x");
  await put(join(project, ".agents/skills/beta/SKILL.md"), "x");

  const { items, problems } = await listInventory({ home, env: {}, roots: [project] });

  assert.deepEqual(problems, []);
  assert.deepEqual(named(items), ["skill:alpha", "skill:beta", "skill:gamma"]);
  assert.deepEqual(find(items, "alpha").aliases, ["alpha-skill"]);
  assert.equal(find(items, "beta").paths.length, 2);
  // Who reads a skill's folder.
  assert.deepEqual(find(items, "alpha").harnesses, ["claude", "opencode"]);
  assert.deepEqual(find(items, "beta").harnesses, ["codex", "opencode", "pi", "omp"]);
  assert.deepEqual(find(items, "gamma").harnesses, ["claude", "opencode"]);
});

test("leaves out skills the plugin or a harness plugin provides", async () => {
  const { home } = await setup();
  await put(join(home, ".claude/skills/orchestrate/SKILL.md"), "x");
  await put(join(home, ".claude/plugins/cache/thing/skills/linked/SKILL.md"), "x");
  await symlink(join(home, ".claude/plugins/cache/thing/skills/linked"), join(home, ".claude/skills/linked"));
  await put(join(home, ".agents/skills/mine/SKILL.md"), "x");

  const { items } = await listInventory({ home, env: {}, roots: [], exclude: [join(home, ".claude/skills/orchestrate")] });

  assert.deepEqual(named(items), ["skill:mine"]);
});

test("reads the MCP servers of every harness", async () => {
  const { home, project } = await setup();
  await put(join(home, ".claude.json"), JSON.stringify({
    mcpServers: { "claude-user": {} },
    projects: { "/somewhere": { mcpServers: { "claude-local": {} } } },
  }));
  await put(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { "claude-project": {} } }));
  await put(join(home, ".codex/config.toml"), [
    "model = \"x\"",
    "[mcp_servers.codex-table]",
    "command = \"a\"",
    "[mcp_servers.codex-table.env]",
    "A = \"1\"",
    "[mcp_servers.\"codex.quoted\"]",
    "[mcp_servers]",
    "codex-inline = { command = \"b\" }",
    "[other]",
    "not-a-server = 1",
  ].join("\n"));
  await put(join(home, ".config/opencode/opencode.jsonc"), [
    "{",
    "  // a comment, and a URL in a string",
    "  \"mcp\": { \"opencode-v1\": { \"type\": \"remote\", \"url\": \"https://x.test/*a*/\" }, },",
    "}",
  ].join("\n"));
  await put(join(project, "opencode.json"), JSON.stringify({ mcp: { servers: { "opencode-v2": { type: "local" } } } }));
  await put(join(home, ".pi/agent/mcp.json"), JSON.stringify({ "mcp-servers": { "pi-server": {} } }));

  const { items, problems } = await listInventory({ home, env: {}, roots: [project] });

  assert.deepEqual(problems, []);
  assert.deepEqual(named(items), [
    "tool:claude-local",
    "tool:claude-project",
    "tool:claude-user",
    "tool:codex-inline",
    "tool:codex-table",
    "tool:codex.quoted",
    "tool:opencode-v1",
    "tool:opencode-v2",
    "tool:pi-server",
  ]);
  assert.deepEqual(find(items, "claude-user").paths, [join(home, ".claude.json")]);
  assert.equal(find(items, "claude-user").type, "mcp");
  const harnesses = (name: string) => find(items, name).harnesses;
  assert.deepEqual(
    ["claude-project", "codex-table", "opencode-v2", "pi-server"].map(harnesses),
    [["claude"], ["codex"], ["opencode"], ["pi"]],
  );
});

test("keeps every harness that configures a server of one name", async () => {
  const { home } = await setup();
  await put(join(home, ".claude.json"), JSON.stringify({ mcpServers: { shared: {} } }));
  await put(join(home, ".pi/agent/mcp.json"), JSON.stringify({ mcpServers: { shared: {} } }));

  const { items } = await listInventory({ home, env: {}, roots: [] });

  assert.deepEqual(find(items, "shared").harnesses, ["claude", "pi"]);
});

test("follows the folders the harnesses are told to use", async () => {
  const { home } = await setup();
  const env = { CODEX_HOME: join(home, "cx"), CLAUDE_CONFIG_DIR: join(home, "cl") };
  await put(join(home, "cx/config.toml"), "[mcp_servers.moved-codex]\n");
  await put(join(home, "cl/.claude.json"), JSON.stringify({ mcpServers: { "moved-claude": {} } }));
  await put(join(home, "cl/skills/moved/SKILL.md"), "x");

  const { items } = await listInventory({ home, env, roots: [] });

  assert.deepEqual(named(items), ["skill:moved", "tool:moved-claude", "tool:moved-codex"]);
});

test("lists _tools scripts and reports a config it cannot parse", async () => {
  const { home, project } = await setup();
  await put(join(project, "_tools/report.py"), "print()");
  const bare = await put(join(project, "_tools/runme"), "#!/bin/sh\n");
  await chmod(bare, 0o755);
  await put(join(project, "_tools/README.md"), "docs");
  await put(join(project, "_tools/.hidden.sh"), "x");
  await put(join(project, "_tools/data.json"), "{}");
  await put(join(home, ".claude.json"), "{ broken");

  const { items, problems } = await listInventory({ home, env: {}, roots: [project] });

  assert.deepEqual(named(items), ["tool:report.py", "tool:runme"]);
  assert.equal(find(items, "report.py").type, "script");
  assert.equal(problems.length, 1);
  assert.match(problems[0], /\.claude\.json/);
});

test("leaves out a script that another script of the folder names", async () => {
  const { home, project } = await setup();
  await put(join(project, "_tools/common.py"), "X = 1");
  await put(join(project, "_tools/main.py"), "from common import X");
  await put(join(project, "_tools/lib.sh"), "x() { :; }");
  await put(join(project, "_tools/deploy.sh"), ". \"$(dirname \"$0\")/lib.sh\"");
  await put(join(project, "_tools/util.js"), "module.exports = 1");
  await put(join(project, "_tools/jobs/nightly.js"), "require('../util')");
  await put(join(project, "_tools/alone.sh"), "echo alone.sh");

  const { items } = await listInventory({ home, env: {}, roots: [project] });

  assert.deepEqual(named(items), ["tool:alone.sh", "tool:deploy.sh", "tool:main.py"]);
});

test("lists an MCP server and a script of one name as two items", async () => {
  const { home, project } = await setup();
  await put(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { notion: { command: "x" } } }));
  await put(join(project, "_tools/notion"), "#!/bin/sh\n");
  await chmod(join(project, "_tools/notion"), 0o755);

  const { items } = await listInventory({ home, env: {}, roots: [project] });

  assert.deepEqual(items.map(({ type, paths }) => [type, paths]),
    [["mcp", [join(project, ".mcp.json")]], ["script", [join(project, "_tools/notion")]]]);
});

test("counts Codex as a reader of a skill its own folder links to", async () => {
  const { home, project } = await setup();
  await put(join(home, ".claude/skills/whole/SKILL.md"), "x");
  await put(join(project, ".claude/skills/one/SKILL.md"), "x");
  await put(join(project, ".claude/skills/other/SKILL.md"), "x");
  await mkdir(join(home, ".codex"), { recursive: true });
  await symlink(join(home, ".claude/skills"), join(home, ".codex/skills"));
  await mkdir(join(project, ".codex/skills"), { recursive: true });
  await symlink(join(project, ".claude/skills/one"), join(project, ".codex/skills/one"));

  const { items, problems } = await listInventory({ home, env: {}, roots: [project] });

  assert.deepEqual(problems, []);
  assert.deepEqual(find(items, "whole").harnesses, ["claude", "opencode", "codex"]);
  assert.deepEqual(find(items, "one").harnesses, ["claude", "opencode", "codex"]);
  assert.deepEqual(find(items, "other").harnesses, ["claude", "opencode"]);
});

test("says which projects a skill is in", async () => {
  const { home, project } = await setup();
  await put(join(home, ".claude/skills/both/SKILL.md"), "x");
  await put(join(project, ".claude/skills/both/SKILL.md"), "x");
  await put(join(home, ".claude/skills/mine/SKILL.md"), "x");

  const { items } = await listInventory({ home, env: {}, roots: [project, home] });

  assert.deepEqual(find(items, "both").projects, [project]);
  assert.deepEqual(find(items, "mine").projects ?? [], []);
});
