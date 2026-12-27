// The weekly review: when it runs, what it proposes without a model, and what the user's answers do.
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { proposalSchema, type Features, type ProposalAnswer, type ReviewSnapshot } from "../shared/features.ts";
import type { FeaturesStore } from "./features.ts";
import { runReviewAgent, startApplyAgent, type ReviewPaseo } from "./review-agent.ts";
import { listInventory, type Inventory, type InventoryItem } from "./review-inventory.ts";
import { acceptAsks, providerProfiles, skillRecorder, whyNoOwnAgent } from "./review-limited-agent.ts";
import { ReviewLock } from "./review-lock.ts";
import { listMaterial } from "./review-material.ts";
import { ReviewStore, type StoredProposal } from "./review-store.ts";
import { reviewDesk, type ReviewDesk } from "./review-tools.ts";
import {
  deletionText,
  deletionType,
  findMentions,
  isAbout,
  itemKey,
  lastUse,
  notChecked,
  pathKey,
  time,
  unusedProposals,
  UNUSED_AFTER_MS,
  type Records,
} from "./review-unused.ts";
import type { SkillInstaller } from "./skills.ts";
import type { SpendScanner } from "./spend.ts";
import type { UsageTool } from "./tools.ts";

export type { ReviewPaseo };

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
/** How long a failed run waits, so that a broken one does not start an agent every hour. */
const RETRY_MS = DAY_MS;

/** Under Paseo's limit for a request from a screen. */
const PATIENCE_MS = 20_000;

const NO_HELPER = "Pick a helper model in setup: the weekly review does not run without one.";
const NOTES_FOLDER = "Only summaries and reviews in _notes/agents are read: those of a project that names another notes folder are not.";

export interface WeeklyReviewDeps {
  paseo: ReviewPaseo;
  /** The recorded history. Its reads reject when it cannot be read: then there is no review. */
  spend: Pick<SpendScanner, "refresh" | "usage" | "mentions" | "commandLinesSince" | "providersSince">;
  features: Pick<FeaturesStore, "read" | "update">;
  dataDir: string;
  /** Which skill folders the plugin installed: those are never proposed for deletion. */
  skills: Pick<SkillInstaller, "status">;
  notify(title: string, body: string): Promise<void>;
  home?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** How long an Accept waits for the history before it says to try again. */
  patienceMs?: number;
}

/** What one look at the machine found. */
interface Stock {
  features: Features;
  roots: string[];
  inventory: Inventory;
  records: Records;
  /** The providers whose agents ran while an unused item was going unused. */
  ran: Set<string>;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isDue({ review, installedAt }: Features, lastAttemptAt: string | null, now: number): boolean {
  if (!review.enabled || now - time(review.lastRunAt ?? installedAt) < WEEK_MS) return false;
  return lastAttemptAt === null || now - time(lastAttemptAt) >= RETRY_MS;
}

export class WeeklyReview {
  private readonly deps: WeeklyReviewDeps;
  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly store: ReviewStore;
  private readonly lock: ReviewLock;
  private readonly desk: ReviewDesk = reviewDesk();
  private readonly stopping = new AbortController();
  private timer: ReturnType<typeof setInterval> | null = null;
  /** The cycles, one after another. */
  private cycles: Promise<void> = Promise.resolve();
  private answers: Promise<unknown> = Promise.resolve();
  /** A "Run now" that no cycle has taken up yet. */
  private request: object | null = null;
  private reviewing = false;
  /** Why the last cycle could not be done at all. */
  private problem: string | null = null;

