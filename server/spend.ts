import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { AgentRow, ProviderRow, Tokens, TokenSummary, ToolRow, SpendReport, SpendRow } from "../shared/spend";
import { isLiteTitle } from "../shared/lite.ts";
import { accountName } from "../shared/provider-name.ts";
import {
  accountOf,
  type AgentIndex,
  descendantsOf,
  indexAgents,
  type IndexedAgent,
  notCountedProviders,
} from "./agent-index.ts";
import { dataDir as pluginDataDir } from "./data-dir.ts";
import { OpenCodeSpend, openCodeDbPath, type ReaderStatus } from "./opencode-spend.ts";
import { paseoHome } from "./paseo-home.ts";
import { periodStart } from "./period.ts";
import { ompSessionsRoot, piSessionsRoot, readPi } from "./pi-spend.ts";
import { PriceBook } from "./pricing.ts";
import { type ContextTrend, type FileState, isDatabaseBusy, type Mention, type SessionUsage, SpendStore, type Use } from "./spend-store.ts";
import {
  agentOf,
  claudeOriginal,
  claudeProjectsRoot,
  codexForkedFrom,
  codexSessionRoots,
  completeLines,
  MAIN_AGENT,
  NO_SKILL,
  readClaude,
  readCodex,
  sessionOf,
  timeOf,
  type CallOutcome,
  type JsonObject,
  type ToolCall,
  type TranscriptKind,
  type TranscriptSink,
  type TurnRecord,
} from "./transcripts.ts";
import { median, type UsageItem, usageItems, UseTally } from "./spend-uses.ts";

const CHECK_EVERY_MS = 60_000;
const TOP_AGENTS = 100;
const TOP_TOOLS = 40;
const TOP_LABELS = 5;

const FILE_KINDS = ["claude", "codex", "pi", "omp"] as const;

type FileKind = (typeof FILE_KINDS)[number];

const READER_PROVIDERS: ReadonlySet<string> = new Set([...FILE_KINDS, "opencode"]);

/** Whether the transcripts of this provider are read. A custom provider can still turn out to have some. */
export function hasTranscriptReader(provider: string): boolean {
  return READER_PROVIDERS.has(provider);
}

/** A turn of a provider without a transcript reader. */
export interface SidecarTurn {
  agentId: string;
  sessionId: string | null;
  cwd: string;
  turn: TurnRecord;
  calls: ReadonlyArray<{ call: ToolCall; outcome: CallOutcome }>;
}

interface Target {
  path: string;
  kind: FileKind;
  /** Set when a Paseo handle names the file, whose name then need not carry the session id. */
  sessionId?: string;
}

interface ScannerOptions {
  home?: string;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  busyTimeoutMs?: number;
}

export interface AgentPace {
  own: Tokens;
  tree: Tokens;
  descendants: number;
  burn: Record<"m5" | "m15" | "m60", Tokens>;
  context: ContextTrend;
  recordedThrough: number | null;
}

export interface FrontRate {
  usdPerHour: number | null;
  usdPerFront: number | null;
  fronts: number;
}

interface FileRead {
  changed: boolean;
  bytes: number;
  calls: number;
}

const NOTHING_READ: FileRead = { changed: false, bytes: 0, calls: 0 };
const PACING_ALL_DAYS = 30;
const AGENT_INDEX_TTL_MS = 30_000;
const CONTEXT_SAMPLE = 10;
/** No provider has this name, so whoever trusts only known providers trusts no count. */
const OPENCODE_UNREAD = "opencode-unread";
const MINUTE_MS = 60_000;
/** Older versions of Codex numbered the turns of each session. */
const UNIQUE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

interface AgentTotals {
  agent: Pick<IndexedAgent, "id" | "title" | "provider">;
  tokens: Tokens;
  models: Map<string, number>;
  skills: Map<string, number>;
  tools: Map<string, number>;
  turns: number;
  turnMs: number | null;
  toolCalls: number;
  failedCalls: number;
}

function emptyTokens(): Tokens {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0, costUsd: 0, unpricedCalls: 0 };
}

function addTokens(target: Tokens, source: Tokens): void {
  target.input += source.input;
  target.output += source.output;
  target.cacheRead += source.cacheRead;
  target.cacheWrite += source.cacheWrite;
  target.calls += source.calls;
  target.costUsd += source.costUsd;
  target.unpricedCalls += source.unpricedCalls;
}

function projectOf(cwd: string): string {
  if (!cwd) return "(unknown)";
  return basename(cwd.split("/.worktrees/")[0] ?? cwd);
}

/** Files and folders that are there but could not be read, each with why. What was recorded from them is not gone. */
type Unread = Map<string, unknown>;

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isBehind(path: string, unread: Unread): boolean {
  return [...unread.keys()].some((entry) => path === entry || path.startsWith(join(entry, sep)));
}

async function walk(root: string, accept: (path: string) => boolean, unread: Unread): Promise<string[]> {
  const found: string[] = [];
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (!isMissing(error)) unread.set(root, error);
    return found;
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) found.push(...(await walk(path, accept, unread)));
    else if (accept(path)) found.push(path);
  }
  return found;
}

