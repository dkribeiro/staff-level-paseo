import type { PaseoAgent } from "@getpaseo/client";
import { minutesToRunOut, resetsSoon } from "../shared/pace.ts";
import type { UsageProvider, UsageSnapshot } from "../shared/usage.ts";
import type { ProviderMode } from "./daemon.ts";
import { currentWindows } from "./guard-rules.ts";

const HANDOFF_LEAD_MINUTES = 30;

/** From the strictest to the loosest. Paseo sends a plugin a mode's permission tier as its colour tier only. */
const PERMISSION_TIERS = ["planning", "safe", "moderate", "dangerous"];
const PLANNING = PERMISSION_TIERS.indexOf("planning");
const ASKS_FIRST = PERMISSION_TIERS.indexOf("safe");
const UNATTENDED = PERMISSION_TIERS.indexOf("dangerous");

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

/** How much a mode allows, or null when it does not say: it has a colour of its own, or none. */
function permissionRank(mode: Partial<ProviderMode>): number | null {
  if (mode.isUnattended) return UNATTENDED;
  const rank = PERMISSION_TIERS.indexOf(mode.colorTier ?? "");
  if (rank >= 0) return rank;
  // OpenCode sends a user's own colour in place of the tier, so its plan mode is known by this name only.
  return mode.id === "plan" ? PLANNING : null;
}

/**
 * The mode to pass on a handoff: of the same rank as the agent's on the target, or a stricter one.
 * A planning mode is only for an agent that is planning, because another one could not work in it.
 * Without `modeId` none is passed. Null when no mode of the target fits.
 */
export function handoffMode({ agent, sourceModes, targetModes }: {
  agent: Pick<PaseoAgent, "currentModeId" | "availableModes" | "features">;
  sourceModes: readonly ProviderMode[];
  targetModes: readonly ProviderMode[];
}): { modeId?: string } | null {
  const isCurrent = ({ id }: ProviderMode) => id === agent.currentModeId;
  // A live agent can list its modes without tiers, which the provider's list has.
  const current = {
    id: agent.currentModeId ?? undefined,
    ...sourceModes.find(isCurrent),
    ...agent.availableModes.find(isCurrent),
  };
  // Codex plans by a switch of its own, and its mode stays what it was.
  const planSwitchOn = agent.features?.some(({ id, value }) => id === "plan_mode" && value === true);
  const limit = planSwitchOn ? PLANNING : permissionRank(current) ?? ASKS_FIRST;
  // Nothing allows more, so the target's default cannot.
  if (limit === UNATTENDED) return {};
  const [loosest] = targetModes
    .flatMap((mode) => {
      const rank = permissionRank(mode);
      const fits = rank !== null && rank <= limit && (rank !== PLANNING || limit === PLANNING);
      return fits ? [{ modeId: mode.id, rank }] : [];
    })
    // A stable sort, so that of equal modes the first listed stays first.
    .sort((a, b) => b.rank - a.rank);
  return loosest ? { modeId: loosest.modeId } : null;
}

/** Why no mode was found, in words for the agent and the user. */
export function noModeRefusal(provider: string, targetModes: readonly ProviderMode[]): string {
  const [problem, choice] = targetModes.length > 0
    ? [`${provider} has no mode that fits this agent's permissions`, `set its "Mode"`]
    : [`${provider} has no permission modes, so none fits this agent's permissions`, `write any word in "Mode"`];
  return `${problem}. To allow the move, the user can name ${provider} in "Continue on" and ${choice} in the plugin's Usage settings.`;
}

export function handoffText(note: string | null): string {
  return note || "Continue the task from the last completed step.";
}
