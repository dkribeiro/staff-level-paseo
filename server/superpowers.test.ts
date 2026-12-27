import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { runCommand, Superpowers } from "./superpowers.ts";

const CLAUDE_INSTALL = "claude plugin install superpowers --marketplace anthropics/claude-plugins-official";
const OPENCODE_INSTALL = "opencode plugin add superpowers@git+https://github.com/obra/superpowers.git";

/** A machine with the given command line outputs; any other command fails like a missing program. */
async function machine(t: TestContext, outputs: Record<string, string | Error | Promise<{ stdout: string }>>, env: NodeJS.ProcessEnv = {}) {
  const home = await mkdtemp(join(tmpdir(), "superpowers-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  t.mock.method(console, "error", () => {});
  const ran: string[] = [];
  const limits = new Map<string, number>();
  const superpowers = new Superpowers({
    home,
    env,
    run: async (command, args, timeoutMs) => {
      const line = [command, ...args].join(" ");
      ran.push(line);
      limits.set(line, timeoutMs);
      const output = outputs[line] ?? Object.assign(new Error(`not found: ${line}`), { code: "ENOENT" });
      if (output instanceof Error) throw output;
      return typeof output === "string" ? { stdout: output } : output;
    },
  });
  const put = async (path: string, text = "") => {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(join(home, path), text);
  };
  return { superpowers, put, ran, outputs, limits, home };
}

const claude = (plugins: unknown[] = []) => ({
  "claude --version": "2.0.0",
  "claude plugin list --json": JSON.stringify(plugins),
  "claude plugin install --help": "  --marketplace <source>  Install from this source",
});
const opencode = {
  "opencode --version": "opencode v2.0.4",
  "opencode plugin add --help": "Install a plugin and add it to the global configuration",
};
const installedPlugin = { id: "superpowers@claude-plugins-official", scope: "user", enabled: true };

test("with no harness on the machine there is nothing to install and nothing installed", async (t) => {
  const { superpowers } = await machine(t, {});
  assert.deepEqual(await superpowers.status(), { installed: false, foundIn: [], targets: [], unchecked: [], installs: [] });
});

test("offers the verified command for each harness that lacks it", async (t) => {
  const { superpowers } = await machine(t, { ...claude(), ...opencode, "codex --version": "1", "pi --version": "1", "copilot --version": "1" });
  const { installed, targets } = await superpowers.status();
  assert.equal(installed, false);
  assert.deepEqual(targets.map((target) => [target.provider, target.automatic]), [
    ["claude", true], ["codex", false], ["copilot", false], ["opencode", true], ["pi", false],
  ]);
  const command = Object.fromEntries(targets.map((target) => [target.provider, target.command]));
  assert.equal(command.claude, CLAUDE_INSTALL);
  assert.equal(command.opencode, OPENCODE_INSTALL);
  assert.match(command.codex, /\/plugins/);
  assert.match(command.copilot, /copilot plugin install superpowers@superpowers-marketplace/);
  assert.equal(command.pi, "pi install git:github.com/obra/superpowers");
});

test("gives text to run when the CLI's help does not show the command", async (t) => {
  const { superpowers } = await machine(t, {
    ...claude(), "claude plugin install --help": "Usage: claude plugin install <plugin>",
    ...opencode, "opencode plugin add --help": "opencode plugin <module>",
  });
  const { targets } = await superpowers.status();
  assert.deepEqual(targets.map((target) => target.automatic), [false, false]);
  assert.match(targets[0].command, /\/plugin install superpowers@claude-plugins-official/);
  assert.match(targets[1].command, /opencode\.json/);
});

test("finds it where each harness keeps it", async (t) => {
  const { superpowers, put } = await machine(t, {
    ...claude([installedPlugin]), ...opencode, "codex --version": "1", "pi --version": "1", "copilot --version": "1",
  });
  await put(".codex/config.toml", '[plugins."superpowers@openai-curated"]\nenabled = true\n');
  await put(".copilot/installed-plugins/superpowers-marketplace/superpowers/plugin.json");
  await put(".config/opencode/opencode.json", '{ "plugins": ["superpowers@git+https://github.com/obra/superpowers.git"] }');
  await put(".pi/agent/settings.json", '{ "packages": ["git:github.com/obra/superpowers"] }');
  assert.deepEqual(await superpowers.status(), {
    installed: true, foundIn: ["claude", "codex", "copilot", "opencode", "pi"], targets: [], unchecked: [], installs: [],
  });
});

test("does not count a disabled, commented out or project-only install", async (t) => {
  const { superpowers, put } = await machine(t, {
    ...claude([{ ...installedPlugin, scope: "project" }]), ...opencode, "codex --version": "1",
  });
  await put(".codex/config.toml", '[plugins."superpowers@openai-curated"]\nenabled = false\n');
  await put(".config/opencode/opencode.jsonc", '{\n  // "plugin": ["superpowers@git+x"]\n}');
  assert.deepEqual((await superpowers.status()).foundIn, []);
});

test("asks to enable a Claude plugin that is turned off", async (t) => {
  const { superpowers } = await machine(t, claude([{ ...installedPlugin, enabled: false }]));
  assert.deepEqual((await superpowers.status()).targets, [
    { provider: "claude", command: "claude plugin enable superpowers@claude-plugins-official", automatic: false },
  ]);
});

test("finds skills copied by hand, also when the plugin list cannot be read", async (t) => {
  const { superpowers, put } = await machine(t, { "claude --version": "2", "codex --version": "1", "claude plugin list --json": new Error("boom") });
  await put(".claude/skills/using-superpowers/SKILL.md");
  await put(".agents/skills/superpowers/using-superpowers/SKILL.md");
  assert.deepEqual((await superpowers.status()).foundIn, ["claude", "codex"]);
});

test("a plugin list that cannot be read is 'could not check', not 'not installed'", async (t) => {
  for (const list of [new Error("error: unknown option '--json'"), "not json"]) {
    const { superpowers } = await machine(t, { ...claude(), "claude plugin list --json": list });
    const { installed, targets, unchecked } = await superpowers.status();
    assert.deepEqual([installed, targets], [false, []]);
    assert.equal(unchecked[0].provider, "claude");
    assert.match(unchecked[0].reason, /unknown option|JSON/);
    await assert.rejects(superpowers.install({ provider: "claude" }), /Could not check claude/);
  }
});

test("a CLI that fails or hangs is 'could not check', and the rest is still answered", async (t) => {
  const { superpowers, limits } = await machine(t, { ...claude(), "codex --version": new Error("did not answer within 5 s") });
  const { targets, unchecked, installed } = await superpowers.status();
  assert.deepEqual(targets.map((target) => target.provider), ["claude"]);
  assert.deepEqual(unchecked, [{ provider: "codex", reason: "did not answer within 5 s" }]);
  assert.equal(installed, false);
  assert.ok([...limits.values()].every((limit) => limit <= 5000), "every check has a short limit");
});

test("a harness gets under 8 seconds in all, however many commands it takes", async (t) => {
  const { superpowers, outputs, ran } = await machine(t, { ...claude(), ...opencode });
  outputs["claude plugin list --json"] = new Promise(() => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const answer = superpowers.status();
  // The other harness finishes on real file reads; only the clock is mocked.
  while (!ran.includes("claude plugin list --json") || !ran.includes("opencode plugin add --help")) await settle();
  for (let turn = 0; turn < 10; turn += 1) await settle();
  t.mock.timers.tick(7_999);
  const { unchecked, targets } = await answer;
  assert.deepEqual(unchecked.map((entry) => entry.provider), ["claude"]);
  assert.match(unchecked[0].reason, /did not answer within/);
  assert.deepEqual(targets.map((target) => target.provider), ["opencode"]);
});

/** A command that ends when the test says so. */
function pending() {
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const output = new Promise<{ stdout: string }>((resolve, reject) => {
    finish = () => resolve({ stdout: "" });
    fail = reject;
  });
  return { output, finish, fail };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("an install answers at once, runs alone and reports how it ended", async (t) => {
  const command = pending();
  const { superpowers, ran, outputs, limits } = await machine(t, { ...claude(), ...opencode });
  outputs[CLAUDE_INSTALL] = command.output;
  const running = [{ provider: "claude", state: "running", reason: "" }];
  const [first, again] = await Promise.all([superpowers.install({ provider: "claude" }), superpowers.install({ provider: "claude" })]);
  assert.deepEqual(first.installs, running);
  assert.deepEqual(again.installs, running);
  assert.deepEqual((await superpowers.status()).installs, running);
  await assert.rejects(superpowers.install({ provider: "opencode" }), /claude is still running/);
  assert.equal(ran.filter((line) => line === CLAUDE_INSTALL).length, 1);
  assert.equal(limits.get(CLAUDE_INSTALL), 180_000);

  command.finish();
  await settle();
  assert.deepEqual((await superpowers.status()).installs, [{ provider: "claude", state: "done", reason: "" }]);
});

test("a failed install says why and can be tried again", async (t) => {
  const command = pending();
  const { superpowers, outputs } = await machine(t, claude());
  outputs[CLAUDE_INSTALL] = command.output;
  await superpowers.install({ provider: "claude" });
  command.fail(new Error("network is down"));
  await settle();
  assert.deepEqual((await superpowers.status()).installs, [{ provider: "claude", state: "failed", reason: "network is down" }]);
  outputs[CLAUDE_INSTALL] = "ok";
  assert.equal((await superpowers.install({ provider: "claude" })).installs[0].state, "running");
});

test("install says what to run when it cannot do it", async (t) => {
  const { superpowers, ran } = await machine(t, { ...claude(), "pi --version": "1" });
  await assert.rejects(superpowers.install({ provider: "pi" }), /pi install git:github\.com\/obra\/superpowers/);
  await assert.rejects(superpowers.install({ provider: "codex" }), /not on this machine/);
  assert.equal(ran.includes(CLAUDE_INSTALL), false);
  assert.deepEqual((await superpowers.status()).installs, []);
});

test("looks in CLAUDE_CONFIG_DIR instead of ~/.claude when it is set", async (t) => {
  const config = await mkdtemp(join(tmpdir(), "claude-config-"));
  t.after(() => rm(config, { recursive: true, force: true }));
  const { superpowers, put } = await machine(t, claude(), { CLAUDE_CONFIG_DIR: config });
  await put(".claude/skills/using-superpowers/SKILL.md");
  assert.deepEqual((await superpowers.status()).foundIn, []);
  await mkdir(join(config, "skills", "using-superpowers"), { recursive: true });
  assert.deepEqual((await superpowers.status()).foundIn, ["claude"]);
});

test("looks where CODEX_HOME and XDG_CONFIG_HOME say", async (t) => {
  const moved = await mkdtemp(join(tmpdir(), "harness-config-"));
  t.after(() => rm(moved, { recursive: true, force: true }));
  const env = { CODEX_HOME: join(moved, "codex"), XDG_CONFIG_HOME: join(moved, "config") };
  const { superpowers, put } = await machine(t, { ...opencode, "codex --version": "1" }, env);
  const config = '[plugins."superpowers@openai-curated"]\nenabled = true\n';
  const plugins = '{ "plugins": ["superpowers@git+https://github.com/obra/superpowers.git"] }';
  await put(".codex/config.toml", config);
  await put(".config/opencode/opencode.json", plugins);
  assert.deepEqual((await superpowers.status()).foundIn, []);
  for (const [path, text] of [["codex/config.toml", config], ["config/opencode/opencode.json", plugins]]) {
    await mkdir(dirname(join(moved, path)), { recursive: true });
    await writeFile(join(moved, path), text);
  }
  assert.deepEqual((await superpowers.status()).foundIn, ["codex", "opencode"]);
});

test("the default runner returns output and fails on a bad exit or a missing program", async () => {
  assert.equal((await runCommand(process.execPath, ["-e", "process.stdin.on('end',()=>console.log(1)).resume()"], 20_000)).stdout, "1\n");
  await assert.rejects(runCommand(process.execPath, ["-e", "process.exit(2)"], 20_000));
  await assert.rejects(runCommand("no-such-program-here", [], 1_000), { code: "ENOENT" });
});

test("the default runner gives up on a command that ignores being stopped", { timeout: 20_000 }, async () => {
  // The grandchild keeps the output open after its parent is gone.
  const hang = "process.on('SIGTERM',()=>{});require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},8000)'],{stdio:'inherit'});setInterval(()=>{},1000)";
  const started = Date.now();
  await assert.rejects(runCommand(process.execPath, ["-e", hang], 500), /did not answer within/);
  assert.ok(Date.now() - started < 4000);
});
