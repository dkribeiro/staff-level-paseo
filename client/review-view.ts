// What the weekly review screen says and which buttons it shows, decided from the server's data.
import type { Proposal, ProposalAnswer } from "../shared/features.ts";

const WEEK_MS = 7 * 86_400_000;

export function proposalsIn(proposals: readonly Proposal[], state: Proposal["state"]): Proposal[] {
  return proposals
    .filter((proposal) => proposal.state === state)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const KIND_LABELS: Record<Proposal["kind"], string> = {
  "new-tool": "New tool",
  "change-tool": "Change a tool",
  "new-skill": "New skill",
  "change-skill": "Change a skill",
  "delete-tool": "Delete an unused tool",
  "delete-skill": "Delete an unused skill",
};

export function kindLabel(kind: Proposal["kind"]): string {
  return KIND_LABELS[kind];
}

/** Only an unused item, proposed for deletion, can be kept forever. */
export function answersFor(kind: Proposal["kind"]): ProposalAnswer[] {
  return kind.startsWith("delete-") ? ["accept", "reject", "keep"] : ["accept", "reject"];
}

export function keepLabel(item: string): string {
  const [type, ...name] = item.split(":");
  if (name.length === 0) return item;
  return `${type === "skill" ? "Skill" : "Tool"}: ${name.join(":")}`;
}

interface Schedule {
  enabled: boolean;
  hasModel: boolean;
  lastRunAt: string | null;
  /** The first week counts from here. */
  installedAt: string;
  now: number;
  date(value: string): string;
}

/** When the next review is due: a week after the last one, or after installing. */
export function weeklyDue(lastRunAt: string | null, installedAt: string): number {
  return Date.parse(lastRunAt ?? installedAt) + WEEK_MS;
}

export function nextRunText({ enabled, hasModel, lastRunAt, installedAt, now, date }: Schedule): string {
  if (!hasModel) return "Not scheduled: no model chosen.";
  if (!enabled) return "Not scheduled: the weekly review is off.";
  const due = weeklyDue(lastRunAt, installedAt);
  return due > now ? date(new Date(due).toISOString()) : "Due: within the hour, or a day after a failed try.";
}

export function runBlocker({ running, hasModel }: { running: boolean; hasModel: boolean }): string | null {
  if (running) return "A review is running.";
  if (!hasModel) return "Choose a model for the plugin's own agents first.";
  return null;
}

export type EvidenceLink = { kind: "url"; href: string } | { kind: "agent"; agentId: string } | { kind: "text" };

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
// The id itself, or a file in that agent's summaries folder.
const AGENT_PATTERN = new RegExp(`(?:^(?:agent:)?(?=${UUID}$)|/_notes/agents/)(${UUID})`, "i");

export function evidenceLink(evidence: string): EvidenceLink {
  if (/^https?:\/\/\S+$/.test(evidence)) return { kind: "url", href: evidence };
  const agentId = AGENT_PATTERN.exec(evidence)?.[1];
  return agentId ? { kind: "agent", agentId } : { kind: "text" };
}

/** What Accept does. It promises a question only when the provider of the chosen model asks. */
export function acceptText(acceptAsks: boolean): string {
  const does = acceptAsks
    ? "Accept starts an agent on your chosen model, in the provider's normal asking mode, that makes this change."
    : "Accept starts an agent on your chosen model that makes this change. This provider may change files without asking you first.";
  return `${does} Reject means it is not proposed again.`;
}
