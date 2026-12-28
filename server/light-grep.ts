// Light grep: a search shows what a Markdown file is for instead of its matches, and a tool lists
// those first lines. This module says what an agent's launch needs, by provider; the programs that
// run inside the agent are in ./light-grep.
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { z } from "zod";
import { firstLine } from "./light-grep/markdown.mjs";
import { dataDir as defaultDataDir } from "./data-dir.ts";
import { FEATURES_FILE } from "./features.ts";
import type { FirstLines } from "./first-lines.ts";
import { type MarkdownFiles, markdownFiles } from "./light-grep-files.ts";
import { LIGHT_GREP_GROUP, type UsageTool } from "./tools.ts";

export const LIGHT_GREP_INSTRUCTIONS = "Light grep: the first line of a Markdown file says when to read it, as `<!-- When to read: ... -->` or as the `description` in its front matter. "
  + "To find the documents you need, call the light_grep tool with a folder: it lists that line for every Markdown file in it. "
  + "Where grep, rg or git grep print only the first line of a Markdown file and a match count, add --full to the same command to get the matching lines. "
  + "Start every new .md file that has no front matter with `<!-- When to read: <one short sentence> -->`.";

type Environment = Readonly<Record<string, string | undefined>>;
type Launch = Partial<Pick<PluginSessionOpenRequest, "env" | "wrap">>;

export interface LaunchOptions {
  /** Whether light grep is on. */
  enabled: boolean;
  /** Text for each subagent that Claude Code starts itself, which gets none of its parent's instructions. */
  subagentRule?: string;
  /** The plugin's folder now. An update of the plugin moves it. */
  pluginDir(): Promise<string>;
  dataDir?: string;
  platform?: NodeJS.Platform;
  /** The daemon's environment, which the launch's own settings go over. */
  environment?: Environment;
}

/** Harnesses that run a command with `zsh -c` or `bash -c` and the launch's environment. */
const SHELL_PROVIDERS = new Set(["codex", "opencode", "pi"]);

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

/**
 * The programs, copied out of the plugin's folder: an agent that is running keeps its files when the
 * plugin is updated or removed. Each version has its own folder.
 */
async function installedPrograms(pluginDir: string, dataDir: string): Promise<string> {
  const source = join(pluginDir, "server", "light-grep");
  const entries = await readdir(source, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort();
  const hash = createHash("sha256");
  for (const file of files) hash.update(relative(source, file)).update("\0").update(await readFile(file)).update("\0");
  const target = join(dataDir, "light-grep", hash.digest("hex").slice(0, 16));
  if (await exists(target)) return target;
  await mkdir(join(dataDir, "light-grep"), { recursive: true });
  const partial = `${target}.${randomUUID()}`;
  await cp(source, partial, { recursive: true });
  try {
    await rename(partial, target);
  } catch (error) {
    await rm(partial, { recursive: true, force: true });
    // Another agent that opened at the same moment put the same files there.
    if (!(await exists(target))) throw error;
  }
  return target;
}

/** OpenCode's settings from the environment, with the plugin for its own grep tool added. */
function openCodeConfig(current: string | undefined, programs: string): string {
  const config: unknown = current?.trim() ? JSON.parse(current) : {};
  if (typeof config !== "object" || config === null || Array.isArray(config)) throw new Error("OPENCODE_CONFIG_CONTENT is not a JSON object.");
  const plugins = "plugin" in config && Array.isArray(config.plugin) ? config.plugin : [];
  return JSON.stringify({ ...config, plugin: [...plugins, pathToFileURL(join(programs, "opencode")).href] });
}

/** What the SubagentStart hook prints: https://code.claude.com/docs/en/hooks#subagentstart */
function subagentContext(rule: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: rule } });
}

/**
 * What to add to `agent.open.before`. Environment variables only, so that light grep works together
 * with a plugin that wraps the launch, except for Oh My Pi, which takes an extension only as an argument.
 */
export async function lightGrepLaunch(
  { provider, env, wrap }: Pick<PluginSessionOpenRequest, "provider" | "env" | "wrap">,
  { enabled, subagentRule, pluginDir, dataDir = defaultDataDir(), platform = process.platform, environment = process.env }: LaunchOptions,
): Promise<Launch> {
  const claude = provider !== "omp" && !SHELL_PROVIDERS.has(provider);
  // The programs need a Unix shell, and light grep's need zsh or bash, and /dev/fd.
  if (platform === "win32" || !(enabled || (claude && subagentRule))) return {};
  // Paseo allows one wrap for a launch. With another one there, Oh My Pi's grep stays as it is.
  if (provider === "omp" && wrap) return {};
  const current: Environment = { ...environment, ...env };
  const programs = await installedPrograms(await pluginDir(), dataDir);
  if (provider === "omp") {
    return { wrap: ["/bin/sh", "-c", 'exec "$@" --extension "$0"', join(programs, "omp.mjs")] };
  }
  const shared = { STAFF_LIGHT_GREP_DIR: programs, STAFF_LIGHT_GREP_NODE: process.execPath };
  if (SHELL_PROVIDERS.has(provider)) {
    return {
      env: {
        ...shared,
        ZDOTDIR: join(programs, "zsh"),
        STAFF_LIGHT_GREP_ZDOTDIR: current.ZDOTDIR ?? "",
        BASH_ENV: join(programs, "bash-env.sh"),
        STAFF_LIGHT_GREP_BASH_ENV: current.BASH_ENV ?? "",
        // A wrapped OpenCode has a server of its own, the only place where it reads this setting.
        ...(provider === "opencode" && wrap
          ? { OPENCODE_CONFIG_CONTENT: openCodeConfig(current.OPENCODE_CONFIG_CONTENT, programs) }
          : {}),
      },
    };
  }
  // Claude Code, also under the id of a provider that the user made from it. Others ignore the setting.
  const plugins = [
    current.CLAUDE_CODE_PLUGIN_DIRS,
    enabled && join(programs, "claude"),
    subagentRule && join(programs, "claude-subagents"),
  ].filter(Boolean);
  return {
    env: {
      // The hook that refuses a subagent without a model reads there whether the user switched that off.
      ...(enabled ? { ...shared, STAFF_FEATURES_FILE: join(dataDir, FEATURES_FILE) } : {}),
      ...(subagentRule ? { STAFF_SUBAGENT_CONTEXT: subagentContext(subagentRule) } : {}),
      CLAUDE_CODE_PLUGIN_DIRS: plugins.join(delimiter),
    },
  };
}

