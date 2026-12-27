import type { UsageWindow } from "./usage";

const MINUTE_MS = 60_000;
const MIN_ELAPSED_SHARE = 0.1;

export interface WindowPace {
  expectedPct: number | null;
  projectedPct: number | null;
  runsOutAt: string | null;
}

const RESET_SOON_MS = 15 * MINUTE_MS;

export function minutesToReset(window: UsageWindow, now: number): number | null {
  const resetAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  return Number.isFinite(resetAt) ? Math.max(0, Math.round((resetAt - now) / MINUTE_MS)) : null;
}

export function resetsSoon(window: UsageWindow, now: number): boolean {
  const minutes = minutesToReset(window, now);
  return minutes !== null && minutes * MINUTE_MS <= RESET_SOON_MS;
}

export function minutesToRunOut(window: UsageWindow, now: number): number | null {
  const runsOutAt = windowPace(window, now).runsOutAt;
  return runsOutAt === null || resetsSoon(window, now) ? null : Math.max(0, Math.round((Date.parse(runsOutAt) - now) / MINUTE_MS));
}

export function windowPace(window: UsageWindow, now: number): WindowPace {
  const resetAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  const duration = (window.durationMinutes ?? 0) * MINUTE_MS;
  if (!Number.isFinite(resetAt) || duration <= 0 || window.usedPct === null) {
    return { expectedPct: null, projectedPct: null, runsOutAt: window.runsOutAt ?? null };
  }
  const elapsed = Math.min(duration, Math.max(0, duration - (resetAt - now)));
  const expectedPct = (elapsed / duration) * 100;
  if (elapsed < duration * MIN_ELAPSED_SHARE || window.usedPct <= 0) {
    return { expectedPct, projectedPct: null, runsOutAt: null };
  }
  const ratePerMs = window.usedPct / elapsed;
  const projectedPct = window.usedPct + ratePerMs * (resetAt - now);
  const exhaustAt = now + (100 - window.usedPct) / ratePerMs;
  return {
    expectedPct,
    projectedPct,
    runsOutAt: window.usedPct < 100 && exhaustAt < resetAt ? new Date(exhaustAt).toISOString() : null,
  };
}
