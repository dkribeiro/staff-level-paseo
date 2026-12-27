import type { PaseoApi } from "@getpaseo/client";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";

export type TimelineItem = Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["refetch"]>>["entries"][number]["item"];

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const STALE_RESET_MS = 10 * MINUTE_MS;
const RESET_TEXT_ITEMS = 8;

const LIMIT_PATTERNS = [
  /you(?:'|’)ve hit your (?:individual spend |session |usage |weekly )?limit/i,
  /(?:session|usage|spend) limit (?:has been )?(?:reached|exceeded)/i,
  /(?:five|5)[- ]hour limit/i,
  /quota (?:has been )?(?:exhausted|reached|exceeded)/i,
  /\blimit reached\b/i,
];

function currentTurnItems(timeline: readonly TimelineItem[]): readonly TimelineItem[] {
  return timeline.slice(timeline.map((item) => item.type).lastIndexOf("user_message") + 1);
}

function isUsageLimitText(text: string): boolean {
  return LIMIT_PATTERNS.some((pattern) => pattern.test(text))
    || (/rate.?limit/i.test(text) && /reset|quota|usage limit/i.test(text));
}

/** Only error text is read: an agent that writes about limits has not hit one. */
export function isLimitStop(outcome: PluginTurnOutcome, timeline: readonly TimelineItem[]): boolean {
  if (outcome.kind !== "failed") return false;
  if (outcome.error.code === "rate_limit") return true;
  const errors = currentTurnItems(timeline).flatMap((item) => item.type === "error" ? [item.message] : []);
  return isUsageLimitText([outcome.error.message, ...errors].join("\n"));
}

function timelineText(item: TimelineItem): string | null {
  if (item.type === "assistant_message") return item.text;
  if (item.type === "error" || item.type === "notification") return item.message;
  return null;
}

/** The next time of day the message names, or null when it names none or one that just passed. */
export function limitResetAt(outcome: PluginTurnOutcome, timeline: readonly TimelineItem[], now: number): string | null {
  const outcomeText = outcome.kind === "failed" ? outcome.error.message : "";
  const turnText = currentTurnItems(timeline).slice(-RESET_TEXT_ITEMS).map(timelineText).filter((text) => text !== null);
  const match = [outcomeText, ...turnText].join("\n").match(/session limit resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(UTC\)/i);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2] ?? "0");
  if (hour < 1 || hour > 12 || minute > 59) return null;
  const hour24 = hour % 12 + (match[3].toLowerCase() === "pm" ? 12 : 0);
  const today = new Date(now).setUTCHours(hour24, minute, 0, 0);
  const sinceLastPassed = (now - today + DAY_MS) % DAY_MS;
  // Tomorrow's occurrence of a time that has only just passed would hold the agent for a day.
  if (sinceLastPassed <= STALE_RESET_MS) return null;
  return new Date(now - sinceLastPassed + DAY_MS).toISOString();
}
