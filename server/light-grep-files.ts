// Finds the Markdown files under a folder, without the ones that Git ignores.
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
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
/** Git leaves a folder that it cannot open out and only warns, with the path from the repository's top. */
const UNOPENED = /^warning: could not open directory '(.+)\/': /gm;

/** Runs a read-only git command. A repository's own settings must not start a program. */
function git(folder: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return run("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd: folder,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_GIT_OUTPUT,
    // The warnings are read, so they must not be translated.
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
  });
}

function names(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

/** Runs a read-only git command that prints names. */
export async function gitNames(folder: string, args: string[]): Promise<string[]> {
  return names((await git(folder, args)).stdout);
}

/** The folders under `folder` that git's warnings are about. */
async function unopened(folder: string, warnings: string): Promise<string[]> {
  const found = [...warnings.matchAll(UNOPENED)].map(([, path = ""]) => path);
  if (found.length === 0) return [];
  const top = (await git(folder, ["rev-parse", "--show-prefix"])).stdout.replace(/\n$/, "");
  return found.filter((path) => path.startsWith(top)).map((path) => path.slice(top.length));
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** Whether a submodule or repository inside has files of its own here. One that cannot be looked at is noted. */
function checkedOut(folder: string, unread: string[]): boolean {
  try {
    statSync(join(folder, ".git"));
    return true;
  } catch (error) {
    if (!hasCode(error, "ENOENT")) unread.push(folder);
    return false;
  }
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

async function inRepository(folder: string, unread: string[]): Promise<string[]> {
  const [tracked, untracked] = await Promise.all([
    gitNames(folder, ["ls-files", "-z", "--stage"]),
    git(folder, ["ls-files", "-z", "--others", "--exclude-standard"]),
  ]);
  const others = names(untracked.stdout);
  for (const path of await unopened(folder, untracked.stderr)) {
    if (!skipped(path)) unread.push(join(folder, path));
  }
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
    if (skipped(name) || !checkedOut(join(folder, name), unread)) continue;
    // One that Git cannot read must not cost the rest of the list.
    const inside = await inRepository(join(folder, name), unread).catch(() => {
      unread.push(join(folder, name));
      return [];
    });
    for (const path of inside) found.push(`${name}/${path}`);
  }
  return found;
}

/** Whether a folder could not be listed only because it is gone. */
function isDeleted(error: unknown): boolean {
  return hasCode(error, "ENOENT") && (error as NodeJS.ErrnoException).syscall === "scandir";
}

async function walk(folder: string, unread: string[]): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  // A folder of repositories: each has its own list of ignored files.
  if (entries.some((entry) => entry.name === ".git")) return inRepository(folder, unread);
  const found: string[] = [];
  for (const entry of entries) {
    if (SKIPPED.has(entry.name)) continue;
    if (entry.isDirectory()) {
      const path = join(folder, entry.name);
      const inside = await walk(path, unread).catch((error: unknown) => {
        if (!isDeleted(error)) unread.push(path);
        return [];
      });
      found.push(...inside.map((path) => `${entry.name}/${path}`));
    } else if (entry.isFile() && isMarkdown(entry.name)) {
      found.push(entry.name);
    }
  }
  return found;
}

export interface MarkdownFiles {
  /** Paths from the folder, sorted. */
  files: string[];
  /** Folders inside it that could not be read, so their files can be missing. */
  unread: string[];
}

/** Rejects when the folder itself cannot be read. */
export async function markdownFiles(folder: string): Promise<MarkdownFiles> {
  const unread: string[] = [];
  const files = await insideRepository(folder) ? await inRepository(folder, unread) : await walk(folder, unread);
  return { files: files.sort(), unread };
}