function fresh(tokens: Tokens): number {
  return tokens.input + tokens.output + tokens.cacheWrite;
}

function freshOf({ tokens }: SessionUsage): number {
  return tokens.input + tokens.output + tokens.cacheWrite5m + tokens.cacheWrite1h;
}

function bump(map: Map<string, number>, key: string, amount: number): void {
  map.set(key, (map.get(key) ?? 0) + amount);
}

function top(map: Map<string, number>, limit: number): string[] {
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([key]) => key);
}

function rows(map: Map<string, Tokens>): SpendRow[] {
  return [...map.entries()]
    .map(([label, tokens]) => ({ label, tokens }))
    .sort((a, b) => fresh(b.tokens) - fresh(a.tokens));
}

function addTo(map: Map<string, Tokens>, key: string, tokens: Tokens): void {
  const target = map.get(key) ?? emptyTokens();
  addTokens(target, tokens);
  map.set(key, target);
}

function fileNameOrder(a: Target, b: Target): number {
  return basename(a.path).localeCompare(basename(b.path));
}

/** The same for a session's file wherever the harness keeps it. */
function transcriptIdentity(kind: TranscriptKind, path: string, sessionId: string): string {
  return `${kind}:${path.slice(Math.max(0, path.indexOf(sessionId)))}`;
}

function identityOf({ path, kind, sessionId }: Target): string {
  return transcriptIdentity(kind, path, sessionId ?? sessionOf(path, kind));
}

function toolRows(rows: ReadonlyArray<ToolRow>): ToolRow[] {
  return rows.slice(0, TOP_TOOLS).map(({ name, calls, failed, medianMs }) => ({ name, calls, failed, medianMs }));
}

async function transcripts(roots: string[], kind: FileKind, unread: Unread): Promise<Target[]> {
  const found: Target[] = [];
  for (const root of roots) {
    for (const path of await walk(root, (name) => name.endsWith(".jsonl"), unread)) found.push({ path, kind });
  }
  return found;
}

/** Codex moves a transcript to its archive, and one that is in both folders is still one session. */
function oneOfEach(targets: Target[]): Target[] {
  const found = new Map<string, Target>();
  for (const target of targets) {
    const identity = identityOf(target);
    if (!found.has(identity)) found.set(identity, target);
  }
  return [...found.values()];
}

/** When `unread` is given, it gets a path that cannot be looked at. */
async function exists(path: string, unread?: Unread): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (!isMissing(error)) unread?.set(path, error);
    return false;
  }
}

const SUMMARY_DAYS = 30;
const SUMMARY_PERIODS = [
  { id: "24h", label: "Last 24 h", days: 1 },
  { id: "7d", label: "Last 7 days", days: 7 },
  { id: "30d", label: "Last 30 days", days: SUMMARY_DAYS },
];

export class SpendScanner {
  private readonly env: NodeJS.ProcessEnv;
  private readonly home: string;
  private readonly paseoHome: string;
  private readonly dataDir: string;
  private readonly busyTimeoutMs: number | undefined;
  private readonly prices: PriceBook;
  private readonly openCode: OpenCodeSpend;
  private readonly readers = new Map<TranscriptKind, ReaderStatus>();
  private fullScanDone = false;
  private store: SpendStore | null = null;
  private opening: Promise<SpendStore> | null = null;
  private closed = false;
  private openError: string | null = null;
  private scanError: string | null = null;
  private scanning: Promise<void> | null = null;
  /** The scan that callers of `refresh()` wait for together, until it starts. */
  private nextScan: Promise<void> | null = null;
  /** Sources that the last scan could not read, also those that were only busy. */
  private unread = 0;
  private lock: Promise<void> = Promise.resolve();
  private agentIndex: { at: number; index: AgentIndex } | null = null;
  /** The agent records that the last read of them could not use. */
  private unreadRecords: Unread = new Map();
  /** Agent records that did not parse at that read, which may have been written at the same moment. */
  private unparsed: ReadonlySet<string> = new Set();
  /** What the last scan could not read, with its error, so that the log names it only when that changes. */
  private loggedUnread: ReadonlyMap<string, string> = new Map();
  private lastCheck: SpendReport["lastCheck"] = null;
  private scannedFiles = 0;
  private totalFiles = 0;
  private scanTimer: ReturnType<typeof setInterval> | null = null;

  constructor({ home = homedir(), dataDir, env = process.env, busyTimeoutMs }: ScannerOptions = {}) {
    this.env = env;
    this.home = home;
    this.paseoHome = paseoHome(env, home);
    this.busyTimeoutMs = busyTimeoutMs;
    this.dataDir = dataDir ?? pluginDataDir(this.paseoHome);
    this.prices = new PriceBook(join(this.dataDir, "prices.json"));
    this.openCode = new OpenCodeSpend(openCodeDbPath(env, home));
  }

  scanned(): boolean {
    return this.fullScanDone;
  }

  /** Why nothing new is counted now. */
  failure(): string | null {
    const error = this.openError ?? this.scanError;
    return error === null ? null : `Token usage is not being counted: ${error}`;
  }

