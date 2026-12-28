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

/** A window that is known to be so long that it never pauses early. */
function tooLong(window: UsageWindow): boolean {
  return (window.durationMinutes ?? 0) > LONGEST_KNOWN_EARLY_PAUSE_MINUTES;
}

/** Over the threshold, in a window whose length allows an early pause. */
function breaches(window: UsageWindow, rule: EarlyPauseRule, now: number): boolean {
  const reset = futureTime(window.resetsAt, now);
  if (reset === null || tooLong(window) || (window.usedPct ?? 0) < rule.thresholdPct) return false;
  return window.durationMinutes != null || reset - now <= rule.longestEarlyPauseHours * HOUR_MS;
}

/**
 * Whether the reading shows that an early pause can end before its time: the window that caused it is there and
 * below the threshold. Without its id, as an older version saved it, every window that could have caused it.
 */
export function recovered(
  reports: readonly UsageProvider[],
  windowId: string | undefined,
  model: string | null,
  rule: EarlyPauseRule,
  now: number,
): boolean {
  const showsRoom = (report: UsageProvider) => {
    const causes = windowId === undefined
      ? currentWindows([report], model).map(({ window }) => window).filter((window) => !tooLong(window))
      : report.windows.filter((window) => window.id === windowId);
    // A gap in the reading is no good news.
    return report.status === "available" && causes.length > 0
      && causes.every(({ usedPct }) => usedPct !== null && usedPct < rule.thresholdPct);
  };
  return reports.length > 0 && reports.every(showsRoom)
    // Another window can hold it too, also shortly before its reset, when no new pause starts.
    && !currentWindows(reports, model).some(({ window }) => breaches(window, rule, now))
    && exhaustedReset(reports, model, now) === null;
}

export function earlyPause(
  reports: readonly UsageProvider[],
  model: string | null,
  rule: EarlyPauseRule,
  now: number,
): { reportId: string; window: UsageWindow; resumeAfter: string } | null {
  const counting = currentWindows(reports, model);
  const breached = counting
    .filter(({ window }) => breaches(window, rule, now) && !resetsSoon(window, now))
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
