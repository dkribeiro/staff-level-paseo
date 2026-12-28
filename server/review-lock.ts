// One review at a time, also while an old and a new instance of the plugin both run after a reload.
import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

// Longer than a run may take, so that only an abandoned lock gets this old.
const STALE_MS = 60 * 60_000;

const holderSchema = z.object({
  pid: z.number(),
  startedAt: z.number(),
  /** The review agent, once there is one. */
  agentId: z.string().nullable(),
  /** False while the lock is only held to write down what was seen. */
  reviewing: z.boolean().default(false),
  /** New for each time the lock is taken. Null in a lock file of a version before this one. */
  token: z.string().nullable().default(null),
});

/** Whether it is less than an hour from now, in both directions: a clock that was ahead may have been set right. */
const isRecent = (at: number, now: number) => Math.abs(now - at) < STALE_MS;

export type LockHolder = z.output<typeof holderSchema>;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class ReviewLock {
  private readonly directory: string;
  private readonly path: string;
  private readonly now: () => number;
  private own: LockHolder | null = null;

  constructor(directory: string, now: () => number) {
    this.directory = directory;
    this.path = join(directory, "review.lock");
    this.now = now;
  }

  /** Who holds the lock now; null when it is free or abandoned. */
  async current(): Promise<LockHolder | null> {
    const holder = await this.read();
    return holder && this.live(holder) ? holder : null;
  }

  /**
   * Null when another holds it. Else the agent an abandoned run left behind, if any. `reviewing` when a
   * review was asked for: the others must not see the lock without it.
   */
  async acquire(reviewing = false): Promise<{ orphan: string | null } | null> {
    const before = await this.read();
    if (before && this.live(before)) return null;
    if (before) {
      // One instance removes it, once: a second, later removal would take the new holder's lock.
      if (!(await this.claim(before))) return null;
      await rm(this.path, { force: true });
    }
    const own: LockHolder = { pid: process.pid, startedAt: this.now(), agentId: null, reviewing, token: randomUUID() };
    const temporaryPath = await this.writeAside(own);
    try {
      // A link fails when the lock exists, and never shows a half-written one.
      await link(temporaryPath, this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
      throw error;
    } finally {
      await rm(temporaryPath, { force: true });
    }
    this.own = own;
    return { orphan: before?.agentId ?? null };
  }

  /** True for the first to ask about this abandoned lock. The claim stays, for any that read it earlier. */
  private async claim({ pid, startedAt, token }: LockHolder): Promise<boolean> {
    const claim = `${this.path}.${token ?? `${pid}-${startedAt}`}.taken`;
    try {
      await writeFile(claim, "", { flag: "wx", mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Its maker stopped before it removed the lock: clear the claim, for the next try.
      if (!isRecent((await stat(claim)).mtimeMs, this.now())) await rm(claim, { force: true });
      return false;
    }
  }

  /** Whether the lock is still this one's. Not when it is old: another may be taking it now. */
  async isMine(): Promise<boolean> {
    const own = await this.held();
    return own !== null && this.live(own);
  }

  /** Only while the lock is still this one's. False when it is not. */
  async note(change: Partial<Pick<LockHolder, "agentId" | "reviewing">>): Promise<boolean> {
    const own = await this.held();
    if (!own || !this.live(own)) return false;
    this.own = { ...own, ...change };
    // Renamed into place: a half-written lock would be taken for an abandoned one.
    await rename(await this.writeAside(this.own), this.path);
    return true;
  }

  /** Leaves the lock alone when another has taken it over. */
  async release(): Promise<void> {
    const own = await this.held();
    this.own = null;
    // Once it is old, another may be taking it: the one that claims it removes it.
    if (!own || !(this.live(own) || await this.claim(own))) return;
    await rm(this.path, { force: true });
  }

  /** What this one holds, or null when it holds nothing or lost it to another. */
  private async held(): Promise<LockHolder | null> {
    if (!this.own) return null;
    return (await this.read())?.token === this.own.token ? this.own : null;
  }

  private async writeAside(holder: LockHolder): Promise<string> {
    await mkdir(this.directory, { recursive: true });
    // Its own name: the other instance may be in this process.
    const temporaryPath = `${this.path}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(holder), { mode: 0o600 });
    return temporaryPath;
  }

  private live(holder: LockHolder): boolean {
    return alive(holder.pid) && isRecent(holder.startedAt, this.now());
  }

  private async read(): Promise<LockHolder | null> {
    try {
      return holderSchema.parse(JSON.parse(await readFile(this.path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      // Unreadable is abandoned: a held lock is always written whole.
      console.error(`[staff-level-paseo] removing an unreadable review lock: ${error instanceof Error ? error.message : String(error)}`);
      await rm(this.path, { force: true });
      return null;
    }
  }
}