  /** Never rejects: a check that fails is tried again by the next one. */
  async start(): Promise<void> {
    if (this.closed) return;
    if (!this.scanTimer) {
      this.scanTimer = setInterval(() => void this.check(), CHECK_EVERY_MS);
      this.scanTimer.unref();
    }
    await this.check();
  }

  /** Resolves when the first scan has ended, or at once when it cannot run. Never rejects. */
  async firstScan(): Promise<void> {
    if (this.fullScanDone) return;
    await this.start();
    await this.scanning;
  }

  /**
   * Reads what was written until now, with a scan that starts after this call. It rejects when a source could
   * not be read: from the rest, something in use would look unused.
   */
  refresh(): Promise<void> {
    this.nextScan ??= this.scanAfterThisOne();
    return this.nextScan;
  }

  private async scanAfterThisOne(): Promise<void> {
    // The scan that runs now can be past the file that just changed.
    await this.scanning;
    this.nextScan = null;
    this.agentIndex = null;
    await this.check();
    await this.scanning;
    if (this.closed) throw new Error("The spend database is closed.");
    const failure = this.failure();
    if (failure !== null) throw new Error(failure);
    if (this.unread > 0) {
      throw new Error(`${this.unread} ${this.unread === 1 ? "source" : "sources"} could not be read, so the latest use is not known.`);
    }
  }

  async report(days: number): Promise<SpendReport> {
    const store = await this.open();
    await this.prices.ready();
    return this.aggregate(store, days, await this.agents());
  }

  recordEvent(kind: string, agentId: string | null, provider: string | null, detail: string): void {
    this.open()
      .then((store) => store.recordEvent(kind, agentId, provider, detail))
      .catch((error: unknown) => console.error("[staff-level-paseo] cannot record pacing event", error));
  }

  /**
   * What was used since then, or ever. It waits for the first scan and rejects when that cannot be
   * done: from a part of the history, something in use would look unused.
   */
  async usage(sinceMs = 0): Promise<UsageItem[]> {
    const store = await this.wholeHistory();
    const { bySession } = await this.agents();
    return usageItems(store.uses(sinceMs), store.attributedUses(sinceMs), (sessionId) => bySession.get(sessionId)?.id ?? sessionId);
  }

  /**
   * The first and last time that a recorded command line has each text in it, as it is written. A text that
   * no line has is not in the map, which says nothing about the time before `commandLinesSince()`.
   * It waits for the first scan and rejects like `usage()`.
   */
  async mentions(texts: string[]): Promise<Map<string, Mention>> {
    const store = await this.wholeHistory();
    const found = new Map<string, Mention>();
    for (const literal of new Set(texts)) {
      if (literal === "") continue;
      const mention = store.mention(literal);
      if (mention) found.set(literal, mention);
      // Each search goes through all the command lines, and the daemon must stay responsive.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (this.closed) throw new Error("The spend database is closed.");
    }
    return found;
  }

  /** From when every recorded command line is whole, or null while there is none. Before it, no mention is not "no use". */
  async commandLinesSince(): Promise<number | null> {
    return (await this.wholeHistory()).commandLinesSince();
  }

  /**
   * The providers of all sessions with activity since then: the Paseo provider's id, or the transcript's
   * kind for a session outside Paseo. When Paseo does not say which provider an agent's earlier session
   * had, both the kind and the agent's provider are there. While OpenCode's database has a format that this
   * plugin does not know, whose use nobody can tell, "opencode-unread" is there. It waits and rejects like `usage()`.
   */
  async providersSince(sinceMs: number): Promise<string[]> {
    const store = await this.wholeHistory();
    const { bySession, byId } = await this.agents();
    const providers = new Set<string>();
    if (this.readers.get("opencode") === "unsupported") providers.add(OPENCODE_UNREAD);
    for (const { sessionId, transcript } of store.activeSessions(sinceMs)) {
      // Without a session of its own, Paseo's record of a turn is filed under the agent.
      const agent = bySession.get(sessionId) ?? byId.get(sessionId);
      const earlier = agent?.earlierProviders.get(sessionId);
      if (!agent) providers.add(transcript);
      else if (earlier) providers.add(earlier);
      else providers.add(agent.provider);
      if (agent && !earlier && agent.currentSession !== sessionId && transcript !== "sidecar") providers.add(transcript);
    }
    for (const agent of byId.values()) {
      if (agent.lastActivityAt >= sinceMs) providers.add(agent.provider);
    }
    return [...providers].sort();
  }

  private async wholeHistory(): Promise<SpendStore> {
    await this.firstScan();
    if (!this.fullScanDone) throw new Error(this.failure() ?? "Token usage is not being counted: the first scan did not finish");
    return this.open();
  }