const MAX_FILES = 400;
const MAX_CHARACTERS = 40_000;
const MAX_UNREAD = 20;

/** Each folder once, without the ones inside another. One sort and one pass: there can be thousands. */
function outermost(folders: string[]): string[] {
  // With the separator at its end, what is inside a folder sorts right after it, so "a b" cannot come between.
  const sorted = folders
    .map((folder) => ({ folder, key: folder.endsWith(sep) ? folder : folder + sep }))
    .sort((a, b) => (a.key < b.key ? -1 : 1));
  const found: string[] = [];
  let outer: string | null = null;
  for (const { folder, key } of sorted) {
    if (outer !== null && key.startsWith(outer)) continue;
    outer = key;
    found.push(folder);
  }
  return found.sort();
}

/** Says which folders are missing from a list. */
export function unreadNote(folders: string[]): string {
  const outer = outermost(folders);
  if (outer.length === 0) return "";
  const more = outer.length > MAX_UNREAD ? `\nand ${outer.length - MAX_UNREAD} more` : "";
  return `\n\nNot listed, because these folders could not be read:\n${outer.slice(0, MAX_UNREAD).join("\n")}${more}`;
}

/** Whether a listed file is there and is a file: a read of a pipe never ends. Its folder is noted when that cannot be told. */
async function listed(path: string, unread: string[]): Promise<boolean> {
  return stat(path).then((found) => found.isFile(), (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") unread.push(dirname(path));
    return false;
  });
}

async function listFirstLines(folder: string): Promise<string> {
  if (!isAbsolute(folder)) return `Give the folder's absolute path. "${folder}" is relative, and this tool does not know your folder.`;
  let found: MarkdownFiles;
  try {
    if (!(await stat(folder)).isDirectory()) return `${folder} is not a folder. Read the file itself.`;
    found = await markdownFiles(folder);
  } catch (error) {
    return `Cannot list ${folder}: ${error instanceof Error ? error.message : String(error)}`;
  }
  const { files, unread } = found;
  if (files.length === 0) return `No Markdown files in ${folder}. Files that Git ignores are not listed.${unreadNote(unread)}`;
  const lines: string[] = [];
  let characters = 0;
  for (const file of files) {
    const path = join(folder, ...file.split("/"));
    // A file that was deleted, but not in Git yet, has no first line.
    if (!(await listed(path, unread))) continue;
    const line = `${path}: ${firstLine(path)}`;
    if (lines.length === MAX_FILES || characters + line.length > MAX_CHARACTERS) {
      return `${lines.join("\n")}\n\nCut: this is ${lines.length} of ${files.length} Markdown files. Narrow the folder: call light_grep again with one of the folders inside ${folder}.${unreadNote(unread)}`;
    }
    lines.push(line);
    characters += line.length + 1;
  }
  return `${lines.join("\n")}${unreadNote(unread)}`;
}

const lightGrepInput = z.object({
  folder: z.string().describe("The absolute path of the folder to list."),
});

export function lightGrepTool(): UsageTool {
  return {
    name: "light_grep",
    description: "List every Markdown file in a folder and the folders inside it, each with its path and its first line, which says when to read it. Files that Git ignores and node_modules are left out.",
    input: lightGrepInput,
    pacing: false,
    group: LIGHT_GREP_GROUP,
    run: async (input) => ({ text: await listFirstLines(lightGrepInput.parse(input).folder) }),
  };
}

export const FIRST_LINES_JOB = "first-lines";

const readMarkdownInput = z.object({
  path: z.string().describe("The file's path, as it is in the list you got."),
});

/** For the agent that `FirstLines.write` starts, which has no other way to read a file. */
export function readMarkdownTool(firstLines: Pick<FirstLines, "read">): UsageTool {
  return {
    name: "read_markdown_file",
    description: "Read one Markdown file from the list you got. A long file is cut.",
    input: readMarkdownInput,
    pacing: false,
    group: FIRST_LINES_JOB,
    run: async (input, agentId) => ({ text: await firstLines.read(agentId, readMarkdownInput.parse(input).path) }),
  };
}

const setFirstLineInput = z.object({
  path: z.string().describe("The file's path, as it is in the list you got."),
  text: z.string().describe("When to read the file: one short sentence, without the comment marks."),
});

/** For the agent that `FirstLines.write` starts, and the only way that agent can change a file. */
export function setFirstLineTool(firstLines: Pick<FirstLines, "set">): UsageTool {
  return {
    name: "set_first_line",
    description: "Put `<!-- When to read: <text> -->` in front of one Markdown file. Nothing else in the file changes.",
    input: setFirstLineInput,
    pacing: false,
    group: FIRST_LINES_JOB,
    run: async (input, agentId) => {
      const { path, text } = setFirstLineInput.parse(input);
      return { text: await firstLines.set(agentId, path, text) };
    },
  };
}

/** Whether `path` is inside `folder`. Both are real paths. */
export function isInside(folder: string, path: string): boolean {
  const from = relative(folder, path);
  return from !== "" && from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from);
}
