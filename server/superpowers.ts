// Whether the superpowers skills (github.com/obra/superpowers) are there for each harness, and how to add them.
import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SuperpowersStatus } from "../shared/features.ts";
import { claudeConfigDir } from "./skills.ts";

/** Each line is from the repository's README (commit 522986d). */
export const SUPERPOWERS_BENEFITS = [
  "Skills that trigger on their own give your agents one way of working:",
  "- ask what you want and agree a design before writing code;",
  "- write a plan with exact file paths and verification steps;",
  "- test first (red, green, refactor);",
  "- review the work against the plan, where critical issues block progress;",
  "- find the root cause of a bug in four phases, and verify the fix before calling it done.",
].join("\n");

/** The setup screen waits 10 seconds for all of its checks, so one slow CLI must end well before that. */
const CHECK_TIMEOUT_MS = 5_000;
/** For all the commands of one harness together. */
const HARNESS_DEADLINE_MS = 7_500;
/** An install runs after its request was answered. */
const INSTALL_TIMEOUT_MS = 180_000;
const REASON_LENGTH = 500;

export type Run = (command: string, args: string[], timeoutMs: number) => Promise<{ stdout: string }>;

/**
 * Runs a CLI without a shell. Its input is closed, so a command that asks a question fails instead of waiting.
 * It is given up on at the time limit even if it, or a process it started, will not end.
 */
export const runCommand: Run = (command, args, timeoutMs) => new Promise((resolve, reject) => {
  const child = execFile(command, args, { cwd: homedir() }, (error, stdout, stderr) => {
    clearTimeout(limit);
    if (error) reject(Object.assign(new Error(stderr.trim() || error.message), { code: error.code }));
    else resolve({ stdout });
  });
  const limit = setTimeout(() => {
    child.kill("SIGKILL");
    child.stdout?.destroy();
    child.stderr?.destroy();
    reject(new Error(`${command} did not answer within ${timeoutMs / 1000} s`));
  }, timeoutMs);
  child.stdin?.end();
});

async function within<T>(milliseconds: number, work: Promise<T>, late: () => T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(late()), milliseconds);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

interface Machine {
  home: string;
  env: NodeJS.ProcessEnv;
  run: Run;
}

function reasonOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, REASON_LENGTH);
}

interface Found {
  present: boolean;
  /** What to tell the user instead of the install text, when it is there but cannot be used. */
  repair?: string;
}

interface Harness {
  /** Paseo's provider id, which is also the CLI's name. */
  provider: string;
  find(machine: Machine): Promise<Found>;
  /** A non-interactive install, offered only when this CLI's own help shows it. */
  automatic?: { argv: [string, ...string[]]; help: string[]; shows: RegExp };
  manual: string;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

async function textOf(path: string): Promise<string> {
  return readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
}

/** Skills someone copied or linked by hand into a skills folder. */
async function inSkillFolder(folder: string): Promise<boolean> {
  return await exists(join(folder, "using-superpowers")) || await exists(join(folder, "superpowers"));
}

interface ClaudePlugin {
  id: string;
  scope: string;
  enabled: boolean;
}

async function findInClaude({ home, env, run }: Machine): Promise<Found> {
  if (await inSkillFolder(join(claudeConfigDir(home, env), "skills"))) return { present: true };
  const listed = await run("claude", ["plugin", "list", "--json"], CHECK_TIMEOUT_MS);
  const plugins = JSON.parse(listed.stdout) as ClaudePlugin[];
  // A project's own plugin does not reach agents working elsewhere.
  const ours = plugins.filter((plugin) => plugin.id.startsWith("superpowers@") && plugin.scope !== "project" && plugin.scope !== "local");
  if (ours.some((plugin) => plugin.enabled)) return { present: true };
  return { present: false, repair: ours[0] && `claude plugin enable ${ours[0].id}` };
}

async function findInCodex({ home, env }: Machine): Promise<Found> {
  const codexHome = env.CODEX_HOME || join(home, ".codex");
  const config = await textOf(join(codexHome, "config.toml"));
  const sections = config.split(/^(?=\[)/m).filter((section) => section.startsWith('[plugins."superpowers@'));
  const present = sections.some((section) => !/^\s*enabled\s*=\s*false/m.test(section))
    || await inSkillFolder(join(codexHome, "skills"))
    || await inSkillFolder(join(home, ".agents", "skills"));
  return { present };
}

async function findInCopilot({ home }: Machine): Promise<Found> {
  const root = join(home, ".copilot", "installed-plugins");
  const sources = await readdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const installed = await Promise.all(sources.map(async (source) => (
    source === "_direct"
      ? (await readdir(join(root, source))).some((name) => name.includes("superpowers"))
      : exists(join(root, source, "superpowers"))
  )));
  return { present: installed.includes(true) };
}

async function findInOpencode({ home, env }: Machine): Promise<Found> {
  const root = join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode");
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    const config = (await textOf(join(root, name))).replace(/^\s*\/\/.*$/gm, "");
    if (/"plugins?"\s*:\s*\[[^\]]*superpowers/.test(config)) return { present: true };
  }
  return { present: await exists(join(root, "plugins", "superpowers.js")) || await inSkillFolder(join(root, "skills")) };
}

async function findInPi({ home }: Machine): Promise<Found> {
  return { present: (await textOf(join(home, ".pi", "agent", "settings.json"))).includes("obra/superpowers") };
}

const HARNESSES: Harness[] = [
  {
    provider: "claude",
    find: findInClaude,
    automatic: {
      argv: ["claude", "plugin", "install", "superpowers", "--marketplace", "anthropics/claude-plugins-official"],
      help: ["plugin", "install", "--help"],
      shows: /--marketplace/,
    },
    manual: "In Claude Code, run: /plugin install superpowers@claude-plugins-official",
  },
  {
    provider: "codex",
    find: findInCodex,
    manual: "In the Codex CLI, run /plugins, search for superpowers and select Install Plugin. "
      + "In the Codex app, open Plugins and click + next to Superpowers.",
  },
  {
    provider: "copilot",
    find: findInCopilot,
    manual: "Run: copilot plugin marketplace add obra/superpowers-marketplace\n"
      + "Then: copilot plugin install superpowers@superpowers-marketplace",
  },
  {
    provider: "opencode",
    find: findInOpencode,
    automatic: {
      argv: ["opencode", "plugin", "add", "superpowers@git+https://github.com/obra/superpowers.git"],
      help: ["plugin", "add", "--help"],
      shows: /Install a plugin and add it to the global configuration/,
    },
    manual: 'Add "superpowers@git+https://github.com/obra/superpowers.git" to the "plugin" list in opencode.json '
      + '("plugins" from OpenCode 2), then restart OpenCode.',
  },
  { provider: "pi", find: findInPi, manual: "pi install git:github.com/obra/superpowers" },
];

type Install = SuperpowersStatus["installs"][number];
type Check = Found & { harness: Harness; failure?: string; target?: SuperpowersStatus["targets"][number] };

export class Superpowers {
  private readonly machine: Machine;
  /** By provider, since the plugin loaded. */
  private readonly installs = new Map<string, Install>();
  private last: SuperpowersStatus | null = null;

