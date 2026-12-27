import { minutesToRunOut, resetsSoon } from "../shared/pace.ts";
import type { UsageProvider, UsageSnapshot } from "../shared/usage.ts";
import { currentWindows } from "./guard-rules.ts";

const HANDOFF_LEAD_MINUTES = 30;

interface Target {
  provider: string;
  model: string;
}

export function parseTarget(text: string): Target | null {
  const trimmed = text.trim();
  const slash = trimmed.indexOf("/");
  const provider = trimmed.slice(0, slash);
  const model = trimmed.slice(slash + 1);
  return slash > 0 && model ? { provider, model } : null;
}

/** The report of the quota the target would use, when exactly one can be it. */
export function targetReport(target: Target, host: UsageSnapshot): UsageProvider | null {
  const slash = target.model.indexOf("/");
  const sourceIds = slash > 0 ? [target.model.slice(0, slash), target.provider] : [target.provider];
  for (const sourceId of sourceIds) {
    const matches = host.providers.filter((report) => report.id === sourceId);
    // Several reports of one source are several logins or meters, and nothing says which the agent would use.
    if (matches.length > 0) return matches.length === 1 ? matches[0] : null;
  }
  return null;
}

export function handoffDue(
  own: readonly UsageProvider[],
  model: string | null,
  thresholdPct: number,
  now: number,
): boolean {
  return currentWindows(own, model).some(({ window }) => {
    if (resetsSoon(window, now)) return false;
    const runOut = minutesToRunOut(window, now);
    return (window.usedPct ?? 0) >= thresholdPct || (runOut !== null && runOut <= HANDOFF_LEAD_MINUTES);
  });
}

function quotaKnown(reports: readonly UsageProvider[], model: string | null): boolean {
  return currentWindows(reports, model).some(({ window }) => window.usedPct !== null);
}

/** False when nothing says how much of the target's quota is used. */
export function headroomKnown(target: Target, host: UsageSnapshot): boolean {
  const report = targetReport(target, host);
  return report !== null && quotaKnown([report], target.model);
}

function outOfHeadroom(target: Target, host: UsageSnapshot, now: number): boolean {
  const report = targetReport(target, host);
  return report !== null && currentWindows([report], target.model)
    .some(({ window }) => (window.usedPct ?? 0) >= 100 && !resetsSoon(window, now));
}

/** Why the handoff must not happen, in words for the agent that asked; null allows it. */
export function refuseHandoff({ from, target, usable, own, host, thresholdPct, now }: {
  from: { provider: string; model: string | null };
  target: Target | null;
  usable: readonly string[];
  own: readonly UsageProvider[];
  host: UsageSnapshot;
  thresholdPct: number;
  now: number;
}): string | null {
  if (!target) {
    return "Not queued: the target must name a provider and a model, written provider/model. Call again with both, or keep working.";
  }
  if (target.provider === from.provider) {
    return `Not queued: you already run on ${from.provider}. Choose a provider/model on another provider, or pause until your window resets.`;
  }
  if (!usable.includes(target.provider)) {
    return `Not queued: ${target.provider} is not available for a handoff. Choose another provider/model, or pause until your window resets.`;
  }
  if (outOfHeadroom(target, host, now)) {
    return `Not queued: ${target.provider}/${target.model} has used up a usage window that does not reset within 15 minutes. Choose another provider/model, or pause until your window resets.`;
  }
  if (quotaKnown(own, from.model) && !handoffDue(own, from.model, thresholdPct, now)) {
    return `Not queued: no window of yours that lasts another 15 minutes is at the ${thresholdPct}% threshold or runs out within ${HANDOFF_LEAD_MINUTES} minutes. A handoff costs a full context rebuild, so keep working. Call get_pace_signals at your next checkpoint and hand off only when the run-out is that close.`;
  }
  return null;
}

export function handoffText(note: string | null): string {
  return note || "Continue the task from the last completed step.";
}
