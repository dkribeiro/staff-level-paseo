// The agent summaries, their reviews and the rejected notes of the workspaces Paseo knows.
import type { Stats } from "node:fs";
import { constants, lstat, open, readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";

const AGENT_FILE = /^(summary|review)-\d+\.md$/;
const MAX_FILES = 200;

export interface MaterialFile {
  path: string;
  /** The workspace the file is in. */
  root: string;
  modifiedAt: number;
}

/** What went wrong or was left out while the folders were read. */
interface Remarks {
  problems: string[];
  links: Set<string>;
}

function isAbsent(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * What is in a folder of the workspace. One behind a link is noted and not listed: it could be anywhere. One
 * that cannot be read is noted too, so that the others are still read.
 */
async function namesIn(root: string, folder: string, { problems, links }: Remarks): Promise<string[]> {
  const link = await linkBetween(root, folder);
  if (link !== null) {
    if (await stat(folder).then((found) => found.isDirectory(), (error: unknown) => !isAbsent(error))) links.add(link);
    return [];
  }
  try {
    return await readdir(folder);
  } catch (error) {
    if (!isAbsent(error)) problems.push(`Cannot read ${folder}: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

/**
 * The first link on the way from the workspace to `path`: it could lead to any place on the machine. The
 * workspace itself may be opened through a link.
 */
async function linkBetween(root: string, path: string): Promise<string | null> {
  let place = root;
  for (const name of relative(root, path).split(sep)) {
    place = join(place, name);
    if ((await lstat(place).catch(() => null))?.isSymbolicLink()) return place;
  }
  return null;
}

/** Null for what is not a plain file that really is in the workspace. A link that hides one is noted. */
async function plainFile(root: string, path: string, links?: Set<string>): Promise<Stats | null> {
  const found = await stat(path).catch(() => null);
  if (!found?.isFile()) return null;
  const link = await linkBetween(root, path);
  if (link === null) return found;
  links?.add(link);
  return null;
}

async function agentFiles(root: string, sinceMs: number, remarks: Remarks): Promise<MaterialFile[]> {
  const found: MaterialFile[] = [];
  const agents = join(root, "_notes", "agents");
  for (const agent of await namesIn(root, agents, remarks)) {
    for (const name of await namesIn(root, join(agents, agent), remarks)) {
      if (!AGENT_FILE.test(name)) continue;
      const path = join(agents, agent, name);
      const file = await plainFile(root, path, remarks.links);
      if (file && file.mtimeMs >= sinceMs) found.push({ path, root, modifiedAt: file.mtimeMs });
    }
  }
  return found;
}

export interface Material {
  files: MaterialFile[];
  /** How many older summaries and reviews there was no room for. */
  leftOut: number;
  /** The links to folders, summaries, reviews or notes. They were not followed. */
  links: string[];
  /** The folders that could not be read. */
  problems: string[];
}

/** The newest summaries and reviews since `sinceMs`, newest first, and every workspace's rejected notes. */
export async function listMaterial(roots: readonly string[], sinceMs: number): Promise<Material> {
  const recent: MaterialFile[] = [];
  const rejected: MaterialFile[] = [];
  const remarks: Remarks = { problems: [], links: new Set() };
  for (const root of roots) {
    recent.push(...(await agentFiles(root, sinceMs, remarks)));
    const path = join(root, "_notes", "harness", "improvements", "rejected.md");
    const file = await plainFile(root, path, remarks.links);
    if (file) rejected.push({ path, root, modifiedAt: file.mtimeMs });
  }
  recent.sort((a, b) => b.modifiedAt - a.modifiedAt);
  return {
    files: [...recent.slice(0, MAX_FILES), ...rejected],
    leftOut: Math.max(0, recent.length - MAX_FILES),
    links: [...remarks.links],
    problems: remarks.problems,
  };
}

/** The text of a listed file, or null when it is no longer a plain file in the workspace. */
export async function readMaterial({ root, path }: MaterialFile): Promise<string | null> {
  if (!(await plainFile(root, path))) return null;
  // Windows has neither flag. Without the second, a pipe that took the file's place would block.
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(() => null);
  if (!file) return null;
  try {
    // A folder on the way can become a link between the look and the opening.
    const [opened, now] = [await file.stat(), await plainFile(root, path)];
    return now && opened.ino === now.ino && opened.dev === now.dev ? await file.readFile("utf8") : null;
  } finally {
    await file.close();
  }
}
