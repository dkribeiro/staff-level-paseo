// Copies the bundled skills into the harnesses' skill folders without ever overwriting what the user owns.
import { createHash } from "node:crypto";
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { SkillStatus } from "../shared/features.ts";

/** Files that tools drop into a skill folder. They are neither part of a skill nor a change by the user. */
const IGNORED = new Set([".DS_Store", "__pycache__"]);

export interface SkillInstallerOptions {
  /** The folder that holds one folder per bundled skill, or how to find it. */
  bundleDir: string | (() => Promise<string>);
  /** The harnesses' skill folders. */
  targets: readonly string[];
  dataDir: string;
  /** Runs when the copy is ready and before it takes its place. Tests use it to act as the user in that moment. */
  beforeSwap?: (destination: string) => Promise<void>;
}

/** One place a skill lives on disk. Two targets can lead to the same one. */
interface Place {
  folder: string;
  path: string;
  real: string;
  linked: boolean;
}

/** Content hashes of what the plugin wrote, by the real location of each skill folder. */
type Written = Record<string, string>;

/** What the user chose to keep, by location: the folder's content then, and the skill that was offered. */
type Kept = Record<string, { content: string | null; bundled: string }>;

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function ifPresent<T>(reading: Promise<T>): Promise<T | null> {
  try {
    return await reading;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function hashFolder(folder: string): Promise<string> {
  const hash = createHash("sha256");
  const add = async (directory: string, prefix: string) => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (IGNORED.has(entry.name)) continue;
      const path = join(directory, entry.name);
      const name = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        await add(path, `${name}/`);
        continue;
      }
      const content = entry.isSymbolicLink() ? Buffer.from(await readlink(path)) : await readFile(path);
      hash.update(`${name}\0${entry.isSymbolicLink() ? "link" : "file"}\0${content.length}\0`).update(content);
    }
  };
  await add(folder, "");
  return hash.digest("hex");
}

/** Null when there is no folder to read there: a dangling link, or a file in its place. */
async function contentHash(path: string): Promise<string | null> {
  const found = await ifPresent(stat(path));
  return found?.isDirectory() ? hashFolder(path) : null;
}

/** A rename that found something in the way. */
const OCCUPIED = new Set(["ENOTEMPTY", "EEXIST", "ENOTDIR", "EISDIR"]);

interface Swap {
  source: string;
  parent: string;
  name: string;
  /**
   * Says whether what was moved out of the way may be deleted, after saving what must be kept.
   * Null when the destination is expected to be empty.
   */
  release: ((retired: string) => Promise<boolean>) | null;
  /** Keeps a folder that cannot go back to where it was. */
  keep(retired: string): Promise<void>;
  beforeSwap?: (destination: string) => Promise<void>;
}

/**
 * Puts a copy of `source` at `parent/name` in one step. A link there is replaced, never followed. What is
 * there is judged after it was moved out of the way, so that nothing can change it between the look and
 * the removal. False when it has to stay: nothing was written.
 */