  async recordSidecarTurn({ agentId, sessionId, cwd, turn, calls }: SidecarTurn): Promise<void> {
    const store = await this.open();
    if (sessionId && store.hasTranscript(sessionId)) return;
    // An agent can change its session, and only some of its sessions may have a transcript.
    const path = `sidecar:${agentId}:${sessionId ?? ""}`;
    await this.locked(() => store.transaction(async () => {
      store.saveFile({
        path, kind: "sidecar", sessionId: sessionId ?? agentId, agent: MAIN_AGENT, cwd,
        size: 0, mtimeMs: 0, offset: 0, parser: { model: "", lastTotal: 0 },
      });
      store.recordTurn(path, turn);
      for (const { call, outcome } of calls) {
        store.recordCall(path, "sidecar", call);
        store.recordOutcome(path, outcome);
      }
    }));
  }

  /** Needs no prices, so it never waits for their download. */
  async tokenSummary(): Promise<TokenSummary> {
    const store = await this.open();
    const index = await this.agents();
    const since = periodStart(SUMMARY_DAYS);
    const usage = store.usageAfter(since);
    const byProvider = new Map<string, number>();
    const byModel = new Map<string, number>();
    for (const row of usage) {
      bump(byProvider, accountOf(row.kind, row.vendor), freshOf(row));
      bump(byModel, row.model, freshOf(row));
    }
    return {
      status: this.fullScanDone ? "ready" : this.failure() === null ? "scanning" : "failed",
      periods: SUMMARY_PERIODS.map(({ id, label, days }) => ({
        id,
        label,
        tokens: store.usageAfter(periodStart(days)).reduce((sum, row) => sum + freshOf(row), 0),
      })),
      providers: [...byProvider].map(([provider, tokens]) => ({ provider, label: accountName(provider), tokens })).sort((a, b) => b.tokens - a.tokens),
      topModel: top(byModel, 1)[0] ?? null,
      notCounted: notCountedProviders(index, new Set(usage.map((row) => row.sessionId)), this.readers, since),
    };
  }

  async costByAccount(sinceMs: number): Promise<Map<string, number>> {
    const store = await this.open();
    await this.prices.ready();
    const cost = new Map<string, number>();
    for (const row of store.usageAfter(sinceMs)) bump(cost, accountOf(row.kind, row.vendor), this.priced(row).costUsd);
    return cost;
  }

  async frontRate(sinceMs: number): Promise<FrontRate> {
    const { store, index } = await this.current();
    const rates: number[] = [];
    const totals: number[] = [];
    for (const agent of index.byId.values()) {
      if (agent.parentId || !index.children.has(agent.id)) continue;
      const sessions = [agent, ...descendantsOf(index, agent.id)].flatMap((entry) => entry.sessions);
      const hours = store.activeHours(sessions, sinceMs);
      if (hours === 0) continue;
      const cost = this.sum(store.usageForSessions(sessions, sinceMs)).costUsd;
      rates.push(cost / hours);
      totals.push(cost);
    }
    return { usdPerHour: median(rates), usdPerFront: median(totals), fronts: rates.length };
  }

  close(): void {
    this.closed = true;
    if (this.scanTimer) clearInterval(this.scanTimer);
    this.scanTimer = null;
    this.store?.close();
    this.store = null;
  }

  private open(): Promise<SpendStore> {
    if (this.closed) return Promise.reject(new Error("The spend database is closed."));
    this.opening ??= this.openStore().catch((error: unknown) => {
      this.opening = null;
      throw error;
    });
    return this.opening;
  }

  private async openStore(): Promise<SpendStore> {
    await mkdir(this.dataDir, { recursive: true });
    if (this.closed) throw new Error("The spend database is closed.");
    this.store = new SpendStore(join(this.dataDir, "spend.db"), this.busyTimeoutMs);
    return this.store;
  }

  /** Starts a scan unless one is running, and does not wait for it. */
  private async check(): Promise<void> {
    let store: SpendStore;
    try {
      store = await this.open();
      this.openError = null;
    } catch (error) {
      this.openError = this.failed("the spend database cannot be opened", this.openError, error);
      return;
    }
    if (this.closed) return;
    this.scanning ??= this.scan(store)
      .then(() => {
        this.scanError = null;
      })
      .catch((error: unknown) => {
        this.scanError = this.failed("spend check failed", this.scanError, error);
      })
      .finally(() => {
        this.scanning = null;
      });
  }

  /** The error's message, logged when it is a new one: the checks repeat every minute. */
  private failed(what: string, before: string | null, error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    if (message !== before && !this.closed) console.error(`[staff-level-paseo] ${what}: ${message}`);
    return message;
  }

  private async current(): Promise<{ store: SpendStore; index: AgentIndex }> {
    const store = await this.open();
    await this.prices.ready();
    return { store, index: await this.agents() };
  }

