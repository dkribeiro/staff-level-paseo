import type { PaseoAgent } from "@getpaseo/client";
import { apiEquivalent, NOT_A_BILL } from "../shared/format.ts";
import { minutesToReset, minutesToRunOut, windowPace } from "../shared/pace.ts";
import type { Tokens } from "../shared/spend";
import type { UsageProvider, UsageWindow } from "../shared/usage";
import type { UsageAutomation } from "./automation";
import type { SpendScanner } from "./spend";

const STALE_MS = 10 * 60_000;
const SUBAGENT_LINES = 10;

function clock(value: string | number): string {
  const date = new Date(value);
  const sameDay = date.toDateString() === new Date().toDateString();
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return sameDay ? time : `${date.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}

function since(at: number): string {
  const minutes = Math.round((Date.now() - at) / 60_000);
  return minutes < 60 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m ago`;
}

function amount(value: number): string {
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
  return `${Math.round(value)}`;
}

function fresh(tokens: Tokens): number {
  return tokens.input + tokens.output + tokens.cacheWrite;
}

function windowLine(window: UsageWindow): string {
  const used = window.usedPct === null ? "unknown" : `${Math.round(window.usedPct)}% used`;
  const now = Date.now();
  const pace = windowPace(window, now);
  const runOut = minutesToRunOut(window, now);
  const parts = [`${window.label.toLowerCase()} ${used}`];
  if (pace.expectedPct !== null) parts.push(`even pace ${Math.round(pace.expectedPct)}%`);
  if (pace.runsOutAt) parts.push(`runs out ~${clock(pace.runsOutAt)}${runOut !== null ? ` (in ${runOut}m)` : ""}`);
  else if (pace.projectedPct !== null) parts.push(`forecast ${Math.round(pace.projectedPct)}% at reset`);
  if (window.resetsAt) parts.push(`resets ${clock(window.resetsAt)}`);
  return parts.join(", ");
}

/** A window's known length, else the time left until its reset, else endless. */
function lengthMinutes(window: UsageWindow, now: number): number {
  return window.durationMinutes || (minutesToReset(window, now) ?? Infinity);
}

/** The shortest account-wide window, or the shortest of all when a source has only scoped ones. */
export function shortestWindow(windows: readonly UsageWindow[], now: number): UsageWindow | undefined {
  const accountWide = windows.filter((window) => window.accountWide);
  const candidates = accountWide.length > 0 ? accountWide : windows;
  return [...candidates].sort((a, b) => {
    const [first, second] = [lengthMinutes(a, now), lengthMinutes(b, now)];
    return first === second ? 0 : first - second;
  })[0];
}

/** The host's reports the agent does not spend. A repeated id is several logins, and only one can be the agent's. */
function otherReports(host: readonly UsageProvider[], own: readonly UsageProvider[]): UsageProvider[] {
  return host.filter(({ id }) => !own.some((report) => report.id === id) || host.filter((report) => report.id === id).length > 1);
}

function runningLine(running: readonly PaseoAgent[]): string {
  const counts = new Map<string, number>();
  for (const { provider } of running) counts.set(provider, (counts.get(provider) ?? 0) + 1);
  return `Running agents: ${[...counts].map(([provider, count]) => `${provider} ${count}`).join(" · ") || "none"}.`;
}

function headroomLine(reports: readonly UsageProvider[]): string {
  if (reports.length === 0) return "Other quotas: none reported.";
  const now = Date.now();
  const described = reports.map(({ label, windows }) => {
    const window = shortestWindow(windows, now);
    if (!window) return `${label} (no usage windows)`;
    const used = window.usedPct === null ? "unknown" : `${Math.round(window.usedPct)}% used`;
    const reset = minutesToReset(window, now);
    return `${label} (${window.label.toLowerCase()} ${used}${reset === null ? "" : `, resets in ${reset}m`})`;
  });
  return `Other quotas: ${described.join(", ")}.`;
}

