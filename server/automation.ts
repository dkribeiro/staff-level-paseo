import type { PaseoAgent } from "@getpaseo/client";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import {
  automationConfigSchema,
  defaultAutomationConfig,
  providerOn,
  type AutomationConfig,
  type AutomationSnapshot,
  type StoppedAgent,
} from "../shared/automation.ts";
import type { UsageProvider, UsageSnapshot } from "../shared/usage.ts";
import { outcomeUnknown, refusedWhileRunning, type GuardDaemon, type SwitchTarget } from "./daemon.ts";
import { deliveryFor, earlyPause, exhaustedReset, planResume, recovered } from "./guard-rules.ts";
import type { GuardState, StateFile, WaitingAgent } from "./guard-state.ts";
import {
  handoffMode,
  handoffText,
  headroomKnown,
  noModeRefusal,
  parseTarget,
  refuseHandoff,
  targetReport,
} from "./handoff.ts";
import { isLimitStop, limitResetAt, type TimelineItem } from "./limit-stop.ts";
import { hasResumePrompt, hasWorkMessage, isExplicitManualResume, PAUSE_PREFIX, RESUME_PROMPT, RETRY_PROMPT } from "./pause-state.ts";

const TICK_INTERVAL_MS = 3 * 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const IDLE_WAIT_MS = 5_000;
const IDLE_POLL_MS = 500;
const DECISION_HISTORY = 50;
const DECISIONS_SHOWN = 20;
const HANDOFF_HISTORY = 20;

const COMPACT_SENT = "compact sent";
const STOPPED_REQUEST = "Not queued: the turn was stopped.";
const STANDING_BACK = "Not queued: the plugin usage-limits, the old version of Staff Level Paseo, is on, so this version does not compact or hand off agents. Keep working.";

export type PacingEventKind = "guard_pause" | "limit_stop" | "resume" | "agent_compact" | "agent_handoff" | "auto_handoff";
export type RecordEvent = (kind: PacingEventKind, agentId: string | null, provider: string | null, detail: string) => void;

export interface AutomationDeps {
  daemon: GuardDaemon;
  state: StateFile;
  recordEvent: RecordEvent;
  notify(agentId: string, title: string, body: string): Promise<void>;
  /** Whether the guard must leave every agent alone now. */
  standBack?: () => Promise<boolean>;
  /** What the plugin's other services cannot do now, shown with the guard's own last error. */
  serviceFailures?: () => string[];
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}

export interface HandoffInput {
  provider: string;
  note: string;
  effort?: string;
}

interface CompactRequest {
  kind: "compact";
  focus: string;
}

/** Where an agent goes. Its mode there is chosen at the move, from the mode it has then. */
type Destination = Omit<SwitchTarget, "modeId">;

/** The mode to pass for an agent as it is now, or why it must not move. */
type ModeRule = (agent: PaseoAgent) => { modeId?: string } | { refusal: string };

interface HandoffRequest {
  kind: "handoff";
  note: string;
  from: string;
  cwd: string;
  target: Destination;
}

type EarlyPause = NonNullable<ReturnType<typeof earlyPause>>;

interface Move {
  agentId: string;
  from: string;
  cwd: string;
  target: Destination;
  text: string;
  /** Checked right before the switch: another path may have settled the agent meanwhile. */
  wanted(): boolean;
  /** Wait a few seconds for an agent that is still running, instead of leaving it for later. */
  patient: boolean;
}

