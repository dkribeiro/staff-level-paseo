import { resetsSoon } from "../shared/pace.ts";
import type { UsageProvider, UsageWindow } from "../shared/usage.ts";
import type { Delivery } from "./daemon.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const LONGEST_KNOWN_EARLY_PAUSE_MINUTES = 24 * 60;
const RESUME_FAILED_WITHIN_MS = 10 * MINUTE_MS;
const RETRY_DELAY_HOURS = [1, 2, 4, 4, 4, 4, 4];
const STEERING_PROVIDERS = new Set(["claude", "codex", "opencode", "pi"]);

interface EarlyPauseRule {
  thresholdPct: number;
  longestEarlyPauseHours: number;
}

interface CountingWindow {
  reportId: string;
  window: UsageWindow;
}

const lettersAndDigits = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

export function windowCounts(window: UsageWindow, model: string | null): boolean {
  if (window.accountWide) return true;
  const scope = lettersAndDigits(window.scope ?? "");
  return scope !== "" && model !== null && lettersAndDigits(model).includes(scope);
}

function countingWindows(reports: readonly UsageProvider[], model: string | null): CountingWindow[] {
  return reports
    .filter((report) => report.status !== "unavailable")
    .flatMap((report) => report.windows
      .filter((window) => windowCounts(window, model))
      .map((window) => ({ reportId: report.id, window })));
}

/** Without readings from before a failure, which count as unknown. */
export function currentWindows(reports: readonly UsageProvider[], model: string | null): CountingWindow[] {
  return countingWindows(reports.filter((report) => report.status === "available"), model);
}

function futureTime(iso: string | null, now: number): number | null {
  const time = iso ? Date.parse(iso) : Number.NaN;
  return time > now ? time : null;
}

function latestIso(times: readonly number[]): string | null {
  return times.length > 0 ? new Date(Math.max(...times)).toISOString() : null;
}

function exhaustedResetTimes(windows: readonly CountingWindow[], now: number): number[] {
  return windows.flatMap(({ window }) => {
    const reset = futureTime(window.resetsAt, now);
    return reset !== null && (window.usedPct ?? 0) >= 100 ? [reset] : [];
  });
}

function breaches(window: UsageWindow, rule: EarlyPauseRule, now: number): boolean {
  const reset = futureTime(window.resetsAt, now);
  if (reset === null || resetsSoon(window, now) || (window.usedPct ?? 0) < rule.thresholdPct) return false;
  const length = window.durationMinutes ?? null;
  return length === null
    ? reset - now <= rule.longestEarlyPauseHours * HOUR_MS
    : length <= LONGEST_KNOWN_EARLY_PAUSE_MINUTES;
}

export function earlyPause(
  reports: readonly UsageProvider[],
  model: string | null,
  rule: EarlyPauseRule,
  now: number,
): { reportId: string; window: UsageWindow; resumeAfter: string } | null {
  const counting = currentWindows(reports, model);
  const breached = counting
    .filter(({ window }) => breaches(window, rule, now))
    .map((entry) => ({ ...entry, reset: Date.parse(entry.window.resetsAt ?? "") }))
    .sort((a, b) => b.reset - a.reset);
  const latest = breached[0];
  if (!latest) return null;
  const resumeAt = Math.max(latest.reset, ...exhaustedResetTimes(counting, now));
  return { reportId: latest.reportId, window: latest.window, resumeAfter: new Date(resumeAt).toISOString() };
}

/** The latest reset among the used-up windows that count for this model. After a real stop, an old reading serves too. */
export function exhaustedReset(reports: readonly UsageProvider[], model: string | null, now: number): string | null {
  return latestIso(exhaustedResetTimes(countingWindows(reports, model), now));
}

export function retryDelayHours(retries: number): number | null {
  return RETRY_DELAY_HOURS[retries] ?? null;
}

export function planResume({ messageResetAt, exhaustedResetAt, lastResume, now }: {
  messageResetAt: string | null;
  exhaustedResetAt: string | null;
  lastResume: { at: string; retries: number } | null;
  now: number;
}): { resumeAfter: string | null; retries: number; resetKnown: boolean } {
  const known = [messageResetAt, exhaustedResetAt].find((iso) => futureTime(iso, now) !== null);
  if (known) return { resumeAfter: known, retries: 0, resetKnown: true };
  const resumeFailed = lastResume !== null && now - Date.parse(lastResume.at) <= RESUME_FAILED_WITHIN_MS;
  const retries = resumeFailed ? lastResume.retries + 1 : 0;
  const delay = retryDelayHours(retries);
  return { resumeAfter: delay === null ? null : new Date(now + delay * HOUR_MS).toISOString(), retries, resetKnown: false };
}

export function deliveryFor(provider: string): Delivery {
  return STEERING_PROVIDERS.has(provider) ? "steer" : "queue";
}