  private async targets(index: AgentIndex, unread: Unread): Promise<Target[]> {
    const roots: Record<FileKind, string[]> = {
      claude: [claudeProjectsRoot(this.env, this.home)],
      codex: codexSessionRoots(this.env, this.home),
      pi: [piSessionsRoot(this.env, this.home)],
      omp: [ompSessionsRoot(this.env, this.home)],
    };
    const claude = await transcripts(roots.claude, "claude", unread);
    const codex = oneOfEach(await transcripts(roots.codex, "codex", unread));
    // One variable can give Pi and Oh My Pi the same folder. Then only Paseo's agents tell whose a file is.
    const ofOmp = new Set([...index.byId.values()].flatMap((agent) => agent.transcripts).flatMap(({ kind, path }) => (kind === "omp" ? resolve(path) : [])));
    const shared = roots.pi[0] === roots.omp[0];
    const pi = (await transcripts(roots.pi, "pi", unread)).filter(({ path }) => !shared || !ofOmp.has(path));
    const omp = shared ? [] : await transcripts(roots.omp, "omp", unread);

    const walked = new Set([...pi, ...omp].map((target) => target.path));
    for (const agent of index.byId.values()) {
      for (const { kind, path, sessionId } of agent.transcripts) {
        const file = resolve(path);
        if (!isAbsolute(path) || !file.endsWith(".jsonl") || walked.has(file) || !(await exists(file, unread))) continue;
        walked.add(file);
        (kind === "pi" ? pi : omp).push({ path: file, kind, sessionId });
      }
    }

    const found: Record<FileKind, Target[]> = { claude, codex, pi, omp };
    for (const kind of FILE_KINDS) {
      const installed = found[kind].length > 0 || (await Promise.all(roots[kind].map((root) => exists(root)))).includes(true);
      this.readers.set(kind, installed ? "ok" : "missing");
    }
    // A fork copies its original's entries, and file names start with the creation time.
    return [...claude, ...codex.sort(fileNameOrder), ...pi.sort(fileNameOrder), ...omp.sort(fileNameOrder)];
  }

  private logUnread(unread: Unread): void {
    for (const [path, error] of unread) {
      if (this.loggedUnread.get(path) !== String(error)) console.error(`[staff-level-paseo] cannot read ${path}`, error);
    }
    this.loggedUnread = new Map([...unread].map(([path, error]) => [path, String(error)]));
  }

  private async scan(store: SpendStore): Promise<void> {
    const index = await this.agents();
    const unread: Unread = new Map(this.unreadRecords);
    const found = await this.targets(index, unread);
    this.logUnread(unread);
    const targets = await this.locked(async () => this.followMovedFiles(store, found, unread));
    this.totalFiles = targets.length;
    this.scannedFiles = 0;
    const started = Date.now();
    let changedFiles = 0;
    let bytes = 0;
    let calls = 0;
    let failed = unread.size;
    let files = targets.length + unread.size;
    let busy = 0;
    for (const target of targets) {
      if (this.closed) return;
      this.scannedFiles += 1;
      try {
        const result = await this.read(store, target);
        if (result.changed) changedFiles += 1;
        bytes += result.bytes;
        calls += result.calls;
      } catch (error) {
        if (this.closed) return;
        // Every other file would wait for the same lock, and a scan without them is not a full one.
        if (isDatabaseBusy(error)) throw error;
        failed += 1;
        console.error(`[staff-level-paseo] cannot read ${target.path}`, error);
      }
    }
    try {
      const openCode = await this.locked(() => this.openCode.scan(store));
      if (openCode.status === "busy") busy = 1;
      else this.readers.set("opencode", openCode.status);
      calls += openCode.calls;
      // A session that could not be stored is a source that was not read.
      failed += openCode.failed;
      files += openCode.failed;
    } catch (error) {
      if (this.closed) return;
      if (isDatabaseBusy(error)) throw error;
      // Its database is one more source than the transcripts.
      failed += 1;
      files += 1;
      console.error("[staff-level-paseo] cannot read OpenCode spend", error);
    }
    await this.locked(async () => store.forgetRepeatedSidecars());
    this.unread = failed + busy;
    const ms = Date.now() - started;
    this.lastCheck = { at: new Date().toISOString(), files, failed, changedFiles, bytes, calls, ms };
    this.fullScanDone = true;
    console.log(`[staff-level-paseo] spend check: ${targets.length} files, ${changedFiles} changed, ${(bytes / 1e6).toFixed(1)} MB read, ${calls} model calls, ${(ms / 1000).toFixed(1)}s`);
  }

  /**
   * Harnesses delete old transcripts, whose rows stay, and move others, whose rows must not count twice.
   * A file that could not be read is neither: its rows stay as they are, and a copy of it elsewhere waits
   * until it can be read again. Gives the files to read.
   */
  private followMovedFiles(store: SpendStore, targets: Target[], unread: Unread): Target[] {
    const live = new Set(targets.map((target) => target.path));
    const newPaths = new Map(targets.map((target) => [identityOf(target), target.path]));
    const hidden = new Set<string>();
    for (const { path, kind, sessionId } of store.transcriptFiles()) {
      if (live.has(path)) continue;
      const identity = transcriptIdentity(kind, path, sessionId);
      if (isBehind(path, unread)) {
        hidden.add(identity);
        continue;
      }
      const newPath = newPaths.get(identity);
      if (!newPath) continue;
      if (store.file(newPath)) store.forget(path);
      else store.move(path, newPath);
    }
    return targets.filter((target) => !hidden.has(identityOf(target)) || store.file(target.path));
  }

  // The store has one connection, so only one transaction can be open at a time.
  private locked<T>(work: () => Promise<T>): Promise<T> {
    const run = this.lock.then(work);
    this.lock = run.then(() => undefined, () => undefined);
    return run;
  }

