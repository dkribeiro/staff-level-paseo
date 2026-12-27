// The agent summaries, their reviews and the rejected notes of the workspaces Paseo knows.
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

const AGENT_FILE = /^(summary|review)-\d+\.md$/;
const MAX_FILES = 200;

export interface MaterialFile {
  path: string;
  /** The workspace the file is in. */
  root: string;
  modifiedAt: number;
}

/** A folder that cannot be read is noted, so that the others are still read. */
async function namesIn(folder: string, problems: string[]): Promise<string[]> {
  try {
    return await readdir(folder);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      problems.push(`Cannot read ${folder}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return [];
  }
}

/** Null for what is not a plain file: a link could lead the review agent to any file on the machine. */
async function modifiedAt(path: string): Promise<number | null> {
  const found = await lstat(path).catch(() => null);
  return found?.isFile() ? found.mtimeMs : null;
}

async function agentFiles(root: string, sinceMs: number, problems: string[]): Promise<MaterialFile[]> {
  const found: MaterialFile[] = [];
  const agents = join(root, "_notes", "agents");
  for (const agent of await namesIn(agents, problems)) {
    for (const name of await namesIn(join(agents, agent), problems)) {
      if (!AGENT_FILE.test(name)) continue;
      const path = join(agents, agent, name);
      const at = await modifiedAt(path);
      if (at !== null && at >= sinceMs) found.push({ path, root, modifiedAt: at });
    }
  }
  return found;
}

export interface Material {
  files: MaterialFile[];
  /** How many older summaries and reviews there was no room for. */
  leftOut: number;
  /** The folders that could not be read. */
  problems: string[];
}

/** The newest summaries and reviews since `sinceMs`, newest first, and every workspace's rejected notes. */
export async function listMaterial(roots: readonly string[], sinceMs: number): Promise<Material> {
  const recent: MaterialFile[] = [];
  const rejected: MaterialFile[] = [];
  const problems: string[] = [];
  for (const root of roots) {
    recent.push(...(await agentFiles(root, sinceMs, problems)));
    const path = join(root, "_notes", "harness", "improvements", "rejected.md");
    const at = await modifiedAt(path);
    if (at !== null) rejected.push({ path, root, modifiedAt: at });
  }
  recent.sort((a, b) => b.modifiedAt - a.modifiedAt);
  return { files: [...recent.slice(0, MAX_FILES), ...rejected], leftOut: Math.max(0, recent.length - MAX_FILES), problems };
}
