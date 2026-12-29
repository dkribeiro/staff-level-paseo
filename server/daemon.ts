import type { PluginListItem } from "@getpaseo/protocol/messages";
import type { PaseoAgent, PaseoAgentListOptions, PaseoAgentListResult } from "@getpaseo/client";
import { DaemonClient, DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import { createHostTransportFactory } from "@getpaseo/client/node/lean";
import type { UsageProvider, UsageSnapshot } from "../shared/usage.ts";
import { isUsableProvider } from "./installed.ts";
import { toSnapshot } from "./native-usage.ts";
import { daemonAddress } from "./paseo-home.ts";
import { withTimeLimit } from "./time-limit.ts";

/** Hooks wait for these answers. The client itself keeps trying to connect for as long as it is open. */
const ANSWER_MS = 5_000;

export type Delivery = "steer" | "queue";

export interface SwitchTarget {
  provider: string;
  model: string;
  modeId?: string;
  effort?: string;
}

export type ProviderMode = PaseoAgent["availableModes"][number];

export interface GuardDaemon {
  connect(): Promise<void>;
  connected(): boolean;
  close(): Promise<void>;
  hostUsage(): Promise<UsageSnapshot>;
  /**
   * The quota this agent spends, or null when Paseo says "Unknown agent". Paseo says that for an
   * agent that is not loaded as well as for one that does not exist, so null means "no reading
   * now", never "the agent is gone".
   */
  agentUsage(agentId: string): Promise<UsageProvider[] | null>;
  agent(agentId: string): Promise<PaseoAgent | null>;
  runningAgents(): Promise<PaseoAgent[]>;
  commands(agentId: string): Promise<string[]>;
  send(agentId: string, text: string, delivery: Delivery): Promise<void>;
  switchProvider(agentId: string, target: SwitchTarget, text: string): Promise<void>;
  providers(): Promise<Array<{ id: string; label: string; usable: boolean }>>;
  /** The permission modes of a provider in a folder. Rejects when Paseo cannot list them. */
  modes(provider: string, cwd: string): Promise<ProviderMode[]>;
}

/** A saved schedule that starts a new agent. Its prompt and its other texts are left out on purpose. */
export interface SavedSchedule {
  id: string;
  name: string | null;
  provider: string;
  model: string | null;
  paused: boolean;
  nextRunAt: string | null;
}

export type InstalledPlugin = Pick<PluginListItem, "id" | "path" | "enabled" | "status">;

/** Whether a provider switch failed only because Paseo still counts the agent as running. */
export function refusedWhileRunning(error: unknown): boolean {
  return error instanceof Error && /^Cannot switch provider while agent \S+ is running$/.test(error.message);
}

/** Whether a call failed without an answer after it was sent, so that Paseo may have acted on it. */
export function outcomeUnknown(error: unknown): boolean {
  return error instanceof DaemonConnectionError
    && (error.outcome === "unknown" || error.code === "DAEMON_REQUEST_TIMEOUT");
}

/** The daemon client calls the adapter makes. */
export type DaemonCalls = Pick<
  DaemonClient,
  | "connect"
  | "close"
  | "getConnectionState"
  | "listUsageReports"
  | "fetchAgent"
  | "listCommands"
  | "sendMessage"
  | "switchAgentProvider"
  | "getProvidersSnapshot"
  | "listProviderModes"
  | "listPlugins"
  | "scheduleList"
  | "scheduleUpdate"
> & {
  // Without the subscribe overload, which the adapter never calls.
  fetchAgents(options: PaseoAgentListOptions): Promise<PaseoAgentListResult>;
};

export function daemonClient(): DaemonClient {
  return new DaemonClient({
    // Only a name: each attempt reads the address again, because the daemon may not be ready yet.
    url: "ws://paseo/ws",
    transportFactory: (attempt) => createHostTransportFactory(daemonAddress())(attempt),
    clientId: "staff-level-paseo-guard",
    clientType: "cli",
    connectTimeoutMs: 5_000,
    reconnect: { enabled: true, baseDelayMs: 1_000, maxDelayMs: 30_000 },
  });
}

export class PaseoDaemon implements GuardDaemon {
  private readonly client: DaemonCalls;
  private readonly answerMs: number;

  constructor(client: DaemonCalls = daemonClient(), answerMs = ANSWER_MS) {
    this.client = client;
    this.answerMs = answerMs;
  }

  /** Rejects without a connection in time. A later call finds the connection made since then. */
  async connect(): Promise<void> {
    if (!this.connected()) await withTimeLimit(this.client.connect(), this.answerMs);
  }

  connected(): boolean {
    return this.client.getConnectionState().status === "connected";
  }

  close(): Promise<void> {
    return this.client.close();
  }

  /** The plugins installed in Paseo, running or not. */
  async plugins(): Promise<InstalledPlugin[]> {
    await this.connect();
    return withTimeLimit(this.client.listPlugins(), this.answerMs);
  }

  /**
   * Those that can still run. An error from Paseo could quote a schedule, whose prompt must reach no
   * log and no agent, so it is not passed on here or below.
   */
  async newAgentSchedules(): Promise<SavedSchedule[]> {
    await this.connect();
    const { schedules, error } = await withTimeLimit(this.client.scheduleList(), this.answerMs)
      .catch(() => ({ schedules: [], error: "no answer" }));
    if (error) throw new Error("Paseo did not list the schedules.");
    return schedules.flatMap(({ id, name, status, nextRunAt, target }) => {
      if (target.type !== "new-agent" || status === "completed") return [];
      const { provider, model } = target.config;
      return [{ id, name, provider, model: model ?? null, paused: status === "paused", nextRunAt }];
    });
  }

  /** Paseo changes only the fields it is sent, so the rest of the schedule stays as it is. */
  async setScheduleModel(id: string, model: string): Promise<void> {
    await this.connect();
    const saved = await withTimeLimit(this.client.scheduleUpdate({ id, newAgentConfig: { model } }), this.answerMs)
      .then(({ schedule }) => schedule?.target.type === "new-agent" && schedule.target.config.model === model, () => false);
    if (!saved) throw new Error(`Paseo did not change the schedule. Look at it, or run: paseo schedule update ${id} --model ${model}`);
  }

  async hostUsage(): Promise<UsageSnapshot> {
    const { reports } = await this.client.listUsageReports({});
    return toSnapshot(reports, new Date().toISOString());
  }

  async agentUsage(agentId: string): Promise<UsageProvider[] | null> {
    try {
      const { reports } = await this.client.listUsageReports({ agentId });
      return toSnapshot(reports, new Date().toISOString()).providers;
    } catch (error) {
      if (error instanceof Error && error.message === `Unknown agent: ${agentId}`) return null;
      throw error;
    }
  }

  async agent(agentId: string): Promise<PaseoAgent | null> {
    return (await this.client.fetchAgent({ agentId }))?.agent ?? null;
  }

  async runningAgents(): Promise<PaseoAgent[]> {
    const agents: PaseoAgent[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.client.fetchAgents({
        scope: "active",
        filter: { statuses: ["running"], includeArchived: false },
        page: { limit: 100, cursor },
      });
      agents.push(...page.entries.map((entry) => entry.agent));
      cursor = page.pageInfo.nextCursor ?? undefined;
    } while (cursor);
    return agents;
  }

  async commands(agentId: string): Promise<string[]> {
    const { commands } = await this.client.listCommands({ agentId });
    return commands.map((command) => command.name);
  }

  async send(agentId: string, text: string, delivery: Delivery): Promise<void> {
    await this.client.sendMessage(agentId, text, { activeTurnBehavior: delivery });
  }

  async switchProvider(agentId: string, { provider, model, modeId, effort }: SwitchTarget, text: string): Promise<void> {
    await this.client.switchAgentProvider(agentId, {
      provider,
      model,
      ...(modeId ? { modeId } : {}),
      ...(effort ? { thinkingOptionId: effort } : {}),
      text,
    });
  }

  async modes(provider: string, cwd: string): Promise<ProviderMode[]> {
    const { modes, error } = await withTimeLimit(this.client.listProviderModes(provider, { cwd }), this.answerMs);
    if (error) throw new Error(error);
    return modes ?? [];
  }

  async providers(): Promise<Array<{ id: string; label: string; usable: boolean }>> {
    const { entries } = await this.client.getProvidersSnapshot();
    return entries.map((entry) => ({
      id: entry.provider,
      label: entry.label ?? entry.provider,
      usable: isUsableProvider(entry),
    }));
  }
}