  private read(store: SpendStore, target: Target): Promise<FileRead> {
    return this.locked(() => this.readFile(store, target));
  }

  private async readFile(store: SpendStore, { path, kind, sessionId }: Target): Promise<FileRead> {
    const info = await stat(path).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (!info) return NOTHING_READ;
    let state = store.file(path);
    // Only Paseo's agents tell this in a folder that both use, so a check without their records takes it as Pi's.
    if (state?.kind === "pi" && kind === "omp") store.turnOutToBeOmp(path);
    if (state && state.size === info.size && state.mtimeMs === info.mtimeMs) return NOTHING_READ;
    if (state && info.size < state.readBefore) {
      store.forget(path);
      state = null;
    }
    const current: FileState = state ?? {
      path,
      kind,
      sessionId: sessionId ?? sessionOf(path, kind),
      agent: await agentOf(path, kind),
      cwd: "",
      size: 0,
      mtimeMs: 0,
      offset: 0,
      // readPi keeps "vendor/model" here, so Pi starts with none.
      parser: { model: kind === "pi" || kind === "omp" ? "" : kind, lastTotal: 0 },
    };
    const startOffset = current.offset;
    let calls = 0;
    let copiesDropped = false;
    const forksCopyEntries = kind === "pi" || kind === "omp";
    const isCopy = this.copyFinder(store, path);
    let currentRecord: JsonObject = {};
    let isCodexFork = false;
    /** A Codex fork starts with its parent's turns, under their ids but with new times. */
    const isCodexCopy = (turnId: string | undefined, item: string): boolean => {
      if (kind !== "codex" || !turnId) return false;
      const isOriginal = store.isOriginal(kind, `${turnId}:${item}`, path);
      return !isOriginal && (isCodexFork || UNIQUE_ID.test(turnId));
    };
    const sink: TranscriptSink = {
      usage: (entry, messageId) => {
        if (forksCopyEntries && messageId !== null && store.hasEntryElsewhere(kind, messageId, entry.at, path)) return;
        if (isCodexCopy(current.parser.turn?.id, `total:${current.parser.lastTotal}`)) return;
        calls += 1;
        store.recordUsage(path, entry, messageId ?? `line:${current.offset}`);
      },
      call: (call) => {
        if (forksCopyEntries && store.hasCallElsewhere(kind, call.id, call.at, path)) return;
        if (isCodexCopy(current.parser.turn?.id, `call:${call.id}`)) return;
        store.recordCall(path, kind, call);
      },
      outcome: (outcome) => store.recordOutcome(path, outcome),
      turn: (turn) => {
        const replyId = forksCopyEntries && typeof currentRecord.id === "string" ? currentRecord.id : null;
        if (replyId && store.hasEntryElsewhere(kind, replyId, timeOf(currentRecord.timestamp), path)) return;
        if (isCodexCopy(turn.id, "turn")) return;
        store.recordTurn(path, turn);
      },
      cwd: (cwd) => {
        if (!current.cwd) current.cwd = cwd;
      },
      compaction: (at, trigger, preTokens) => store.recordCompaction(path, at, trigger, preTokens),
    };
    await store.transaction(async () => {
      for await (const { record, end } of completeLines(path, current.offset)) {
        current.offset = end;
        if (!record) continue;
        currentRecord = record;
        if (kind === "codex" && codexForkedFrom(record) !== null) isCodexFork = true;
        if (kind === "claude" && await isCopy(record)) {
          // An older version counted copies. They come first in the file, so nothing else is lost.
          if (startOffset === 0 && !copiesDropped) store.forget(path);
          copiesDropped = true;
          continue;
        }
        if (kind === "claude") readClaude(record, current.agent, current.parser, sink);
        else if (kind === "codex") readCodex(record, current.parser, sink);
        else readPi(record, current.agent, current.parser, sink);
      }
      store.saveFile({ ...current, size: info.size, mtimeMs: info.mtimeMs });
    });
    return { changed: true, bytes: current.offset - startOffset, calls };
  }

  /**
   * Paseo's rewind makes a new Claude transcript that starts with copies of the original's records. A copy
   * is a second count only if the original is counted: it is beside this file, or was read before it was deleted.
   */
  private copyFinder(store: SpendStore, path: string): (record: JsonObject) => Promise<boolean> {
    const counted = new Map<string, boolean>();
    return async (record) => {
      const original = claudeOriginal(record);
      if (original === null) return false;
      const known = counted.get(original)
        ?? (store.hasClaudeTranscript(original) || await exists(join(dirname(path), `${original}.jsonl`)));
      counted.set(original, known);
      return known;
    };
  }

  private priced(row: SessionUsage): Tokens {
    const cost = this.prices.cost(row.vendor, row.model, row.tokens, row.recordedCostUsd);
    return {
      input: row.tokens.input,
      output: row.tokens.output,
      cacheRead: row.tokens.cacheRead,
      cacheWrite: row.tokens.cacheWrite5m + row.tokens.cacheWrite1h,
      calls: row.calls,
      costUsd: cost ?? 0,
      unpricedCalls: cost === null ? row.calls : 0,
    };
  }

