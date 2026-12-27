import type { AttributedUse, Use } from "./spend-store.ts";

/** How often one thing was used, by whom and how it went. Times are in milliseconds. */
export interface UsageItem {
  /** "mcp" when the harness names the server in the tool's name; other MCP tools are "tool". */
  kind: "tool" | "mcp" | "skill" | "command" | "subagent";
  name: string;
  calls: number;
  /** Calls known to have failed. */
  failed: number;
  firstAt: number;
  lastAt: number;
  /** Null when no call has a recorded duration of its own. */
  medianMs: number | null;
  agents: number;
}

/** Oh My Pi and old Claude transcripts say only that a subagent worked, not which. */
const UNNAMED_SUBAGENT = "subagent";

export function median(values: readonly number[]): number | null {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? null;
}

export class UseTally<Kind extends string> {
  private readonly items = new Map<string, Omit<UsageItem, "kind" | "medianMs" | "agents"> & {
    kind: Kind;
    durations: number[];
    agents: Set<string>;
  }>();

  add(kind: Kind, name: string, use: Pick<Use, "at" | "durationMs" | "failed">, agent: string): void {
    const item = this.item(kind, name);
    item.calls += 1;
    if (use.failed) item.failed += 1;
    if (use.durationMs !== null) item.durations.push(use.durationMs);
    item.agents.add(agent);
    this.seen(item, use.at, use.at);
  }

  /** Adds the calls only when `counted` is false: the same use can also be there as a call. */
  addAttributed(kind: Kind, use: AttributedUse, agent: string, counted: boolean): void {
    const item = this.item(kind, use.name);
    if (!counted) item.calls += use.calls;
    item.agents.add(agent);
    this.seen(item, use.firstAt, use.lastAt);
  }

  /** The most used first. */
  list(kind?: Kind): Array<Omit<UsageItem, "kind"> & { kind: Kind }> {
    return [...this.items.values()]
      .filter((item) => kind === undefined || item.kind === kind)
      .map(({ durations, agents, ...item }) => ({ ...item, medianMs: median(durations), agents: agents.size }))
      .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
  }

  private item(kind: Kind, name: string) {
    const key = `${kind}:${name}`;
    const existing = this.items.get(key);
    if (existing) return existing;
    const created = { kind, name, calls: 0, failed: 0, firstAt: Infinity, lastAt: 0, durations: [], agents: new Set<string>() };
    this.items.set(key, created);
    return created;
  }

  private seen(item: { firstAt: number; lastAt: number }, firstAt: number, lastAt: number): void {
    item.firstAt = Math.min(item.firstAt, firstAt);
    item.lastAt = Math.max(item.lastAt, lastAt);
  }
}

function usageKind(use: Use): UsageItem["kind"] | null {
  if (use.kind === "line") return null;
  return use.kind === "tool" && use.name.startsWith("mcp__") ? "mcp" : use.kind;
}

/** `agentOf` names who a session belongs to. Uses without a time are left out: they cannot say when. */
export function usageItems(uses: readonly Use[], attributed: readonly AttributedUse[], agentOf: (sessionId: string) => string): UsageItem[] {
  const tally = new UseTally<UsageItem["kind"]>();
  const counted = new Set<string>();
  for (const use of uses) {
    const kind = usageKind(use);
    if (!kind || use.at <= 0) continue;
    counted.add(`${kind}:${use.name}:${use.sessionId}`);
    tally.add(kind, use.name, use, agentOf(use.sessionId));
  }
  for (const use of attributed) {
    if (use.name === UNNAMED_SUBAGENT || use.firstAt <= 0) continue;
    tally.addAttributed(use.kind, use, agentOf(use.sessionId), counted.has(`${use.kind}:${use.name}:${use.sessionId}`));
  }
  return tally.list();
}
