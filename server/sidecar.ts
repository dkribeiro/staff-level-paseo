// Records the turns and tool calls of providers whose transcripts the plugin cannot read, from Paseo's own timeline.
import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { TimelineItem } from "./limit-stop.ts";
import type { SpendScanner } from "./spend.ts";
import { hasTranscriptReader } from "./spend.ts";
import type { CallOutcome, ToolCall, TurnOutcome } from "./transcripts.ts";
import { findTurn } from "./turn-items.ts";

type Timeline = ReturnType<PaseoApi["agents"]["ref"]>["timeline"];
type TimelineEvent = Parameters<Parameters<Timeline["subscribe"]>[0]>[0];
type ToolCallItem = Extract<TimelineItem, { type: "tool_call" }>;

interface TimelinePage {
  entries: ReadonlyArray<{ item: TimelineItem; turnId?: string; timestamp: string }>;
  hasOlder: boolean;
  startCursor: NonNullable<Parameters<Timeline["refetch"]>[0]>["cursor"] | null;
  agent: {
    model: string | null;
    runtimeInfo?: { model?: string | null };
    persistence: { sessionId: string } | null;
  } | null;
}

/** The part of Paseo's API that this uses. */
export interface SidecarPaseo {
  agents: {
    ref(agentId: string): {
      timeline: {
        refetch(options: Parameters<Timeline["refetch"]>[0]): Promise<TimelinePage>;
        subscribe(listener: (event: TimelineEvent) => void): () => unknown;
      };
    };
  };
}

type SidecarAgent = Pick<PluginHookAgent, "id" | "provider" | "cwd">;

interface SidecarOptions {
  paseo: SidecarPaseo;
  spend: Pick<SpendScanner, "recordSidecarTurn">;
  now?: () => number;
}

interface Watch {
  turnId: string | null;
  startedAt: number;
  /** When each call was first seen. The finished timeline keeps only a call's last change. */
  callStarts: Map<string, number>;
  end: () => void;
}

const OUTCOMES: Record<PluginTurnOutcome["kind"], TurnOutcome> = { completed: "completed", failed: "failed", canceled: "canceled" };
const FAILED: Record<string, boolean | undefined> = { completed: false, failed: true };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toolCall(item: ToolCallItem, at: number): ToolCall {
  const { detail, mcp } = item;
  return {
    id: item.callId,
    at,
    tool: mcp ? `mcp__${mcp.server}__${mcp.tool}` : item.name,
    command: detail.type === "shell" ? detail.command : null,
    // No provider's timeline marks a call as a skill.
    skill: null,
    subagent: detail.type === "sub_agent" ? { type: detail.subAgentType ?? null, model: null } : null,
  };
}

export class Sidecar {
  private readonly paseo: SidecarPaseo;
  private readonly spend: SidecarOptions["spend"];
  private readonly now: () => number;
  private readonly watches = new Map<string, Watch>();

  constructor({ paseo, spend, now = Date.now }: SidecarOptions) {
    this.paseo = paseo;
    this.spend = spend;
    this.now = now;
  }

  async onTurnStarted(agent: SidecarAgent, turnId: string | null): Promise<void> {
    if (hasTranscriptReader(agent.provider)) return;
    this.release(agent.id);
    const callStarts = new Map<string, number>();
    const watch: Watch = { turnId, startedAt: this.now(), callStarts, end: () => {} };
    this.watches.set(agent.id, watch);
    try {
      const unsubscribe = this.paseo.agents.ref(agent.id).timeline.subscribe((message) => {
        if (message.event.type !== "timeline" || message.event.item.type !== "tool_call" || !("timestamp" in message)) return;
        const { callId } = message.event.item;
        const at = Date.parse(message.timestamp);
        if (!callStarts.has(callId) && Number.isFinite(at)) callStarts.set(callId, at);
      });
      watch.end = () => void unsubscribe();
    } catch (error) {
      console.error(`[staff-level-paseo] cannot follow the timeline of ${agent.provider}, so its calls have no duration: ${errorText(error)}`);
    }
  }

  /** Never rejects: a turn that cannot be recorded must not disturb the other work of the hook. */
  async onTurnEnded(agent: SidecarAgent, turnId: string | null, outcome: PluginTurnOutcome): Promise<void> {
    if (hasTranscriptReader(agent.provider)) return;
    const endedAt = this.now();
    const current = this.watches.get(agent.id);
    const watch = current && current.turnId === turnId ? current : null;
    const page = await this.read(agent.id, turnId, watch?.startedAt ?? 0);
    // The next turn can have started during the read, with a watch of its own.
    if (watch && this.watches.get(agent.id) === watch) this.release(agent.id);
    const startedAt = watch?.startedAt ?? null;
    try {
      await this.spend.recordSidecarTurn({
        agentId: agent.id,
        sessionId: page?.agent?.persistence?.sessionId ?? null,
        cwd: agent.cwd,
        turn: {
          id: turnId ?? `ended:${endedAt}`,
          startedAt,
          endedAt,
          durationMs: null,
          outcome: OUTCOMES[outcome.kind],
          model: page?.agent?.runtimeInfo?.model ?? page?.agent?.model ?? null,
        },
        calls: this.calls(page, turnId, watch),
      });
    } catch (error) {
      console.error(`[staff-level-paseo] cannot record a turn of ${agent.provider}: ${errorText(error)}`);
    }
  }

  stop(): void {
    for (const agentId of [...this.watches.keys()]) this.release(agentId);
  }

  private calls(page: TimelinePage | null, turnId: string | null, watch: Watch | null): Array<{ call: ToolCall; outcome: CallOutcome }> {
    const found: Array<{ call: ToolCall; outcome: CallOutcome }> = [];
    for (const { item, turnId: itsTurn, timestamp } of page?.entries ?? []) {
      if (item.type !== "tool_call" || (turnId !== null && itsTurn !== turnId)) continue;
      const lastChange = Date.parse(timestamp) || 0;
      const seenAt = watch?.callStarts.get(item.callId) ?? null;
      const failed = FAILED[item.status] ?? null;
      const ended = seenAt !== null && item.status !== "running";
      found.push({
        call: toolCall(item, seenAt ?? lastChange),
        outcome: { id: item.callId, endedAt: ended && lastChange > seenAt ? lastChange : null, durationMs: null, failed },
      });
    }
    return found;
  }

  /** The page with the turn, and the agent as it was on the latest page when that one has none. */
  private async read(agentId: string, turnId: string | null, startedAt: number): Promise<TimelinePage | null> {
    const { timeline } = this.paseo.agents.ref(agentId);
    try {
      const { page, latest } = await findTurn((options) => timeline.refetch(options), turnId, startedAt);
      return { ...page, agent: page.agent ?? latest.agent };
    } catch (error) {
      console.error(`[staff-level-paseo] cannot read the turn's timeline: ${errorText(error)}`);
      return null;
    }
  }

  private release(agentId: string): void {
    this.watches.get(agentId)?.end();
    this.watches.delete(agentId);
  }
}
