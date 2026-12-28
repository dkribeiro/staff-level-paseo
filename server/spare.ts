import { NOT_A_BILL } from "../shared/format.ts";
import { minutesToReset, resetsSoon } from "../shared/pace.ts";
import type { UsageSnapshot, UsageWindow } from "../shared/usage";
import type { FrontRate, SpendScanner } from "./spend";

const HOUR_MS = 3_600_000;
const FRONT_LOOKBACK_MS = 14 * 24 * HOUR_MS;
const MIN_CALIBRATION_PCT = 5;
const RECENT_SHARE = 0.2;

export interface WindowRoom {
  window: string;
  usedPct: number;
  burnUsdPerHour: number;
  usdPerPct: number | null;
  forecastPctAtReset: number | null;
  minutesToReset: number;
  fronts: number | null;
  /** The window resets so soon that the numbers are those of the one after it. */
  nextWindow: boolean;
}

export interface AccountRoom {
  account: string;
  fronts: number | null;
  windows: WindowRoom[];
}

type SpendRates = Pick<SpendScanner, "frontRate" | "costByAccount">;

export interface SpareCapacity {
  /** Says what every usd field is, for agents that get this object and not the text. */
  dollarAmounts: typeof NOT_A_BILL;
  front: FrontRate;
  accounts: AccountRoom[];
}

function windowRoom(window: UsageWindow, spentSinceStart: number, burn: number, front: FrontRate, now: number): WindowRoom | null {
  const minutes = minutesToReset(window, now);
  const duration = window.durationMinutes ?? 0;
  if (minutes === null || duration <= 0 || window.usedPct === null) return null;
  const pctPerUsd = window.usedPct >= MIN_CALIBRATION_PCT && spentSinceStart > 0 ? window.usedPct / spentSinceStart : null;
  const fresh = resetsSoon(window, now);
  const usedPct = fresh ? 0 : window.usedPct;
  const hours = (fresh ? duration : minutes) / 60;
  const forecast = pctPerUsd === null ? null : usedPct + burn * pctPerUsd * hours;
  const frontPct = pctPerUsd === null || front.usdPerHour === null || front.usdPerFront === null
    ? null
    : Math.min(front.usdPerFront, front.usdPerHour * hours) * pctPerUsd;
  return {
    window: window.id,
    usedPct,
    burnUsdPerHour: burn,
    usdPerPct: pctPerUsd === null ? null : 1 / pctPerUsd,
    forecastPctAtReset: forecast === null ? null : Math.round(forecast),
    minutesToReset: fresh ? duration : minutes,
    fronts: forecast === null || !frontPct ? null : Math.max(0, Math.floor((100 - forecast) / frontPct)),
    nextWindow: fresh,
  };
}

export async function spareCapacity(usage: UsageSnapshot, spend: SpendRates, now: number): Promise<SpareCapacity> {
  const front = await spend.frontRate(now - FRONT_LOOKBACK_MS);
  const accounts: AccountRoom[] = [];
  for (const provider of usage.providers) {
    const account = provider.id;
    // Spend is recorded per source, so it cannot be split between two logins of one source.
    if (usage.providers.filter(({ id }) => id === account).length > 1) {
      accounts.push({ account, fronts: null, windows: [] });
      continue;
    }
    const accountWide = provider.windows.filter((window) => window.accountWide);
    const windows: WindowRoom[] = [];
    for (const window of accountWide) {
      const start = window.resetsAt ? Date.parse(window.resetsAt) - (window.durationMinutes ?? 0) * 60_000 : Number.NaN;
      const spent = Number.isFinite(start) ? (await spend.costByAccount(start)).get(account) ?? 0 : 0;
      const recentMs = (window.durationMinutes ?? 0) * 60_000 * RECENT_SHARE;
      const burn = recentMs > 0 ? ((await spend.costByAccount(now - recentMs)).get(account) ?? 0) / (recentMs / HOUR_MS) : 0;
      const room = windowRoom(window, spent, burn, front, now);
      if (room) windows.push(room);
    }
    const known = windows.flatMap((room) => (room.fronts === null ? [] : [room.fronts]));
    // A window without a length cannot be forecast, and it may be the tightest one.
    const allForecastable = accountWide.every((window) => window.durationMinutes);
    accounts.push({ account, fronts: allForecastable && known.length > 0 ? Math.min(...known) : null, windows });
  }
  return { dollarAmounts: NOT_A_BILL, front, accounts };
}

function duration(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  return hours >= 48 ? `${Math.round(hours / 24)}d` : `${hours}h${String(minutes % 60).padStart(2, "0")}m`;
}

export function spareText(spare: SpareCapacity): string {
  const front = spare.front.usdPerHour === null
    ? "No front cost yet: no agent tree has run in the last 14 days."
    : `One front costs about $${spare.front.usdPerFront?.toFixed(2)} in total, at $${spare.front.usdPerHour.toFixed(2)} per active hour (medians of ${spare.front.fronts} agent trees, last 14 days).`;
  const lines = spare.accounts.map((account) => {
    const room = account.fronts === null ? "room unknown" : `room for ${account.fronts} more front${account.fronts === 1 ? "" : "s"}`;
    const windows = account.windows.map((window) => {
      const name = window.nextWindow ? `${window.window}, counted from the next window as this one resets within 15 minutes:` : window.window;
      return window.forecastPctAtReset === null
        ? `${name} ${window.usedPct}% used, calibrating (under ${MIN_CALIBRATION_PCT}% used or no usage recorded)`
        : `${name} ${window.usedPct}% used, burn $${window.burnUsdPerHour.toFixed(2)}/h, 1% ≈ $${window.usdPerPct?.toFixed(2)}, ${window.forecastPctAtReset}% at reset in ${duration(window.minutesToReset)}, ${window.fronts ?? "?"} fronts`;
    });
    return [`${account.account}: ${room}.`, ...(windows.length > 0 ? [`${windows.join("; ")}.`] : [])].join(" ");
  });
  return [
    `Dollar amounts are ${spare.dollarAmounts}.`,
    front,
    "Forecast = used now + the burn of the window's most recent fifth, until reset. Room = new fronts that fit in that quota, each costing the smaller of its total and its rate until reset; the tightest window sets it.",
    ...lines,
  ].join("\n");
}