  constructor({ home, run, env = process.env }: { home: string; run: Run; env?: NodeJS.ProcessEnv }) {
    this.machine = { home, env, run };
  }

  /** `installed` means every harness on this machine that is checked here has it. */
  async status(): Promise<SuperpowersStatus> {
    const checked = (await Promise.all(HARNESSES.map((harness) => within<Check | null>(
      HARNESS_DEADLINE_MS,
      this.check(harness),
      () => ({ harness, present: false, failure: `${harness.provider} did not answer within ${HARNESS_DEADLINE_MS / 1000} s` }),
    )))).filter((entry) => entry !== null);
    const foundIn = checked.filter((entry) => entry.present).map((entry) => entry.harness.provider);
    const targets = checked.flatMap((entry) => (entry.target ? [entry.target] : []));
    const unchecked = checked.flatMap(({ harness, failure }) => (
      failure === undefined ? [] : [{ provider: harness.provider, reason: failure }]
    ));
    const installed = foundIn.length > 0 && targets.length === 0 && unchecked.length === 0;
    this.last = { installed, foundIn, targets, unchecked, installs: [] };
    return this.withInstalls(this.last);
  }

  /** Answers as soon as the install has started; `installs` says how it goes. One runs at a time. */
  async install({ provider }: { provider: string }): Promise<SuperpowersStatus> {
    const running = [...this.installs.values()].find((entry) => entry.state === "running");
    if (running && running.provider !== provider) {
      throw new Error(`The install for ${running.provider} is still running. Try again when it is done.`);
    }
    if (running) return this.withInstalls(this.last ?? await this.status());
    // Claimed before the first wait, so that a second request cannot start beside this one.
    this.installs.set(provider, { provider, state: "running", reason: "" });
    try {
      const offered = this.last?.targets.some((entry) => entry.provider === provider);
      const before = offered && this.last ? this.last : await this.status();
      const argv = this.commandFor(provider, before);
      if (!argv) {
        this.installs.delete(provider);
        return this.withInstalls(before);
      }
      void this.runInstall(provider, argv);
      return this.withInstalls(before);
    } catch (error) {
      this.installs.delete(provider);
      throw error;
    }
  }

  /** Null when there is nothing to do. */
  private commandFor(provider: string, status: SuperpowersStatus): [string, ...string[]] | null {
    if (status.foundIn.includes(provider)) return null;
    const unchecked = status.unchecked.find((entry) => entry.provider === provider);
    if (unchecked) throw new Error(`Could not check ${provider}: ${unchecked.reason}`);
    const target = status.targets.find((entry) => entry.provider === provider);
    if (!target) throw new Error(`${provider} is not on this machine, or superpowers has no instructions for it`);
    const automatic = HARNESSES.find((entry) => entry.provider === provider)?.automatic;
    if (!target.automatic || !automatic) throw new Error(`Run this yourself:\n${target.command}`);
    return automatic.argv;
  }

  private async runInstall(provider: string, [command, ...args]: [string, ...string[]]): Promise<void> {
    try {
      await this.machine.run(command, args, INSTALL_TIMEOUT_MS);
      this.installs.set(provider, { provider, state: "done", reason: "" });
    } catch (error) {
      this.installs.set(provider, { provider, state: "failed", reason: reasonOf(error) });
    }
  }

  private withInstalls(status: SuperpowersStatus): SuperpowersStatus {
    return { ...status, installs: [...this.installs.values()] };
  }

  /** Null when the harness is not on this machine. */
  private async check(harness: Harness): Promise<Check | null> {
    try {
      await this.machine.run(harness.provider, ["--version"], CHECK_TIMEOUT_MS);
      const found = await harness.find(this.machine);
      return { harness, ...found, target: found.present ? undefined : await this.target(harness, found.repair) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      return { harness, present: false, failure: reasonOf(error) };
    }
  }

  private async target(harness: Harness, repair: string | undefined) {
    const { provider, automatic, manual } = harness;
    if (repair) return { provider, command: repair, automatic: false };
    if (automatic) {
      const [command] = automatic.argv;
      const help = await this.machine.run(command, automatic.help, CHECK_TIMEOUT_MS).then((result) => result.stdout, () => "");
      if (automatic.shows.test(help)) return { provider, command: automatic.argv.join(" "), automatic: true };
    }
    return { provider, command: manual, automatic: false };
  }
}