type MoveResult =
  | { status: "later" | "gone" }
  /** `startError` is set when the agent moved but its first turn there did not start. */
  | { status: "switched"; startError: string | null }
  | { status: "failed"; error: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function iso(time: number): string {
  return new Date(time).toISOString();
}

function isBusy(agent: PaseoAgent): boolean {
  return agent.status === "running" || agent.status === "initializing";
}

function matchesTurn(entry: WaitingAgent, turnId: string | null): boolean {
  return entry.turnId === undefined || entry.turnId === null || turnId === null || entry.turnId === turnId;
}

/** Whether the entry waits for a reset, and not only for the next try. */
function resetWasKnown({ reason, resetKnown }: WaitingAgent): boolean {
  return reason === "early" || resetKnown === true;
}

/** Whether the turn that ended shows that the agent needs no resume message any more. */
function isBackAtWork(entry: WaitingAgent, outcome: PluginTurnOutcome, timeline: readonly TimelineItem[]): boolean {
  if (isExplicitManualResume(timeline)) return true;
  if (outcome.kind !== "completed") return false;
  return hasResumePrompt(timeline) || (entry.reason === "limit" && hasWorkMessage(timeline));
}

function pausePrompt({ window }: EarlyPause, thresholdPct: number): string {
  return `${PAUSE_PREFIX} You reached the configured ${thresholdPct}% threshold (${window.label} ${Math.round(window.usedPct ?? 0)}%). Pause now.`;
}

function destination(target: { provider: string; model: string }, effort: string): Destination {
  return { ...target, ...(effort ? { effort } : {}) };
}

/**
 * Pauses agents near a usage limit, tracks the ones a limit stopped, resumes them after the reset,
 * and hands agents to another provider.
 *
 * Turn hooks run while a tick or another hook is awaiting. Waiting entries are therefore never
 * changed in place: a path that awaited compares the entry it holds with the current one first.
 */
export class UsageAutomation {
  private readonly daemon: GuardDaemon;
  private readonly state: StateFile;
  private readonly recordEvent: RecordEvent;
  private readonly notify: AutomationDeps["notify"];
  private readonly standBack: () => Promise<boolean>;
  private readonly serviceFailures: () => string[];
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;

  private config: AutomationConfig = defaultAutomationConfig;
  private readonly waiting = new Map<string, WaitingAgent>();
  private lastResumes: GuardState["lastResumes"] = {};
  private handoffs: GuardState["handoffs"] = [];
  private decisions: GuardState["decisions"] = [];

  /** What agents asked for, to run when their turn ends. */
  private readonly requests = new Map<string, CompactRequest | HandoffRequest>();
  /** How often each agent's turn was stopped, so that a request still being checked sees it. */
  private readonly stops = new Map<string, number>();
  /** Agents being resumed, compacted or handed off right now, which no other path may message. */
  private readonly claimed = new Set<string>();

  private startPromise: Promise<void> | null = null;
  private tickPromise: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private lastCheckAt: number | null = null;
  private lastError: string | null = null;

  constructor({ daemon, state, recordEvent, notify, standBack, serviceFailures, now, sleep }: AutomationDeps) {
    this.daemon = daemon;
    this.state = state;
    this.recordEvent = recordEvent;
    this.notify = notify;
    this.standBack = standBack ?? (async () => false);
    this.serviceFailures = serviceFailures ?? (() => []);
    this.now = now ?? Date.now;
    this.sleep = sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  }

  /** Resolves once the saved state is loaded; the first tick runs on its own. */
  start(): Promise<void> {
    this.startPromise ??= this.initialize();
    return this.startPromise;
  }

  private async initialize(): Promise<void> {
    const saved = await this.state.load();
    this.config = saved.config;
    for (const entry of saved.waiting) this.waiting.set(entry.agentId, entry);
    this.lastResumes = saved.lastResumes;
    this.handoffs = saved.handoffs;
    this.decisions = saved.decisions;
    if (this.stopped) return;
    this.timer = setInterval(() => void this.tick(), TICK_INTERVAL_MS);
    void this.tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.startPromise) {
      await this.startPromise;
      if (this.timer) clearInterval(this.timer);
      // A tick that waits for a connection ends only when the client closes.
      if (!this.daemon.connected()) await this.daemon.close();
      await this.tickPromise;
      await this.save();
    }
    await this.daemon.close();
  }

  tick(): Promise<void> {
    this.tickPromise ??= this.runTick().finally(() => {
      this.tickPromise = null;
    });
    return this.tickPromise;
  }

  private async runTick(): Promise<void> {
    await this.start();
    if (this.stopped || await this.standBack()) return;
    this.lastError = null;
    this.forgetOldResumes();
    try {
      await this.daemon.connect();
      for (const entry of [...this.waiting.values()]) await this.agentBehind(entry);
      await this.runKeptHandoffs();
      if (this.config.enabled) await this.resumeWaiting();
      for (const agentId of [...this.waiting.keys()]) await this.handOffAutomatically(agentId, false);
      if (this.config.enabled) await this.pauseRunning();
    } catch (error) {
      this.fail("check failed", error);
    }
    this.lastCheckAt = this.now();
    await this.save();
  }

  // What the settings screen, the agent tools and the pacing signals read

  async snapshot(): Promise<AutomationSnapshot> {
    const waitingAgents = await this.stoppedAgents();
    const { blocked } = this.state;
    const guardError = blocked === null
      ? this.lastError
      : `The saved settings and waiting agents could not be read. Saving any setting replaces the file. ${blocked}`;
    return {
      config: this.config,
      status: {
        connected: this.daemon.connected(),
        lastCheckAt: this.lastCheckAt === null ? null : iso(this.lastCheckAt),
        nextCheckAt: this.lastCheckAt === null ? null : iso(this.lastCheckAt + TICK_INTERVAL_MS),
        waitingAgents,
        handoffs: this.handoffs,
        decisions: this.decisions.slice(0, DECISIONS_SHOWN),
        lastError: [guardError, ...this.serviceFailures()].filter((error) => error !== null).join("\n") || null,
      },
    };
  }

  /** The waiting agents that do not run now, by Paseo's own status. */
  async stoppedAgents(): Promise<StoppedAgent[]> {
    const entries = [...this.waiting.values()];
    const agents = await Promise.all(entries.map((entry) => this.readForStatus(entry.agentId)));
    return entries.flatMap((entry, index) => {
      const agent = agents[index];
      const stopped = agent ? !isBusy(agent) : entry.phase === "paused";
      if (!stopped) return [];
      const resumes = this.config.enabled && providerOn(this.config, entry.provider);
      return [{
        agentId: entry.agentId,
        title: agent?.title ?? null,
        resumeAfter: resumes ? entry.resumeAfter ?? null : null,
      }];
    });
  }

  /** Null when Paseo cannot say; showing the status must neither wait for a connection nor report an error. */
  private async readForStatus(agentId: string): Promise<PaseoAgent | null> {
    if (!this.daemon.connected()) return null;
    return this.daemon.agent(agentId).catch(() => null);
  }

  async saveConfig(config: AutomationConfig): Promise<AutomationSnapshot> {
    await this.start();
    this.config = automationConfigSchema.parse(config);
    await this.state.replace(this.currentState());
    await this.tick();
    return this.snapshot();
  }

  pacingEnabled(): boolean {
    return this.config.pacing.enabled;
  }

  liteConfig(): AutomationConfig["lite"] {
    return this.config.lite;
  }

  async usage(): Promise<UsageSnapshot> {
    await this.ready();
    return this.daemon.hostUsage();
  }

  /** The quota this agent spends; empty when Paseo has no reading for it now. */
  async ownUsage(agentId: string): Promise<UsageProvider[]> {
    await this.ready();
    return (await this.daemon.agentUsage(agentId)) ?? [];
  }

  /** The providers of the running agents that spend each report's quota, by report id. */
  async usedBy(): Promise<Record<string, string[]>> {
    const agents = await this.running();
    const readings = await Promise.all(agents.map((agent) => this.orElse(this.daemon.agentUsage(agent.id), null)));
    const users = new Map<string, Set<string>>();
    agents.forEach(({ provider }, index) => {
      for (const { id } of readings[index] ?? []) users.set(id, (users.get(id) ?? new Set()).add(provider));
    });
    return Object.fromEntries([...users].map(([id, providers]) => [id, [...providers]]));
  }

  async agent(agentId: string): Promise<PaseoAgent | null> {
    await this.ready();
    return this.daemon.agent(agentId);
  }

  async running(): Promise<PaseoAgent[]> {
    await this.ready();
    return this.daemon.runningAgents();
  }

  // What an agent asks for itself

  async requestCompact(agentId: string, focus: string, force: boolean): Promise<string> {
    const stops = this.stops.get(agentId);
    if (await this.standBack()) return STANDING_BACK;
    const agent = await this.agent(agentId);
    if (!agent) return "Not queued: Paseo does not know this agent.";
    // When the commands cannot be read now, the end of the turn decides.
    if (!(await this.orElse(this.canCompact(agent), true))) {
      return `Not queued: ${agent.provider} has no /compact command, so you cannot compact your context. Keep working.`;
    }
    const children = (await this.running()).filter(({ labels }) => labels["paseo.parent-agent-id"] === agentId);
    if (children.length > 0 && !force) {
      return `Not queued: ${children.length} of your subagents are still running, and compaction can drop what you need to supervise them. Compact after they end, or call again with force: true.`;
    }
    if (this.stops.get(agentId) !== stops) return STOPPED_REQUEST;
    this.requests.set(agentId, { kind: "compact", focus });
    return "Compaction queued. It runs when this turn ends, so end your turn at a checkpoint after you save anything the next steps need.";
  }

  async requestHandOff(agentId: string, { provider, note, effort }: HandoffInput): Promise<string> {
    const stops = this.stops.get(agentId);
    if (await this.standBack()) return STANDING_BACK;
    const agent = await this.agent(agentId);
    if (!agent) return "Not queued: Paseo does not know this agent.";
    const target = parseTarget(provider);
    const [own, host] = await Promise.all([this.orElse(this.daemon.agentUsage(agentId), null), this.hostUsageIfKnown()]);
    const refusal = await this.refusal(agent, target, own ?? [], host);
    if (!target || refusal !== null) return refusal ?? "Not queued.";
    const mode = (await this.modeRule(agent.provider, target.provider, agent.cwd))(agent);
    if ("refusal" in mode) {
      return `Not queued: ${mode.refusal} Choose a provider/model on another provider, or pause until your window resets.`;
    }
    if (this.stops.get(agentId) !== stops) return STOPPED_REQUEST;
    this.requests.set(agentId, {
      kind: "handoff",
      note,
      from: agent.provider,
      cwd: agent.cwd,
      target: destination(target, effort ?? ""),
    });
    const unknown = headroomKnown(target, host) ? "" : " The headroom there is unknown: Paseo has no reading for it now.";
    return `Handoff queued to ${target.provider}/${target.model}.${unknown} When this turn ends, you continue there yourself, as the same agent, with your history and this note. Commit your work and end your turn; do not continue after it.`;
  }

  // Turn hooks

  async onTurnStarted(agentId: string, turnId: string | null): Promise<void> {
    await this.start();
    const entry = this.waiting.get(agentId);
    if (entry?.phase !== "pause-requested" && entry?.phase !== "compact-requested") return;
    this.waiting.set(agentId, { ...entry, phase: entry.phase === "pause-requested" ? "pausing" : "compacting", turnId });
    await this.save();
  }

  async onTurnEnded(
    agentId: string,
    provider: string,
    turnId: string | null,
    outcome: PluginTurnOutcome,
    timeline: readonly TimelineItem[],
  ): Promise<void> {
    await this.start();
    if (this.stopped) return;
    if (outcome.kind === "canceled") await this.cancelRequest(agentId);
    // Without a connection each call below fails and is handled where it matters.
    await this.orElse(this.daemon.connect(), undefined);
    const ran = await this.runRequest(agentId);
    if (ran === "moved") return;
    if (providerOn(this.config, provider) && isLimitStop(outcome, timeline)) {
      await this.trackLimitStop(agentId, provider, outcome, timeline);
    } else {
      await this.advancePhase(agentId, turnId, outcome, timeline, ran === "compacted");
    }
  }

  private async advancePhase(
    agentId: string,
    turnId: string | null,
    outcome: PluginTurnOutcome,
    timeline: readonly TimelineItem[],
    compacted: boolean,
  ): Promise<void> {
    const entry = this.waiting.get(agentId);
    if (!entry || !matchesTurn(entry, turnId)) return;
    if (entry.phase === "pause-requested") return;
    if (entry.phase === "pausing") {
      const paused: WaitingAgent = { ...entry, phase: "paused", turnId: undefined };
      this.waiting.set(agentId, paused);
      await this.save();
      await this.handOffAutomatically(agentId, true);
      if (!compacted) await this.compactPaused(paused);
    } else if (isBackAtWork(entry, outcome, timeline)) {
      this.waiting.delete(agentId);
      await this.save();
      this.log(`${agentId} is back at work, so it no longer waits`);
    } else if (entry.phase !== "paused") {
      this.waiting.set(agentId, { ...entry, phase: "paused", turnId: undefined });
      await this.save();
    }
  }

  private async trackLimitStop(
    agentId: string,
    provider: string,
    outcome: PluginTurnOutcome,
    timeline: readonly TimelineItem[],
  ): Promise<void> {
    const agent = await this.orElse(this.daemon.agent(agentId), null);
    const model = agent?.model ?? null;
    const reports = await this.quotaReports({ id: agentId, provider, model });
    const now = this.now();
    const { resumeAfter, retries, resetKnown } = planResume({
      messageResetAt: limitResetAt(outcome, timeline, now),
      exhaustedResetAt: exhaustedReset(reports, model, now),
      lastResume: this.lastResumes[agentId] ?? null,
      now,
    });
    this.recordEvent("limit_stop", agentId, provider, resumeAfter ? `reset ${resumeAfter}` : "");
    if (resumeAfter === null) {
      this.waiting.delete(agentId);
      await this.save();
      this.log(`gave up resuming ${agentId} on ${provider}`);
      await this.tellUser(
        agentId,
        "Agent stopped by a usage limit",
        "Every retry hit the limit again and no reset time is known, so the usage guard stopped retrying. Resume the agent yourself when the quota is back.",
      );
      return;
    }
    const pausedAt = this.waiting.get(agentId)?.pausedAt ?? iso(now);
    this.waiting.set(agentId, { agentId, provider, reason: "limit", phase: "paused", pausedAt, resumeAfter, resetKnown, retries });
    await this.save();
    this.log(`limit stop tracked for ${agentId} on ${provider}`);
    await this.handOffAutomatically(agentId, true);
  }

  /** The agent's own quota. Paseo has none for an agent that is not loaded; then the host's report of that quota, if one can be told. */
  private async quotaReports({ id, provider, model }: Pick<PaseoAgent, "id" | "provider" | "model">): Promise<UsageProvider[]> {
    const own = await this.orElse(this.daemon.agentUsage(id), null);
    if (own?.length) return own;
    const report = targetReport({ provider, model: model ?? "" }, await this.hostUsageIfKnown());
    return report ? [report] : [];
  }

  // Early pauses

  private async pauseRunning(): Promise<void> {
    for (const agent of await this.daemon.runningAgents()) {
      if (!providerOn(this.config, agent.provider) || this.inHand(agent.id)) continue;
      const own = await this.orElse(this.daemon.agentUsage(agent.id), null);
      const pause = earlyPause(own ?? [], agent.model, this.config, this.now());
      if (pause) await this.pauseEarly(agent, pause);
    }
  }

  private inHand(agentId: string): boolean {
    return this.waiting.has(agentId) || this.claimed.has(agentId);
  }

  private async pauseEarly(agent: PaseoAgent, pause: EarlyPause): Promise<void> {
    // The list this agent came from is older than the reads since: it may have moved or stopped.
    const current = await this.orElse(this.daemon.agent(agent.id), null);
    if (!current || current.archivedAt || current.provider !== agent.provider || current.status !== "running") return;
    if (this.inHand(agent.id)) return;
    const delivery = deliveryFor(agent.provider);
    const entry: WaitingAgent = {
      agentId: agent.id,
      provider: agent.provider,
      reason: "early",
      // A steered message joins the running turn, so no turn start will announce it.
      phase: delivery === "steer" ? "pausing" : "pause-requested",
      reportId: pause.reportId,
      windowId: pause.window.id,
      pausedAt: iso(this.now()),
      resumeAfter: pause.resumeAfter,
      retries: 0,
    };
    this.waiting.set(agent.id, entry);
    try {
      // Saved while it is sent: a turn cannot end between the two and look like the pause.
      await Promise.all([this.save(), this.daemon.send(agent.id, pausePrompt(pause, this.config.thresholdPct), delivery)]);
      this.recordEvent("guard_pause", agent.id, agent.provider, "pause");
      this.log(`pause prompt sent to ${agent.id} on ${agent.provider}`);
    } catch (error) {
      this.fail(`cannot pause ${agent.id}`, error);
      // Kept when the message may have arrived: a needless resume is better than an agent left paused.
      // An entry that a turn hook already advanced shows that it did.
      if (!outcomeUnknown(error) && this.waiting.get(agent.id) === entry) this.waiting.delete(agent.id);
      await this.save();
    }
  }

  /** Compacts an agent whose pause turn just ended, when the settings ask for it. */
  private async compactPaused(entry: WaitingAgent): Promise<void> {
    const { agentId, provider } = entry;
    if (!this.config.compactAfterPause || this.stopped) return;
    if (this.waiting.get(agentId) !== entry || this.claimed.has(agentId)) return;
    // It leaves for another provider as soon as it is idle.
    if (this.requests.get(agentId)?.kind === "handoff") return;
    const requested: WaitingAgent = { ...entry, phase: "compact-requested" };
    // Held until the command is sent, so that a due resume cannot overtake it.
    this.claimed.add(agentId);
    try {
      if (!(await this.canCompact({ id: agentId, provider }))) return;
      // Read last: the agent may have moved, or its wait may have ended, since the pause.
      if (!(await this.agentBehind(entry))) return;
      this.waiting.set(agentId, requested);
      await Promise.all([this.save(), this.daemon.send(agentId, "/compact", "queue")]);
      this.log(`compaction sent to ${agentId} on ${provider}`);
    } catch (error) {
      this.fail(`cannot compact ${agentId}`, error);
      if (this.waiting.get(agentId) === requested) this.waiting.set(agentId, entry);
      await this.save();
    } finally {
      this.claimed.delete(agentId);
    }
  }

  // Resuming

  private async resumeWaiting(): Promise<void> {
    const early = [...this.waiting.values()].some((entry) => entry.reason === "early");
    const host = early ? await this.orElse(this.daemon.hostUsage(), null) : null;
    for (const agentId of [...this.waiting.keys()]) {
      const entry = this.waiting.get(agentId);
      if (!entry || !providerOn(this.config, entry.provider)) continue;
      const resumeAt = Date.parse(entry.resumeAfter ?? "");
      if (Number.isNaN(resumeAt)) {
        this.waiting.set(agentId, { ...entry, resumeAfter: iso(this.now() + HOUR_MS) });
        continue;
      }
      const due = resumeAt <= this.now();
      const reports = host?.providers.filter((report) => entry.reason === "early" && report.id === entry.reportId) ?? [];
      if (!due && reports.length === 0) continue;
      if (entry.phase === "compact-requested") {
        // Its compaction may be about to start. By the next check the agent is busy with it, or idle and paused.
        if (!this.claimed.has(agentId)) this.waiting.set(agentId, { ...entry, phase: "paused" });
        continue;
      }
      let agent = await this.agentBehind(entry);
      if (agent && !isBusy(agent) && due) {
        // Each agent's own: two agents of one provider can have different logins.
        if (this.waitsForReset(entry, agent.model, await this.quotaReports(agent))) continue;
        // Read again: it may have been put back to work meanwhile.
        agent = await this.agentBehind(entry);
      }
      if (agent && !isBusy(agent) && (due || recovered(reports, entry.windowId, agent.model, this.config, this.now()))) await this.resume(entry);
    }
  }

  /** Puts a due resume off when the usage shows a window that is used up, or would pause the agent at once. */
  private waitsForReset(entry: WaitingAgent, model: string | null, reports: readonly UsageProvider[]): boolean {
    // An old reading is better than nothing for a blind try, but does not outweigh a known reset.
    const usable = resetWasKnown(entry) ? reports.filter(({ status }) => status === "available") : reports;
    const usedUp = exhaustedReset(usable, model, this.now());
    // It takes current readings only, and no reset that is past or close, so this wait ends.
    const pause = earlyPause(reports, model, this.config, this.now());
    // ISO times, so the later of the two sorts last.
    const resumeAfter = [usedUp, pause?.resumeAfter].flatMap((time) => time ?? []).sort().at(-1);
    if (resumeAfter === undefined || this.waiting.get(entry.agentId) !== entry) return false;
    const cause = pause && entry.reason === "early" ? { reportId: pause.reportId, windowId: pause.window.id } : {};
    this.waiting.set(entry.agentId, { ...entry, ...cause, resumeAfter, resetKnown: true, retries: 0 });
    this.log(`${entry.agentId} waits for the reset at ${resumeAfter}`);
    return true;
  }

  private async resume(entry: WaitingAgent): Promise<void> {
    const { agentId, provider, retries } = entry;
    if (this.claimed.has(agentId)) return;
    this.claimed.add(agentId);
    // During the send, a turn hook can replace it (a new limit stop) or end it (the resumed turn completed).
    const resuming: WaitingAgent = { ...entry, phase: "paused", turnId: undefined };
    this.waiting.set(agentId, resuming);
    // Recorded first: the resumed turn can hit the limit again before the send returns.
    this.lastResumes[agentId] = { at: iso(this.now()), retries };
    try {
      await this.daemon.send(agentId, resetWasKnown(entry) ? RESUME_PROMPT : RETRY_PROMPT, "queue");
      if (this.waiting.get(agentId) === resuming) this.waiting.delete(agentId);
      this.recordEvent("resume", agentId, provider, "");
      this.log(`resume prompt sent to ${agentId} on ${provider}`);
    } catch (error) {
      this.fail(`cannot resume ${agentId}`, error);
    } finally {
      this.claimed.delete(agentId);
    }
    await this.save();
  }

  private forgetOldResumes(): void {
    this.lastResumes = Object.fromEntries(
      Object.entries(this.lastResumes).filter(([, { at }]) => this.now() - Date.parse(at) <= DAY_MS),
    );
  }

  /**
   * The agent of a waiting entry. Null when it cannot be read or the entry changed meanwhile, and
   * when the agent is archived, gone or on another provider, which also ends its waiting.
   */
  private async agentBehind(entry: WaitingAgent): Promise<PaseoAgent | null> {
    let agent: PaseoAgent | null;
    try {
      agent = await this.daemon.agent(entry.agentId);
    } catch (error) {
      this.fail(`cannot read ${entry.agentId}`, error);
      return null;
    }
    if (this.waiting.get(entry.agentId) !== entry) return null;
    if (agent && !agent.archivedAt && agent.provider === entry.provider) return agent;
    this.waiting.delete(entry.agentId);
    await this.save();
    this.log(`${entry.agentId} is archived, gone or on another provider, so it no longer waits`);
    return null;
  }

  // Requests and handoffs

  /** The user stopped the turn, so what the agent queued in it must not happen. */
  private async cancelRequest(agentId: string): Promise<void> {
    this.stops.set(agentId, (this.stops.get(agentId) ?? 0) + 1);
    const request = this.requests.get(agentId);
    if (!request) return;
    this.requests.delete(agentId);
    const reason = request.kind === "handoff" ? request.note : request.focus;
    await this.recordDecision(agentId, request.kind, reason, "canceled: the turn was stopped");
  }

  /** Runs what the agent asked for. "moved" means that it now continues on another provider. */
  private async runRequest(agentId: string): Promise<"moved" | "compacted" | null> {
    const request = this.requests.get(agentId);
    if (!request) return null;
    if (request.kind === "handoff") return (await this.runHandoffRequest(agentId, request, true)) ? "moved" : null;
    this.requests.delete(agentId);
    const outcome = await this.compact(agentId, request.focus);
    await this.recordDecision(agentId, "compact", request.focus, outcome);
    this.recordEvent("agent_compact", agentId, null, `${outcome}: ${request.focus.slice(0, 200)}`);
    return outcome === COMPACT_SENT ? "compacted" : null;
  }

  private async canCompact({ id, provider }: Pick<PaseoAgent, "id" | "provider">): Promise<boolean> {
    // Codex compacts natively but does not always list the command.
    return provider === "codex" || (await this.daemon.commands(id)).includes("compact");
  }

  private async compact(agentId: string, focus: string): Promise<string> {
    try {
      const agent = await this.daemon.agent(agentId);
      if (!agent) return "the agent is gone";
      if (!(await this.canCompact(agent))) return "provider has no /compact command";
      await this.daemon.send(agentId, `/compact ${focus}`.trim(), "queue");
      return COMPACT_SENT;
    } catch (error) {
      this.fail(`cannot compact ${agentId}`, error);
      return `failed: ${errorMessage(error)}`;
    }
  }

  private async runKeptHandoffs(): Promise<void> {
    for (const [agentId, request] of [...this.requests]) {
      if (request.kind === "handoff") await this.runHandoffRequest(agentId, request, false);
    }
  }

  private async runHandoffRequest(agentId: string, request: HandoffRequest, patient: boolean): Promise<boolean> {
    const { from, cwd, target, note } = request;
    const wanted = () => this.requests.get(agentId) === request;
    const result = await this.move({ agentId, from, cwd, target, text: handoffText(note), wanted, patient });
    // Still running, or replaced by a newer request: that one stays for the next tick or turn end.
    if (result.status === "later" || (result.status === "gone" && !wanted())) return false;
    if (wanted()) this.requests.delete(agentId);
    if (result.status === "switched") {
      const { startError } = result;
      const problem = startError === null ? "" : `, but its first turn there did not start: ${startError}`;
      await this.recordDecision(agentId, "handoff", note, `handed off to ${target.provider}/${target.model}${problem}`);
      this.recordEvent("agent_handoff", agentId, from, note.slice(0, 200));
      return true;
    }
    const outcome = result.status === "failed" ? `failed: ${result.error}` : `the agent is archived or no longer on ${from}`;
    await this.recordDecision(agentId, "handoff", note, outcome);
    if (result.status === "failed") {
      // The agent ended its turn for this handoff, so nothing else would continue its work.
      await this.tellUser(agentId, "Handoff failed", `The agent could not continue on ${target.provider}/${target.model}: ${result.error}`);
    }
    return false;
  }

  private async handOffAutomatically(agentId: string, patient: boolean): Promise<void> {
    const { handOffStopped, continueOn, effort } = this.config.handoff;
    const target = handOffStopped ? parseTarget(continueOn) : null;
    const entry = this.waiting.get(agentId);
    if (!target || entry?.phase !== "paused" || !providerOn(this.config, entry.provider)) return;
    // The agent chose its own target, and that handoff is still to come.
    if (this.requests.get(agentId)?.kind === "handoff") return;
    const agent = await this.agentBehind(entry);
    if (!agent) return;
    try {
      // An agent that already stopped needs no check that its quota is running out.
      if (await this.refusal(agent, target, [], await this.hostUsageIfKnown()) !== null) return;
    } catch (error) {
      this.fail(`cannot hand off ${agentId}`, error);
      return;
    }
    const result = await this.move({
      agentId,
      from: entry.provider,
      cwd: agent.cwd,
      target: destination(target, effort),
      text: handoffText(null),
      wanted: () => this.waiting.get(agentId) === entry,
      patient,
    });
    if (result.status === "switched") this.recordEvent("auto_handoff", agentId, entry.provider, "");
  }

  private async refusal(
    agent: PaseoAgent,
    target: { provider: string; model: string } | null,
    own: readonly UsageProvider[],
    host: UsageSnapshot,
  ): Promise<string | null> {
    const usable = (await this.daemon.providers()).filter((provider) => provider.usable).map(({ id }) => id);
    const from = { provider: agent.provider, model: agent.model };
    return refuseHandoff({ from, target, usable, own, host, thresholdPct: this.config.thresholdPct, now: this.now() });
  }

  /**
   * Reads what the choice needs, so that it can then be made from the agent's mode at that moment.
   * The Mode that the user set for the target is used as it is.
   */
  private async modeRule(from: string, to: string, cwd: string): Promise<ModeRule> {
    const { continueOn, mode } = this.config.handoff;
    if (mode && parseTarget(continueOn)?.provider === to) return () => ({ modeId: mode });
    const reads = await Promise.allSettled([this.daemon.modes(from, cwd), this.daemon.modes(to, cwd)]);
    const [sourceModes, targetModes] = reads.map((read) => read.status === "fulfilled" ? read.value : []);
    const failed = reads.find((read) => read.status === "rejected");
    if (failed) this.fail(`cannot read the permission modes of ${from} and ${to}`, failed.reason);
    return (agent) => {
      const choice = handoffMode({ agent, sourceModes, targetModes });
      // No mode to pass: the agent is known to run unattended, which a missing list cannot change.
      if (failed && (!choice || choice.modeId)) {
        return { refusal: `the permission modes of ${from} and ${to} could not be read (${errorMessage(failed.reason)}).` };
      }
      return choice ?? { refusal: noModeRefusal(to, targetModes) };
    };
  }

  /** Paseo refuses the switch while the agent runs, and a turn-end hook can arrive just before it is idle. */
  private async move(move: Move): Promise<MoveResult> {
    if (this.claimed.has(move.agentId)) return { status: "later" };
    this.claimed.add(move.agentId);
    try {
      for (let waited = 0; ; waited += IDLE_POLL_MS) {
        const result = await this.tryMove(move);
        if (result.status !== "later" || !move.patient || waited >= IDLE_WAIT_MS || this.stopped) return result;
        await this.sleep(IDLE_POLL_MS);
      }
    } finally {
      this.claimed.delete(move.agentId);
    }
  }

  private async tryMove(move: Move): Promise<MoveResult> {
    const { agentId, from, cwd, target, text, wanted } = move;
    // Read before the agent, so that no other wait lies between reading its mode and the switch.
    const modeRule = await this.modeRule(from, target.provider, cwd);
    let agent: PaseoAgent | null;
    try {
      agent = await this.daemon.agent(agentId);
    } catch (error) {
      this.fail(`cannot read ${agentId}`, error);
      return { status: "later" };
    }
    if (!wanted() || !agent || agent.archivedAt || agent.provider !== from) return { status: "gone" };
    if (isBusy(agent)) return { status: "later" };
    const mode = modeRule(agent);
    if ("refusal" in mode) return { status: "failed", error: mode.refusal };
    try {
      await this.daemon.switchProvider(agentId, { ...target, ...mode }, text);
    } catch (error) {
      if (refusedWhileRunning(error)) return { status: "later" };
      return this.settleFailedSwitch(move, error);
    }
    await this.recordMove(move);
    return { status: "switched", startError: null };
  }

  /** Paseo can move the agent and then fail to start its first turn there; it stays on the target. */
  private async settleFailedSwitch(move: Move, error: unknown): Promise<MoveResult> {
    const { agentId, target } = move;
    const agent = await this.orElse(this.daemon.agent(agentId), null);
    this.fail(`handoff of ${agentId} failed`, error);
    const message = errorMessage(error);
    if (agent?.provider !== target.provider) return { status: "failed", error: message };
    await this.recordMove(move);
    // Only the answer was lost: the agent is already working there.
    if (isBusy(agent)) return { status: "switched", startError: null };
    await this.tellUser(
      agentId,
      "Handed-off agent has not started",
      `The agent is now on ${target.provider}/${target.model}, but it has not started there: ${message}. Send it a message to continue.`,
    );
    return { status: "switched", startError: message };
  }

  private async recordMove({ agentId, from, target }: Move): Promise<void> {
    // An entry on the new provider is a limit stop there, reported before the switch returned.
    if (this.waiting.get(agentId)?.provider === from) this.waiting.delete(agentId);
    this.handoffs = [
      { fromAgentId: agentId, toAgentId: agentId, fromProvider: from, toProvider: target.provider, at: iso(this.now()) },
      ...this.handoffs,
    ].slice(0, HANDOFF_HISTORY);
    await this.save();
    this.log(`${agentId} handed off from ${from} to ${target.provider}`);
  }

  // Shared plumbing

  private async ready(): Promise<void> {
    await this.start();
    if (this.stopped) throw new Error("The usage guard has stopped.");
    await this.daemon.connect();
  }

  /** The host's readings, or none when they cannot be read: a handoff may go to unknown headroom. */
  private hostUsageIfKnown(): Promise<UsageSnapshot> {
    return this.orElse(this.daemon.hostUsage(), { fetchedAt: iso(this.now()), providers: [] });
  }

  private async orElse<T>(call: Promise<T>, fallback: T): Promise<T> {
    try {
      return await call;
    } catch (error) {
      this.fail("daemon call failed", error);
      return fallback;
    }
  }

  private async recordDecision(agentId: string, kind: "compact" | "handoff", reason: string, outcome: string): Promise<void> {
    this.decisions = [
      { agentId, kind, reason: reason.slice(0, 500), outcome, at: iso(this.now()) },
      ...this.decisions,
    ].slice(0, DECISION_HISTORY);
    await this.save();
    this.log(`${agentId} ${kind}: ${outcome}`);
  }

  private async tellUser(agentId: string, title: string, body: string): Promise<void> {
    await this.orElse(this.notify(agentId, title, body), undefined);
  }

  private currentState(): GuardState {
    return {
      config: this.config,
      waiting: [...this.waiting.values()],
      lastResumes: this.lastResumes,
      handoffs: this.handoffs,
      decisions: this.decisions,
    };
  }

  /** A failed write is shown in the settings; it must not undo what was already sent to an agent. */
  private async save(): Promise<void> {
    try {
      await this.state.save(this.currentState());
    } catch (error) {
      this.fail("cannot save the guard's state", error);
    }
  }

  private fail(what: string, error: unknown): void {
    this.lastError = errorMessage(error);
    console.error(`[staff-level-paseo] ${what}: ${this.lastError}`);
  }

  private log(message: string): void {
    console.log(`[staff-level-paseo] ${message}`);
  }
}
