// Finds the Markdown files under a folder, without the ones that Git ignores.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { isMarkdown } from "./light-grep/markdown.mjs";

const run = promisify(execFile);
const SKIPPED = new Set(["node_modules", ".git"]);
/** How `git ls-files --stage` starts the line of a submodule. */
const SUBMODULE_MODE = "160000 ";
const GIT_TIMEOUT_MS = 20_000;
const MAX_GIT_OUTPUT = 256 * 1024 * 1024;

/** Runs a read-only git command that prints names. A repository's own settings must not start a program. */
export async function gitNames(folder: string, args: string[]): Promise<string[]> {
  const { stdout } = await run("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd: folder,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_GIT_OUTPUT,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  return stdout.split("\0").filter(Boolean);
}

export async function insideRepository(folder: string): Promise<boolean> {
  try {
    const { stdout } = await run("git", ["rev-parse", "--is-inside-work-tree"], { cwd: folder, timeout: GIT_TIMEOUT_MS });
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

function skipped(path: string): boolean {
  return path.split("/").some((part) => SKIPPED.has(part));
}

async function inRepository(folder: string): Promise<string[]> {
  const [tracked, others] = await Promise.all([
    gitNames(folder, ["ls-files", "-z", "--stage"]),
    gitNames(folder, ["ls-files", "-z", "--others", "--exclude-standard"]),
  ]);
  const files = new Set<string>();
  // Other repositories inside this one. Git prints an untracked one as a folder.
  const inner = new Set(others.filter((name) => name.endsWith("/")).map((name) => name.slice(0, -1)));
  for (const entry of tracked) {
    const name = entry.slice(entry.indexOf("\t") + 1);
    if (entry.startsWith(SUBMODULE_MODE)) inner.add(name);
    else files.add(name);
  }
  for (const name of others) files.add(name);
  const found = [...files].filter((name) => isMarkdown(name) && !skipped(name));
  for (const name of inner) {
    // Git answers for the outer repository in a submodule that is not checked out.
    if (skipped(name) || !existsSync(join(folder, name, ".git"))) continue;
    for (const path of await inRepository(join(folder, name))) found.push(`${name}/${path}`);
  }
  return found;
}

async function walk(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  // A folder of repositories: each has its own list of ignored files.
  if (entries.some((entry) => entry.name === ".git")) return inRepository(folder);
  const found: string[] = [];
  for (const entry of entries) {
    if (SKIPPED.has(entry.name)) continue;
    if (entry.isDirectory()) {
      const inside = await walk(join(folder, entry.name)).catch(() => []);
      found.push(...inside.map((path) => `${entry.name}/${path}`));
    } else if (entry.isFile() && isMarkdown(entry.name)) {
      found.push(entry.name);
    }
  }
  return found;
}

/** Paths from the folder, sorted. Rejects when the folder cannot be read. */
export async function markdownFiles(folder: string): Promise<string[]> {
  const found = await insideRepository(folder) ? await inRepository(folder) : await walk(folder);
  return found.sort();
}
