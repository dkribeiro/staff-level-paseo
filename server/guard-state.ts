import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import {
  automationConfigSchema,
  automationStatusSchema,
  defaultAutomationConfig,
  type AutomationConfig,
} from "../shared/automation.ts";

const handoffSchema = automationStatusSchema.shape.handoffs.element;
const decisionSchema = automationStatusSchema.shape.decisions.element;

type Handoff = z.output<typeof handoffSchema>;
type Decision = z.output<typeof decisionSchema>;

const phaseSchema = z.enum(["pause-requested", "pausing", "compact-requested", "compacting", "paused"]);

export interface WaitingAgent {
  agentId: string;
  provider: string;
  reason: "early" | "limit";
  phase: z.output<typeof phaseSchema>;
  reportId?: string;
  /** For an early pause: the window that caused it. An older version did not save it. */
  windowId?: string;
  turnId?: string | null;
  pausedAt: string;
  resumeAfter?: string;
  /** For a limit stop: whether `resumeAfter` is a reset, and not only the time of the next try. */
  resetKnown?: boolean;
  retries: number;
}

export interface GuardState {
  config: AutomationConfig;
  waiting: WaitingAgent[];
  lastResumes: Record<string, { at: string; retries: number }>;
  handoffs: Handoff[];
  decisions: Decision[];
}

const waitingSchema: z.ZodType<WaitingAgent> = z.object({
  agentId: z.string(),
  provider: z.string(),
  reason: z.enum(["early", "limit"]),
  phase: phaseSchema,
  reportId: z.string().optional(),
  windowId: z.string().optional(),
  turnId: z.string().nullable().optional(),
  pausedAt: z.string(),
  resumeAfter: z.string().optional(),
  resetKnown: z.boolean().optional(),
  retries: z.number().int().nonnegative(),
});

const pausedAgentSchema = z.object({
  agentId: z.string(),
  providerId: z.string(),
  phase: phaseSchema,
  turnId: z.string().nullable().optional(),
  pausedAt: z.string(),
  resumeAfter: z.string().optional(),
});

// The routers are gone, so what an older file holds about them is dropped before it is validated.
function onRouter(provider: unknown): boolean {
  return typeof provider === "string" && provider.startsWith("ai-router");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withoutRouterSwitches(config: unknown): unknown {
  if (!isRecord(config) || !isRecord(config.providers)) return config;
  const providers = Object.fromEntries(Object.entries(config.providers).filter(([id]) => !onRouter(id)));
  return { ...config, providers };
}

function withoutRouterAgents<T extends z.ZodType>(schema: T, providerKey: "provider" | "providerId") {
  return z.preprocess(
    (agents) => Array.isArray(agents)
      ? agents.filter((agent) => !(isRecord(agent) && onRouter(agent[providerKey])))
      : agents,
    z.array(schema),
  );
}

const sharedShape = {
  config: z.preprocess(withoutRouterSwitches, automationConfigSchema),
  handoffs: z.array(handoffSchema).default([]),
  decisions: z.array(decisionSchema).default([]),
};

const savedStateSchema = z.discriminatedUnion("version", [
  z.object({
    ...sharedShape,
    version: z.literal(1),
    pausedAgents: withoutRouterAgents(pausedAgentSchema, "providerId"),
  }),
  z.object({
    ...sharedShape,
    version: z.literal(2),
    waiting: withoutRouterAgents(waitingSchema, "provider"),
    lastResumes: z.record(z.string(), z.object({ at: z.string(), retries: z.number().int().nonnegative() })),
  }),
]);

/** Reads a saved file's content, of this version or the one before it. Throws when it cannot. */
export function parseState(saved: unknown): GuardState {
  const state = savedStateSchema.parse(saved);
  const { config, handoffs, decisions } = state;
  if (state.version === 2) {
    return { config, waiting: state.waiting, lastResumes: state.lastResumes, handoffs, decisions };
  }
  const waiting = state.pausedAgents.map(({ providerId, ...paused }): WaitingAgent => ({
    ...paused,
    provider: providerId,
    reason: "limit",
    retries: 0,
  }));
  return { config, waiting, lastResumes: {}, handoffs, decisions };
}

function emptyState(): GuardState {
  return {
    config: structuredClone(defaultAutomationConfig),
    waiting: [],
    lastResumes: {},
    handoffs: [],
    decisions: [],
  };
}

function missingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function serialize({ config, waiting, lastResumes, handoffs, decisions }: GuardState): string {
  return `${JSON.stringify({ version: 2, config, waiting, lastResumes, handoffs, decisions }, null, 2)}\n`;
}

export class StateFile {
  private readonly path: string;
  private unreadable: string | null = null;
  private writes: Promise<void> = Promise.resolve();

  constructor(path: string) {
    this.path = path;
  }

  /** Why the file on disk could not be read. While set, `save` leaves the file alone. */
  get blocked(): string | null {
    return this.unreadable;
  }

  async load(): Promise<GuardState> {
    try {
      const state = parseState(JSON.parse(await readFile(this.path, "utf8")));
      this.unreadable = null;
      return state;
    } catch (error) {
      this.unreadable = missingFile(error) ? null : error instanceof Error ? error.message : String(error);
      return emptyState();
    }
  }

  save(state: GuardState): Promise<void> {
    const content = serialize(state);
    return this.enqueue(async () => {
      if (this.unreadable === null) await this.write(content);
    });
  }

  /** The user's explicit save: an unreadable file is moved aside, then overwritten. */
  replace(state: GuardState): Promise<void> {
    const content = serialize(state);
    return this.enqueue(async () => {
      if (this.unreadable !== null) await this.moveAside();
      await this.write(content);
      this.unreadable = null;
    });
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    this.writes = this.writes.catch(() => undefined).then(task);
    return this.writes;
  }

  private async moveAside(): Promise<void> {
    try {
      await rename(this.path, `${this.path}.unreadable`);
    } catch (error) {
      if (!missingFile(error)) throw error;
    }
  }

  private async write(content: string): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temporaryPath = `${this.path}.${process.pid}.tmp`;
    await writeFile(temporaryPath, content, { mode: 0o600 });
    await rename(temporaryPath, this.path);
  }
}