  private sum(usage: SessionUsage[]): Tokens {
    const total = emptyTokens();
    for (const row of usage) addTokens(total, this.priced(row));
    return total;
  }

  private async agents(): Promise<AgentIndex> {
    if (this.agentIndex && Date.now() - this.agentIndex.at < AGENT_INDEX_TTL_MS) return this.agentIndex.index;
    const records: unknown[] = [];
    const unread: Unread = new Map();
    const unparsed = new Set<string>();
    const files = await walk(join(this.paseoHome, "agents"), (path) => path.endsWith(".json"), unread);
    for (const path of files) {
      try {
        records.push(JSON.parse(await readFile(path, "utf8")));
      } catch (error) {
        if (error instanceof SyntaxError) unparsed.add(path);
        // Paseo can be writing the record now. One that is still broken at the next read is not being written.
        if (error instanceof SyntaxError ? this.unparsed.has(path) : !isMissing(error)) unread.set(path, error);
      }
    }
    this.unparsed = unparsed;
    this.unreadRecords = unread;
    const index = indexAgents(records);
    this.agentIndex = { at: Date.now(), index };
    return index;
  }

  private async refreshSession(store: SpendStore, sessionId: string): Promise<void> {
    const known = store.sessionPaths(sessionId);
    const targets: Target[] = known.flatMap(({ path, kind }) => (kind === "opencode" || kind === "sidecar" ? [] : [{ path, kind }]));
    if (known.length === 0) {
      const root = claudeProjectsRoot(this.env, this.home);
      const projects = await readdir(root).catch(() => [] as string[]);
      for (const project of projects) {
        const main = join(root, project, `${sessionId}.jsonl`);
        if (await exists(main)) targets.push({ path: main, kind: "claude" });
        const subagents = join(root, project, sessionId, "subagents");
        for (const name of await readdir(subagents).catch(() => [] as string[])) {
          if (name.endsWith(".jsonl")) targets.push({ path: join(subagents, name), kind: "claude" });
        }
      }
    }
    // The scan reports a file that cannot be looked at; the pace is of what can be read.
    for (const target of targets) if (await exists(target.path)) await this.read(store, target);
    if (known.length > 0 && !known.some((entry) => entry.kind === "opencode")) return;
    try {
      await this.locked(() => this.openCode.refresh(store, sessionId));
    } catch (error) {
      console.error("[staff-level-paseo] cannot read OpenCode spend", error);
    }
  }

  async agentPace(agentId: string): Promise<AgentPace | null> {
    const { store, index } = await this.current();
    const agent = index.byId.get(agentId);
    if (!agent) return null;
    const descendants = descendantsOf(index, agentId);
    const own = agent.sessions;
    const tree = [...own, ...descendants.flatMap((entry) => entry.sessions)];
    for (const sessionId of tree) await this.refreshSession(store, sessionId);
    const total = (sessionIds: string[], sinceMs = 0): Tokens => this.sum(store.usageForSessions(sessionIds, sinceMs));
    const now = Date.now();
    return {
      own: total(own),
      tree: total(tree),
      descendants: descendants.length,
      burn: {
        m5: total(own, now - 5 * MINUTE_MS),
        m15: total(own, now - 15 * MINUTE_MS),
        m60: total(own, now - 60 * MINUTE_MS),
      },
      // No session has an empty id, so an agent between sessions gets an empty trend.
      context: store.contextTrend(agent.currentSession ?? "", CONTEXT_SAMPLE),
      recordedThrough: store.latestCall(own),
    };
  }