async function swapFolder({ source, parent, name, release, keep, beforeSwap }: Swap): Promise<boolean> {
  const staging = await mkdtemp(join(parent, `.${name}.new-`));
  const retired = `${staging}.old`;
  const destination = join(parent, name);
  const putBack = async () => {
    if (await ifPresent(lstat(destination))) {
      await keep(retired);
      await rm(retired, { recursive: true, force: true });
    } else {
      await rename(retired, destination);
    }
  };
  try {
    await cp(source, staging, { recursive: true, verbatimSymlinks: true, filter: (path) => !IGNORED.has(basename(path)) });
    await chmod(staging, (await stat(source)).mode);
    await beforeSwap?.(destination);
    const existing = await ifPresent(lstat(destination));
    if (existing) {
      if (!release) return false;
      await rename(destination, retired);
      let released = false;
      try {
        released = await release(retired);
      } finally {
        if (!released) await putBack();
      }
      if (!released) return false;
    }
    try {
      await rename(staging, destination);
    } catch (error) {
      const occupied = OCCUPIED.has((error as NodeJS.ErrnoException).code ?? "");
      // What was released may go: it is either saved or the plugin's own, unchanged.
      if (existing && !occupied) await rename(retired, destination);
      if (!occupied) throw error;
      await rm(retired, { recursive: true, force: true });
      return false;
    }
    await rm(retired, { recursive: true, force: true });
    return true;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** Claude Code reads its skills from CLAUDE_CONFIG_DIR instead of ~/.claude when it is set. */
export function claudeConfigDir(home: string, env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_CONFIG_DIR || join(home, ".claude");
}

/** The skill folders the plugin installs into: Claude's and the shared one of other harnesses. */
export function skillTargets(home: string, env: NodeJS.ProcessEnv): string[] {
  return [join(claudeConfigDir(home, env), "skills"), join(home, ".agents", "skills")];
}

interface Records {
  /** Null when the record is damaged: then nothing says which skills the plugin wrote. */
  written: Written | null;
  kept: Kept;
}

/** A record the plugin cannot read. It is never written over: that would lose what the user could still repair. */
class DamagedRecord extends Error {
  constructor(path: string, reason: string) {
    super(`${path} is damaged (${reason}). Repair its JSON, or move the file away: `
      + "a skill that differs from the plugin's then counts as yours, and Replace brings it up to date.");
  }
}

/** Where the skill lives, the same before and after it exists. */
async function locationOf(name: string, place: Place): Promise<string> {
  return join((await ifPresent(realpath(place.folder))) ?? place.folder, name);
}

async function bundled(bundleDir: string): Promise<string[]> {
  const entries = await readdir(bundleDir, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

export class SkillInstaller {
  private readonly options: SkillInstallerOptions;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: SkillInstallerOptions) {
    this.options = options;
  }

  async status(): Promise<SkillStatus[]> {
    const records = await this.records();
    const bundleDir = await this.bundleDir();
    const statuses: SkillStatus[] = [];
    for (const name of await bundled(bundleDir)) {
      for (const place of new Set((await this.places(name)).values())) {
        statuses.push(await this.statusOf(join(bundleDir, name), name, place, records));
      }
    }
    return statuses;
  }

  /** What the user has to do before the plugin can tell its own skills apart again, or null. */
  async problem(): Promise<string | null> {
    try {
      await this.load("skills.json");
      await this.load("skills-kept.json");
      return null;
    } catch (error) {
      if (error instanceof DamagedRecord) return error.message;
      throw error;
    }
  }

  /** Writes a missing or outdated skill. A changed or foreign one is only written with `replace`, after a backup. */
  install(request: { name: string; folder: string; replace: boolean }): Promise<SkillStatus> {
    return this.inTurn(() => this.write(request));
  }

  /** Remembers that the user wants a changed or foreign skill as it is now. Writes nothing into it. */
  keep(request: { name: string; folder: string }): Promise<SkillStatus> {
    return this.inTurn(async () => {
      const { source, place, current } = await this.look(request);
      if (current.state !== "changed" && current.state !== "foreign") return current;
      const choice = { content: await contentHash(place.path), bundled: await hashFolder(source) };
      await this.record("skills-kept.json", await locationOf(request.name, place), choice);
      return { ...current, kept: true };
    });
  }

  /** One change to the folders and records at a time. */
  private inTurn<T>(change: () => Promise<T>): Promise<T> {
    const changed = this.queue.then(change);
    this.queue = changed.catch(() => {});
    return changed;
  }

  /** A bundled skill in one of the targets, as it stands. */
  private async look({ name, folder }: { name: string; folder: string }) {
    const bundleDir = await this.bundleDir();
    if (!(await bundled(bundleDir)).includes(name)) throw new Error(`Unknown skill: ${name}`);
    const source = join(bundleDir, name);
    const place = (await this.places(name)).get(folder);
    if (!place) throw new Error(`Unknown skills folder: ${folder}`);
    const records = await this.records();
    return { source, place, records, current: await this.statusOf(source, name, place, records) };
  }

  private async write({ name, folder, replace }: { name: string; folder: string; replace: boolean }): Promise<SkillStatus> {
    const { source, place, records, current } = await this.look({ name, folder });
    const theirs = current.state === "changed" || current.state === "foreign";
    if (current.state === "installed" || (theirs && !replace)) return current;
    // Throws before anything is written when what gets written could not be recorded.
    const written = await this.load<Written>("skills.json");

    await mkdir(place.folder, { recursive: true });
    const parent = await realpath(place.folder);
    const location = join(parent, name);
    const save = (retired: string) => this.backUp(name, retired);
    const unchanged = async (retired: string) =>
      !(await lstat(retired)).isSymbolicLink() && await contentHash(retired) === written[location];
    const backedUp = async (retired: string) => {
      await save(retired);
      return true;
    };
    const expected = current.state === "outdated" ? unchanged : null;
    const swapped = await swapFolder({
      source, parent, name, keep: save, release: replace ? backedUp : expected, beforeSwap: this.options.beforeSwap,
    });
    // Something appeared or changed since the look above: say what is there now.
    if (!swapped) return this.statusOf(source, name, (await this.places(name)).get(folder) ?? place, records);
    await this.record("skills.json", location, await hashFolder(source));
    return { name, folder: place.folder, state: "installed", kept: false };
  }

  private async bundleDir(): Promise<string> {
    const { bundleDir } = this.options;
    return typeof bundleDir === "string" ? bundleDir : bundleDir();
  }

  /**
   * The place each target leads to for this skill. Targets that reach the same folder share one place,
   * the one that is not a link, so that a link the user made between two targets stays a link.
   */
  private async places(name: string): Promise<Map<string, Place>> {
    const all: Place[] = [];
    for (const folder of this.options.targets) {
      const path = join(folder, name);
      const linked = (await ifPresent(lstat(path)))?.isSymbolicLink() ?? false;
      const real = (await ifPresent(realpath(path))) ?? join((await ifPresent(realpath(folder))) ?? folder, name);
      all.push({ folder, path, real, linked });
    }
    return new Map(all.map((place) => {
      const same = all.filter((other) => other.real === place.real);
      return [place.folder, same.find((other) => !other.linked) ?? same[0]];
    }));
  }

  private async statusOf(source: string, name: string, place: Place, records: Records): Promise<SkillStatus> {
    const status = (state: SkillStatus["state"], kept = false): SkillStatus => ({ name, folder: place.folder, state, kept });
    if (!(await ifPresent(lstat(place.path)))) return status("missing");
    const found = await contentHash(place.path);
    const offered = await hashFolder(source);
    if (found === offered) return status("installed");
    const location = await locationOf(name, place);
    const recorded = records.written?.[location];
    if (recorded !== undefined && !place.linked && found === recorded) return status("outdated");
    const choice = records.kept[location];
    const kept = choice !== undefined && choice.content === found && choice.bundled === offered;
    // Without the record it may be the plugin's own, so it is not called foreign: that would free it for deletion.
    return status(records.written && recorded === undefined ? "foreign" : "changed", kept);
  }

  private async backUp(name: string, path: string): Promise<void> {
    const backups = join(this.options.dataDir, "skill-backups");
    await mkdir(backups, { recursive: true });
    const stamp = new Date().toISOString().replaceAll(":", "-");
    const backup = await mkdtemp(join(backups, `${name}-${stamp}-`));
    // The content behind a link is copied, so the backup holds what the harness was reading.
    const real = await ifPresent(realpath(path));
    const folder = real !== null && (await stat(real)).isDirectory();
    await cp(folder ? real : path, folder ? backup : join(backup, name), { recursive: true, verbatimSymlinks: true });
  }

  /** A damaged record must not stop whoever only asks for the states. */
  private async records(): Promise<Records> {
    const readable = <T extends object>(file: string) => this.load<T>(file).catch((error: unknown) => {
      if (!(error instanceof DamagedRecord)) throw error;
      console.error(`[staff-level-paseo] ${error.message}`);
      return null;
    });
    return { written: await readable<Written>("skills.json"), kept: await readable<Kept>("skills-kept.json") ?? {} };
  }

  private async load<T extends object>(file: string): Promise<T> {
    const path = join(this.options.dataDir, file);
    const text = await ifPresent(readFile(path, "utf8"));
    if (text === null) return {} as T;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw new DamagedRecord(path, (error as Error).message);
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new DamagedRecord(path, "not an object");
    return value as T;
  }

  private async record(file: string, location: string, value: unknown): Promise<void> {
    const path = join(this.options.dataDir, file);
    await mkdir(this.options.dataDir, { recursive: true });
    const next = `${path}.${process.pid}.tmp`;
    await writeFile(next, JSON.stringify({ ...await this.load(file), [location]: value }, null, 2));
    await rename(next, path);
  }
}
