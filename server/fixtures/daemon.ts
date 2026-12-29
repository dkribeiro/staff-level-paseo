// A Paseo daemon for tests: it answers from plain fields and records what the guard sends.
import type { PaseoAgent } from "@getpaseo/client";
import type { UsageProvider, UsageSnapshot, UsageWindow } from "../../shared/usage.ts";
import type { Delivery, GuardDaemon, SwitchTarget } from "../daemon.ts";
import { toUsageProvider, type ReportEntry } from "../native-usage.ts";

/** A fixture report with some of its windows changed, keyed by window id. */
export function reading(entry: ReportEntry, changes: Record<string, Partial<UsageWindow>> = {}): UsageProvider {
  const provider = toUsageProvider(entry);
  return { ...provider, windows: provider.windows.map((window) => ({ ...window, ...changes[window.id] })) };
}

export function agentSnapshot(id: string, changes: Partial<PaseoAgent> = {}): PaseoAgent {
  return {
    id,
    provider: "claude",
    cwd: "/work",
    model: "claude-opus-5-6",
    createdAt: "2026-12-25T12:00:00.000Z",
    updatedAt: "2026-12-25T12:00:00.000Z",
    lastUserMessageAt: null,
    status: "running",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: null,
    labels: {},
    ...changes,
  };
}

type Mode = PaseoAgent["availableModes"][number];

const mode = (id: string, colorTier?: string, isUnattended?: boolean): Mode => ({
  id, label: id, ...(colorTier ? { colorTier } : {}), ...(isUnattended ? { isUnattended } : {}),
});

/** The providers' modes as Paseo 0.23.0 lists them to a plugin: it sends the tier as the colour tier only. */
export const providerModes: Readonly<Record<string, Mode[]>> = {
  claude: [
    mode("plan", "planning"), mode("default", "safe"), mode("acceptEdits", "moderate"),
    mode("auto", "moderate"), mode("bypassPermissions", "dangerous", true),
  ],
  codex: [mode("auto", "moderate"), mode("auto-review", "moderate"), mode("full-access", "dangerous", true)],
  opencode: [mode("build", "moderate"), mode("plan", "planning")],
  cursor: [mode("agent", "moderate"), mode("plan", "planning")],
  pi: [],
};

export class FakeDaemon implements GuardDaemon {
  readonly agents = new Map<string, PaseoAgent>();
  /** Each agent's own reading. An agent without one has no live session. */
  readonly usage = new Map<string, UsageProvider[]>();
  host: UsageProvider[] = [];
  commandNames: string[] = [];
  usable = ["claude", "cursor", "opencode"];
  modesOf: Record<string, Mode[]> = { ...providerModes };
  readonly sent: Array<{ agentId: string; text: string; delivery: Delivery }> = [];
  readonly switches: Array<{ agentId: string; target: SwitchTarget; text: string }> = [];
  closed = false;

  /** In bypass mode unless told otherwise, so that no handoff needs a mode. */
  add(id: string, changes: Partial<PaseoAgent> = {}): void {
    this.agents.set(id, agentSnapshot(id, { currentModeId: "bypassPermissions", ...changes }));
  }

  change(id: string, changes: Partial<PaseoAgent>): void {
    this.agents.set(id, { ...(this.agents.get(id) ?? agentSnapshot(id)), ...changes });
  }

  async connect(): Promise<void> {}

  connected(): boolean {
    return !this.closed;
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  async hostUsage(): Promise<UsageSnapshot> {
    return { fetchedAt: "2026-12-25T14:00:00.000Z", providers: this.host };
  }

  async agentUsage(agentId: string): Promise<UsageProvider[] | null> {
    return this.usage.get(agentId) ?? null;
  }

  async agent(agentId: string): Promise<PaseoAgent | null> {
    return this.agents.get(agentId) ?? null;
  }

  async runningAgents(): Promise<PaseoAgent[]> {
    return [...this.agents.values()].filter((agent) => agent.status === "running" && !agent.archivedAt);
  }

  async commands(): Promise<string[]> {
    return this.commandNames;
  }

  async send(agentId: string, text: string, delivery: Delivery): Promise<void> {
    this.sent.push({ agentId, text, delivery });
  }

  async switchProvider(agentId: string, target: SwitchTarget, text: string): Promise<void> {
    this.switches.push({ agentId, target, text });
    this.change(agentId, { provider: target.provider, model: target.model, status: "running" });
  }

  async modes(provider: string): Promise<Mode[]> {
    return this.modesOf[provider] ?? [];
  }

  async providers(): Promise<Array<{ id: string; label: string; usable: boolean }>> {
    return ["claude", "codex", "cursor", "opencode", "pi"].map((id) => ({ id, label: id, usable: this.usable.includes(id) }));
  }
}