  private aggregate(store: SpendStore, days: number, { bySession, byId }: AgentIndex): SpendReport {
    const cutoff = periodStart(days);
    const cutoffDay = cutoff > 0 ? new Date(cutoff).toISOString().slice(0, 10) : "";
    const totals = emptyTokens();
    const byProvider = new Map<string, ProviderRow>();
    const byModel = new Map<string, Tokens>();
    const bySkill = new Map<string, Tokens>();
    const bySubagent = new Map<string, Tokens>();
    const byMode = new Map<string, Tokens>();
    const byProject = new Map<string, Tokens>();
    const tally = new UseTally<Use["kind"]>();
    const turnTimes: number[] = [];
    const activity = { toolCalls: 0, failedCalls: 0, turns: 0 };
    const byAgent = new Map<string, AgentTotals>();
    const totalsFor = (sessionId: string, kind: TranscriptKind): AgentTotals => {
      // Without a session of its own, Paseo's record of a turn is filed under the agent.
      const agent = bySession.get(sessionId) ?? byId.get(sessionId) ?? {
        id: `unattributed:${kind}`,
        title: "Sessions with no Paseo agent",
        provider: kind,
      };
      const existing = byAgent.get(agent.id);
      if (existing) return existing;
      const created: AgentTotals = {
        agent,
        tokens: emptyTokens(),
        models: new Map<string, number>(),
        skills: new Map<string, number>(),
        tools: new Map<string, number>(),
        turns: 0,
        turnMs: null,
        toolCalls: 0,
        failedCalls: 0,
      };
      byAgent.set(agent.id, created);
      return created;
    };

    for (const row of store.usageAfter(cutoff)) {
      const entry = totalsFor(row.sessionId, row.kind);
      const tokens = this.priced(row);
      addTokens(totals, tokens);
      const provider = accountOf(row.kind, row.vendor);
      const inPaseo = bySession.has(row.sessionId);
      const providerRow = byProvider.get(`${inPaseo}:${provider}`) ?? { provider, inPaseo, tokens: emptyTokens() };
      byProvider.set(`${inPaseo}:${provider}`, providerRow);
      addTokens(providerRow.tokens, tokens);
      addTo(byModel, row.model, tokens);
      addTo(bySkill, row.skill, tokens);
      addTo(bySubagent, row.agent, tokens);
      addTo(byMode, inPaseo ? (isLiteTitle(entry.agent.title) ? "lite agents" : "normal agents") : "no Paseo agent", tokens);
      addTo(byProject, projectOf(row.cwd), tokens);
      addTokens(entry.tokens, tokens);
      bump(entry.models, row.model, fresh(tokens));
      if (row.skill !== NO_SKILL) bump(entry.skills, row.skill, fresh(tokens));
    }
    for (const use of store.uses(cutoff)) {
      const entry = totalsFor(use.sessionId, use.transcript);
      const name = use.kind === "subagent" && use.model ? `${use.name} · ${use.model}` : use.name;
      tally.add(use.kind, name, use, entry.agent.id);
      if (use.kind !== "tool") continue;
      bump(entry.tools, use.name, 1);
      for (const total of [entry, activity]) {
        total.toolCalls += 1;
        if (use.failed) total.failedCalls += 1;
      }
    }
    for (const turn of store.turnsAfter(cutoff)) {
      const entry = totalsFor(turn.sessionId, turn.transcript);
      entry.turns += 1;
      // Without a transcript there are no model calls, which name the model of the other sessions.
      if (turn.transcript === "sidecar" && turn.model) bump(entry.models, turn.model, 0);
      activity.turns += 1;
      if (turn.durationMs === null) continue;
      entry.turnMs = (entry.turnMs ?? 0) + turn.durationMs;
      turnTimes.push(turn.durationMs);
    }

    const agentRows: AgentRow[] = [...byAgent.values()]
      .filter((entry) => entry.tokens.calls > 0 || entry.turns > 0)
      .sort((a, b) => fresh(b.tokens) - fresh(a.tokens))
      .slice(0, TOP_AGENTS)
      .map((entry) => ({
        id: entry.agent.id,
        title: entry.agent.title,
        provider: entry.agent.provider,
        tokens: entry.tokens,
        models: top(entry.models, TOP_LABELS),
        skills: top(entry.skills, TOP_LABELS),
        tools: top(entry.tools, TOP_LABELS),
        turns: entry.turns,
        turnMs: entry.turnMs,
        toolCalls: entry.toolCalls,
        failedCalls: entry.failedCalls,
      }));
    const scanning = this.scanning !== null || !this.fullScanDone;
    return {
      status: scanning ? "scanning" : "ready",
      scannedFiles: scanning ? this.scannedFiles : store.fileCount(),
      totalFiles: scanning ? this.totalFiles : store.fileCount(),
      generatedAt: new Date().toISOString(),
      lastCheck: this.lastCheck,
      problem: this.failure(),
      pacingSince: store.firstEventDay(),
      pacing: store.pacingByDay(cutoffDay || new Date(Date.now() - PACING_ALL_DAYS * 86_400_000).toISOString().slice(0, 10)).map((row) => ({
        day: row.day,
        limitStops: row.events.limit_stop ?? 0,
        guardPauses: row.events.guard_pause ?? 0,
        resumes: row.events.resume ?? 0,
        agentCompactions: row.events.agent_compact ?? 0,
        agentHandoffs: row.events.agent_handoff ?? 0,
        autoHandoffs: row.events.auto_handoff ?? 0,
        routed: row.events.route ?? 0,
        autoCompactions: row.autoCompactions,
        manualCompactions: row.manualCompactions,
        heartbeats: row.heartbeats,
        calls: row.calls,
        tokensPerCall: row.calls > 0 ? row.tokens / row.calls : null,
      })),
      pricesFetchedAt: this.prices.fetchedAt(),
      totals,
      byProvider: [...byProvider.values()].sort((a, b) => fresh(b.tokens) - fresh(a.tokens)),
      byModel: rows(byModel),
      bySkill: rows(bySkill),
      bySubagent: rows(bySubagent),
      byMode: rows(byMode),
      byProject: rows(byProject),
      activity: {
        ...activity,
        turnMs: turnTimes.length > 0 ? turnTimes.reduce((sum, ms) => sum + ms, 0) : null,
        medianTurnMs: median(turnTimes),
      },
      byTool: toolRows(tally.list("tool")),
      byBashCommand: toolRows(tally.list("command")),
      commandLines: toolRows(tally.list("line")),
      skillCalls: toolRows(tally.list("skill")),
      subagentCalls: toolRows(tally.list("subagent")),
      agents: agentRows,
    };
  }
}
