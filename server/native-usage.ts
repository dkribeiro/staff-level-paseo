import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { UsageBalance, UsageProvider, UsageSnapshot, UsageWindow } from "../shared/usage.ts";
import { windowDurationMinutes } from "../shared/windows.ts";

export type ReportEntry = Awaited<ReturnType<DaemonClient["listUsageReports"]>>["reports"][number];

/** The source id of this plugin's own token card. Paseo refuses an id that another plugin has, and the old version has "token-usage". */
export const TOKEN_SOURCE_ID = "staff-level-paseo";
const TOKEN_CARDS = new Set([TOKEN_SOURCE_ID, "token-usage"]);

type Report = ReportEntry["report"];
type Reading = Extract<Report, { status: "available" }>;
type Failure = Exclude<Report, Reading>;

const SCOPE_SEPARATOR = " · ";

function tone(usedPct: number | null): UsageWindow["tone"] {
  if (usedPct !== null && usedPct >= 90) return "danger";
  if (usedPct !== null && usedPct >= 75) return "warning";
  return "ok";
}

/** Segments that say when a window runs or what state it is in, not what it covers. */
const PERIOD_SEGMENT = /^(weekly|monthly|daily|session|interval|disabled|primary limit|secondary limit|\d+[- ]?(h|d|hours?|days?|minutes?|seconds?))$/i;

/** The model or feature a label names; sources put it before or after the period. */
function scopeOf(label: string): string {
  const names = label.split(SCOPE_SEPARATOR).filter((segment) => !PERIOD_SEGMENT.test(segment));
  return names.join(SCOPE_SEPARATOR) || label;
}

function toWindows(windows: Reading["windows"]): UsageWindow[] {
  const marksSummary = windows.some((window) => window.summary);
  return windows.map((window) => {
    const accountWide = marksSummary ? window.summary === true : !window.label.includes(SCOPE_SEPARATOR);
    const resetsAt = window.resetsAt ?? null;
    return {
      id: window.id,
      label: window.label,
      usedPct: window.usedPct ?? null,
      remainingPct: window.remainingPct ?? null,
      resetsAt,
      durationMinutes: windowDurationMinutes(window.id, window.durationSeconds, resetsAt),
      runsOutAt: window.runsOutAt ?? null,
      tone: tone(window.usedPct ?? null),
      accountWide,
      scope: accountWide ? null : scopeOf(window.label),
    };
  });
}

function toBalances(balances: NonNullable<Reading["balances"]>): UsageBalance[] {
  return balances.map((balance) => ({
    id: balance.id,
    label: balance.label,
    used: balance.used ?? null,
    remaining: balance.remaining ?? null,
    limit: balance.limit ?? null,
    unit: balance.unit,
    resetsAt: balance.resetsAt ?? null,
    tone: tone(balance.used !== null && balance.used !== undefined && balance.limit
      ? balance.used / balance.limit * 100
      : null),
  }));
}

function toReading(reading: Reading): Pick<UsageProvider, "planLabel" | "windows" | "balances"> {
  return {
    planLabel: reading.planLabel ?? null,
    windows: toWindows(reading.windows),
    balances: toBalances(reading.balances ?? []),
  };
}

function failureMessage(failure: Failure): string {
  if (failure.status === "error") return failure.error;
  if (failure.status === "not_fetched") return "Not fetched yet. Refresh it in Paseo's Usage.";
  const { problem } = failure;
  if (problem.kind === "no_quota") return problem.detail;
  if (problem.kind === "rejected") return `Login rejected (HTTP ${problem.status}).`;
  return `Login expired at ${problem.expiresAt}.`;
}

// Ids can repeat: a source returns one entry per login or meter (OpenRouter's key and credits, several Oh My Pi accounts).
export function toUsageProvider(entry: ReportEntry): UsageProvider {
  const { report, lastSuccessful } = entry;
  const identity = { id: entry.sourceId, label: entry.sourceLabel };
  if (report.status === "available") {
    return { ...identity, ...toReading(report), status: "available", observedAt: entry.successfulAt ?? null, error: null };
  }
  const error = failureMessage(report);
  // A failed entry has no success time of its own; the reading it keeps does.
  if (lastSuccessful) {
    return { ...identity, ...toReading(lastSuccessful.report), status: "stale", observedAt: lastSuccessful.fetchedAt, error };
  }
  return { ...identity, planLabel: null, windows: [], balances: [], status: "unavailable", observedAt: null, error };
}

export function toSnapshot(entries: readonly ReportEntry[], fetchedAt: string): UsageSnapshot {
  return {
    fetchedAt,
    providers: entries.filter((entry) => !TOKEN_CARDS.has(entry.sourceId)).map(toUsageProvider),
  };
}