function reportLine(provider: UsageProvider): string {
  const observed = provider.observedAt ? Date.parse(provider.observedAt) : null;
  const stale = provider.status !== "available" || (observed !== null && Date.now() - observed > STALE_MS);
  const windows = provider.windows.map(windowLine).join("; ") || "no window data";
  return `${provider.label}: ${windows}${stale ? ` (stale${observed ? `, from ${clock(observed)}` : ""})` : ""}`;
}

export class PaceSignals {
  private readonly automation: Pick<UsageAutomation, "usage" | "ownUsage" | "running" | "agent">;
  private readonly spend: Pick<SpendScanner, "agentPace">;

  constructor(automation: PaceSignals["automation"], spend: PaceSignals["spend"]) {
    this.automation = automation;
    this.spend = spend;
  }

  async read(agentId: string | null, detail: boolean): Promise<string> {
    const [usage, running, agent, own] = await Promise.all([
      this.automation.usage(),
      this.automation.running(),
      agentId ? this.automation.agent(agentId) : null,
      // A failed reading is an unknown quota, which the own line says.
      agentId ? this.automation.ownUsage(agentId).catch(() => []) : [],
    ]);
    const lines = [`Pace signals at ${clock(Date.now())}. Facts only; you decide.`];
    const others = otherReports(usage.providers, own);
    if (own.some((report) => report.windows.length > 0)) {
      for (const report of own) lines.push(`Your quota, ${reportLine(report)}.`);
    } else if (agentId) {
      lines.push("Your quota is unknown: Paseo has no reading for you now.");
    }
    lines.push(headroomLine(others));
    if (!agent || !agentId) {
      lines.push("Your agent id is not visible to this server, so only quota and fleet signals are shown.");
    } else {
      const pace = await this.spend.agentPace(agentId);
      if (pace?.recordedThrough) {
        const tree = pace.descendants > 0 ? `; with ${pace.descendants} subagents ${apiEquivalent(pace.tree)}` : "";
        lines.push(`Token usage through ${clock(pace.recordedThrough)}: you ${amount(fresh(pace.own))} tokens, ${amount(pace.own.cacheRead)} cache reads, ${pace.own.calls} calls. ${NOT_A_BILL}: you ${apiEquivalent(pace.own)}${tree}.`);
        lines.push(`Burn, API-equivalent: 5m ${apiEquivalent(pace.burn.m5)} · 15m ${apiEquivalent(pace.burn.m15)} · 60m ${apiEquivalent(pace.burn.m60)}.`);
      } else {
        lines.push("Token usage: none recorded yet.");
      }
      const usageNow = agent.lastUsage;
      const context = [
        usageNow?.contextWindowUsedTokens !== undefined && usageNow.contextWindowMaxTokens
          ? `${amount(usageNow.contextWindowUsedTokens)} of ${amount(usageNow.contextWindowMaxTokens)}`
          : "size unknown",
        pace?.context.growthPerCall !== null && pace?.context.growthPerCall !== undefined
          ? `${pace.context.growthPerCall >= 0 ? "+" : ""}${amount(pace.context.growthPerCall)} per call`
          : null,
        pace ? `${pace.context.callsSinceCompaction} calls since ${pace.context.lastCompactionAt ? `last compaction (${since(pace.context.lastCompactionAt)})` : "start, no compaction yet"}` : null,
      ].filter(Boolean).join(", ");
      lines.push(`Context: ${context}.`);
    }
    lines.push(runningLine(running));
    if (detail) {
      for (const report of others) lines.push(`${reportLine(report)}.`);
      const children = agentId ? running.filter((entry) => entry.labels["paseo.parent-agent-id"] === agentId) : [];
      for (const child of children.slice(0, SUBAGENT_LINES)) {
        lines.push(`Running subagent: ${child.title ?? child.id} (${child.provider}${child.model ? `/${child.model}` : ""}).`);
      }
    }
    return lines.join("\n");
  }
}