  constructor(deps: WeeklyReviewDeps) {
    this.deps = deps;
    this.home = deps.home ?? homedir();
    this.env = deps.env ?? process.env;
    this.now = deps.now ?? Date.now;
    this.store = new ReviewStore(deps.dataDir, this.now);
    this.lock = new ReviewLock(deps.dataDir, this.now);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), HOUR_MS);
    this.timer.unref();
    void this.tick();
  }

  /** Ends a run that is going on. It stays due. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.stopping.abort();
    await this.cycles;
  }

  /** Takes stock, and runs the review when a week has passed. Never rejects. */
  tick(): Promise<void> {
    return this.cycle();
  }

  /** Resolves when no cycle is going on. */
  settled(): Promise<void> {
    return this.cycles;
  }

  async read(): Promise<ReviewSnapshot> {
    const [features, file, holder] = await Promise.all([this.deps.features.read(), this.store.read(), this.lock.current()]);
    const aside = file.setAside && (await stat(file.setAside).catch(() => null))
      ? `The saved proposals could not be read. The old file is kept at ${file.setAside}. Delete it to clear this message.`
      : null;
    const provider = features.helper?.provider;
    return {
      proposals: file.proposals.map((proposal) => proposalSchema.parse(proposal)),
      lastRunAt: features.review.lastRunAt,
      running: this.reviewing || this.request !== null || holder?.reviewing === true,
      error: features.helper ? aside ?? this.problem ?? file.error : NO_HELPER,
      // With no helper an Accept starts nothing.
      acceptAsks: provider ? await acceptAsks(this.deps.paseo, provider).catch(() => false) : true,
      notes: provider ? await this.notes(provider, file) : [],
    };
  }

  /** What the review cannot do, and what the last run left out. */
  private async notes(
    provider: string,
    { leftOut, unread, unchecked }: { leftOut: number; unread: string | null; unchecked: string | null },
  ): Promise<string[]> {
    const skipped = [
      ...(unread === null ? [] : [`No deletions were proposed in the last run: the newest usage could not be read. ${unread}`]),
      ...(unchecked === null ? [] : [unchecked]),
    ];
    // Settings that cannot be read are reported by the run itself.
    const problem = await whyNoOwnAgent(this.deps.paseo, provider).catch(() => null);
    if (problem) return [...skipped, `${problem} Unused skills and tools are still found, without an agent.`];
    const cut = leftOut > 0 ? [`${leftOut} older summaries and reviews were not read: a run takes the newest ones.`] : [];
    return [...skipped, ...cut, NOTES_FOLDER];
  }

  /** Starts a run now, unless one is going on, and answers at once: `read` says how it goes. */
  async run(): Promise<ReviewSnapshot> {
    const { helper } = await this.deps.features.read();
    if (helper && !this.reviewing && !this.request) this.requestRun();
    return this.read();
  }

  answer(id: string, answer: ProposalAnswer): Promise<ReviewSnapshot> {
    const done = this.answers.then(async () => {
      await this.apply(id, answer);
      return this.read();
    });
    this.answers = done.catch(() => undefined);
    return done;
  }

  /** For the plugin's tool list; only the review agent is offered them. */
  tools(): UsageTool[] {
    return this.desk.tools;
  }

  /** Queues a cycle for this request; one that is already going on may take it up first. */
  private requestRun(): void {
    const request = {};
    this.request = request;
    void this.cycle().finally(() => {
      if (this.request === request) this.request = null;
    });
  }

  private cycle(): Promise<void> {
    this.cycles = this.cycles.then(async () => {
      try {
        await this.locked();
      } catch (error) {
        this.problem = `The weekly review failed: ${message(error)}`;
        console.error(`[staff-level-paseo] ${this.problem}`);
      } finally {
        this.reviewing = false;
      }
    });
    return this.cycles;
  }

  private async locked(): Promise<void> {
    if (this.stopping.signal.aborted) return;
    const held = await this.lock.acquire(this.request !== null);
    if (!held) return;
    try {
      // Its run is over, and the review tools no longer answer it.
      if (held.orphan) await this.archive(held.orphan);
      const stock = await this.takeStock();
      this.problem = null;
      const { lastAttemptAt } = await this.store.read();
      const asked = this.request !== null;
      if (!stock.features.helper || !(asked || isDue(stock.features, lastAttemptAt, this.now()))) return;
      this.reviewing = true;
      this.request = null;
      await this.lock.note({ reviewing: true });
      // Deletions are proposed only from records that have what was used until now.
      const unread = await this.deps.spend.refresh().then(() => null, message);
      await this.review(unread === null ? await this.takeStock() : stock, unread);
    } finally {
      await this.lock.release();
    }
  }

  private async archive(agentId: string): Promise<void> {
    await this.deps.paseo.agents.ref(agentId).archive().catch((error: unknown) => {
      console.error(`[staff-level-paseo] cannot archive the abandoned review agent: ${message(error)}`);
    });
  }

  /** The folders of the projects and workspaces Paseo knows. */
  private async roots(): Promise<string[]> {
    const roots = new Set<string>();
    for (const project of (await this.deps.paseo.projects.list()).projects) roots.add(project.projectRootPath);
    let cursor: string | undefined;
    do {
      const page = await this.deps.paseo.workspaces.list(cursor ? { page: { limit: 100, cursor } } : undefined);
      for (const { workspaceDirectory, projectRootPath } of page.entries) {
        for (const folder of [workspaceDirectory, projectRootPath]) if (folder) roots.add(folder);
      }
      cursor = page.pageInfo.nextCursor ?? undefined;
    } while (cursor);
    return [...roots];
  }

  private async installedByPlugin(): Promise<string[]> {
    const statuses = await this.deps.skills.status();
    return statuses
      .filter(({ state }) => state !== "missing" && state !== "foreign")
      .map(({ folder, name }) => join(folder, name));
  }

  private async records(items: readonly InventoryItem[], wanted: readonly InventoryItem[]): Promise<Records> {
    // First: it waits for the scan whose records the other reads are about.
    const usage = await this.deps.spend.usage();
    const [mentions, commandLinesSince] = await Promise.all([
      findMentions({ wanted, items, usage, now: this.now() }, (texts) => this.deps.spend.mentions(texts)),
      this.deps.spend.commandLinesSince(),
    ]);
    return { usage, mentions, commandLinesSince };
  }

  private async providersRun(since: number): Promise<Set<string>> {
    const [recorded, profiles] = await Promise.all([this.deps.spend.providersSince(since), providerProfiles(this.deps.paseo)]);
    const ran = new Set(recorded);
    // Paseo also knows the agents that left no record.
    let cursor: string | undefined;
    do {
      const page = await this.deps.paseo.agents.list({
        filter: { includeArchived: true },
        includeBackground: true,
        sort: [{ key: "updated_at", direction: "desc" }],
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      });
      const recent = page.entries.filter(({ agent }) => time(agent.updatedAt) >= since);
      for (const { agent } of recent) ran.add(agent.provider);
      // Newest first: after an older one there is nothing more to find.
      cursor = recent.length < page.entries.length ? undefined : page.pageInfo.nextCursor ?? undefined;
    } while (cursor);
    return new Set([...ran].map((provider) => skillRecorder(provider, profiles) ?? `unknown:${provider}`));
  }

  /** What a stored deletion is about, also when its item cannot be listed now. */
  private itemsOf(proposal: StoredProposal, items: readonly InventoryItem[]): InventoryItem[] {
    const listed = items.filter((item) => isAbout(proposal, item));
    if (listed.length > 0) return listed;
    const kind = proposal.kind === "delete-skill" ? "skill" as const : "tool" as const;
    return [{ kind, type: deletionType(proposal), name: proposal.target, aliases: [], harnesses: [], paths: [], cwd: proposal.cwd }];
  }

  private lastUseOf(proposal: StoredProposal, items: readonly InventoryItem[], records: Records): number | null {
    const times = this.itemsOf(proposal, items).flatMap((item) => lastUse(item, records) ?? []);
    return times.length > 0 ? Math.max(...times) : null;
  }

  /**
   * Notes what is new, and withdraws or rewords the deletions that no longer hold as they are. With `only`,
   * it looks at that one proposal and leaves the others as they are: an Accept must not take long.
   */
  private async takeStock(only?: StoredProposal): Promise<Stock> {
    const [features, roots, exclude] = await Promise.all([
      this.deps.features.read(),
      this.roots(),
      this.installedByPlugin(),
    ]);
    const inventory = await listInventory({ home: this.home, env: this.env, roots, exclude });
    const records = await this.records(inventory.items, only ? this.itemsOf(only, inventory.items) : inventory.items);
    const now = this.now();
    const ran = await this.providersRun(now - UNUSED_AFTER_MS);
    const complete = inventory.problems.length === 0;
    const paths = inventory.items.flatMap((item) => item.paths.map((path) => pathKey(item, path)));
    await this.store.update((file) => {
      const present = new Set(paths);
      const known = complete
        ? Object.fromEntries(Object.entries(file.known).filter(([key]) => present.has(key)))
        : { ...file.known };
      for (const key of paths) known[key] ??= new Date(now).toISOString();
      const context = { ...records, known, keep: features.keep, ran, now };
      const current = (proposal: StoredProposal): StoredProposal[] => {
        if (proposal.state !== "open" || !proposal.kind.startsWith("delete-") || (only && proposal.id !== only.id)) return [proposal];
        const used = this.lastUseOf(proposal, inventory.items, records);
        if (used !== null && now - used <= UNUSED_AFTER_MS) return [];
        const [item] = this.itemsOf(proposal, inventory.items);
        // Not listed, and a file that could list it cannot be read: not known to be gone.
        if (item.paths.length === 0) return complete ? [] : [proposal];
        const text = deletionText(item, context);
        return text ? [{ ...proposal, ...text }] : [];
      };
      const unchecked = only ? file.unchecked : notChecked(inventory.items, context);
      return { ...file, known, unchecked, proposals: file.proposals.flatMap(current) };
    });
    return { features, roots, inventory, records, ran };
  }

  private async review({ features, roots, inventory, records, ran }: Stock, unread: string | null): Promise<void> {
    const before = await this.store.read();
    const earlier = new Set(before.proposals.map((proposal) => proposal.id));
    const startedAt = this.now();
    const started = new Date(startedAt).toISOString();
    await this.store.update((file) => ({
      ...file,
      lastAttemptAt: started,
      error: null,
      unread,
      proposals: unread !== null ? file.proposals : [...file.proposals, ...unusedProposals({
        ...records,
        items: inventory.items,
        known: file.known,
        keep: features.keep,
        ran,
        proposals: file.proposals,
        now: startedAt,
      })],
    }));
    let failure: string | null = inventory.problems.join(" ") || null;
    try {
      const unreadNotes = await this.askAgent(features, roots, inventory, startedAt);
      failure = [...inventory.problems, ...unreadNotes].join(" ") || null;
      await this.deps.features.update((value) => ({ ...value, review: { ...value.review, lastRunAt: started } }));
    } catch (error) {
      if (this.stopping.signal.aborted) {
        await this.store.update((file) => ({ ...file, lastAttemptAt: before.lastAttemptAt }));
        return;
      }
      failure = message(error);
    }
    const after = await this.store.update((file) => ({ ...file, error: failure }));
    await this.tell(after.proposals.filter((proposal) => !earlier.has(proposal.id)).length);
  }

  /** Returns the notes folders that could not be read. */
  private async askAgent({ helper, review }: Features, roots: string[], inventory: Inventory, now: number): Promise<string[]> {
    // An agent that cannot reach the plugin's tools is not started: the deletions, decided by code, are already made.
    if (!helper || await whyNoOwnAgent(this.deps.paseo, helper.provider)) return [];
    // A week, or longer when the last run is older than that.
    const since = Math.min(now - WEEK_MS, review.lastRunAt ? time(review.lastRunAt) : now);
    const [{ files, leftOut, problems }, usage] = await Promise.all([listMaterial(roots, since), this.deps.spend.usage(since)]);
    await this.store.update((file) => ({ ...file, leftOut }));
    if (files.length === 0 && usage.length === 0) return problems;
    const session = this.desk.open({ files, leftOut, usage, inventory: inventory.items, store: this.store, home: this.home, now: this.now });
    try {
      await runReviewAgent({
        paseo: this.deps.paseo,
        helper,
        session,
        tools: this.desk.tools.map((tool) => tool.name),
        cwd: join(this.deps.dataDir, "review-agent"),
        runId: randomUUID(),
        signal: this.stopping.signal,
        onAgent: (agentId) => this.lock.note({ agentId }),
      });
    } finally {
      session.close();
    }
    return problems;
  }

  private async tell(count: number): Promise<void> {
    if (count === 0) return;
    const body = `${count} new ${count === 1 ? "proposal" : "proposals"} to answer.`;
    await this.deps.notify("Weekly review", body).catch((error: unknown) => {
      console.error(`[staff-level-paseo] cannot send the review notification: ${message(error)}`);
    });
  }

  private async apply(id: string, answer: ProposalAnswer): Promise<void> {
    let proposal = (await this.store.read()).proposals.find((entry) => entry.id === id);
    if (!proposal) throw new Error("That proposal no longer exists.");
    if (proposal.state !== "open") throw new Error("That proposal was already answered.");
    const settle = async (change: Pick<StoredProposal, "state"> & Partial<StoredProposal>) => {
      const answeredAt = new Date(this.now()).toISOString();
      await this.store.update((file) => ({
        ...file,
        proposals: file.proposals.map((entry) => (entry.id === id ? { ...entry, ...change, answeredAt } : entry)),
      }));
    };
    if (answer === "reject") return settle({ state: "rejected" });
    if (answer === "keep") {
      if (!proposal.kind.startsWith("delete-")) throw new Error("Only unused tools and skills can be kept.");
      const item = itemKey({ kind: proposal.kind === "delete-skill" ? "skill" : "tool", name: proposal.target });
      await this.deps.features.update((value) => ({ ...value, keep: [...new Set([...value.keep, item])] }));
      return settle({ state: "kept" });
    }
    const { helper } = await this.deps.features.read();
    if (!helper) throw new Error("Pick a helper model in setup first: it makes the accepted change.");
    if (proposal.kind.startsWith("delete-")) proposal = await this.stillUnused(proposal);
    const agentId = await startApplyAgent({
      paseo: this.deps.paseo,
      helper,
      proposal,
      backups: join(this.deps.dataDir, "review-backups", proposal.id),
      home: this.home,
    });
    await settle({ state: "accepted", agentId });
  }

  /** Looks again before a deletion: the item may have been used since it was proposed. */
  private async stillUnused(proposal: StoredProposal): Promise<StoredProposal> {
    // The records are up to a minute old, and the item may have been used just now.
    const read = this.deps.spend.refresh().catch((error: unknown) => {
      throw new Error(`Not done: the newest usage could not be read, so "${proposal.target}" cannot be checked. ${message(error)}`);
    });
    const { inventory, records } = await this.inTime(read.then(() => this.takeStock(proposal)));
    const found = (await this.store.read()).proposals.find((entry) => entry.id === proposal.id);
    if (!found) {
      const used = this.lastUseOf(proposal, inventory.items, records);
      const reason = used === null
        ? "can no longer be called unused"
        : `was used on ${new Date(used).toISOString().slice(0, 10)}`;
      throw new Error(`Not done: "${proposal.target}" ${reason}. The proposal was withdrawn.`);
    }
    if (this.itemsOf(found, inventory.items)[0].paths.length === 0) {
      throw new Error(`Not done: "${proposal.target}" cannot be checked now. ${inventory.problems.join(" ")}`.trim());
    }
    if (found.change !== proposal.change) throw new Error("Not done: the proposal changed since you read it. Read it again.");
    return found;
  }

  private async inTime<Result>(work: Promise<Result>): Promise<Result> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error("The usage history is still being read. Try Accept again in a few minutes.")),
        this.deps.patienceMs ?? PATIENCE_MS,
      );
    });
    try {
      return await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
    }
  }
}
