// The proposals and what the review remembers, in one file that is written whole.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { proposalSchema } from "../shared/features.ts";

const storedProposalSchema = proposalSchema.extend({
  /** Where an accepted change is made. */
  cwd: z.string(),
  answeredAt: z.string().nullable(),
});

const reviewFileSchema = z.object({
  version: z.literal(1),
  proposals: z.array(storedProposalSchema),
  /** When the plugin first saw each path of a skill or tool, by "skill:<name> <path>" or "tool:<name> <path>". */
  known: z.record(z.string(), z.string()),
  lastAttemptAt: z.string().nullable(),
  /** How many summaries and reviews the last run had no room for. */
  leftOut: z.number().default(0),
  /** The links to folders, summaries, reviews or notes that the last run did not follow. */
  links: z.array(z.string()).default([]),
  /** Why the last run proposed no deletions: the newest usage could not be read. */
  unread: z.string().nullable().default(null),
  /** What the last run could not check for being unused, in words for the user. */
  unchecked: z.string().nullable().default(null),
  /** Why the last run failed. */
  error: z.string().nullable(),
  /** Where an unreadable proposals file was moved to. */
  setAside: z.string().nullable(),
});

export type StoredProposal = z.output<typeof storedProposalSchema>;
export type ReviewFile = z.output<typeof reviewFileSchema>;

function emptyFile(): ReviewFile {
  return { version: 1, proposals: [], known: {}, lastAttemptAt: null, leftOut: 0, links: [], unread: null, unchecked: null, error: null, setAside: null };
}

export class ReviewStore {
  private readonly directory: string;
  private readonly path: string;
  private readonly now: () => number;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(directory: string, now: () => number = Date.now) {
    this.directory = directory;
    this.path = join(directory, "proposals.json");
    this.now = now;
  }

  read(): Promise<ReviewFile> {
    return this.enqueue(() => this.load());
  }

  update(change: (file: ReviewFile) => ReviewFile): Promise<ReviewFile> {
    return this.enqueue(async () => {
      const file = reviewFileSchema.parse(change(await this.load()));
      await this.write(file);
      return file;
    });
  }

  private async load(): Promise<ReviewFile> {
    let content: string;
    try {
      content = await readFile(this.path, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return emptyFile();
      throw error;
    }
    try {
      return reviewFileSchema.parse(JSON.parse(content));
    } catch {
      return this.moveAside();
    }
  }

  private async moveAside(): Promise<ReviewFile> {
    const aside = `${this.path}.corrupt-${new Date(this.now()).toISOString().replaceAll(":", "-")}`;
    await rename(this.path, aside);
    const file = { ...emptyFile(), setAside: aside };
    await this.write(file);
    return file;
  }

  private async write(file: ReviewFile): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    // Its own name: another instance may be writing in this process.
    const temporaryPath = `${this.path}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    await rename(temporaryPath, this.path);
  }

  private enqueue<Result>(task: () => Promise<Result>): Promise<Result> {
    const result = this.queue.then(task);
    this.queue = result.catch(() => undefined);
    return result;
  }
}
