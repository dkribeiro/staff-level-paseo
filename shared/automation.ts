import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const handoffConfigSchema = z.object({
  handOffStopped: z.boolean(),
  continueOn: z.string().default(""),
  mode: z.string().default(""),
  effort: z.string().default(""),
});

const defaultHandoffConfig = {
  handOffStopped: false,
  continueOn: "",
  mode: "",
  effort: "",
};

export const liteConfigSchema = z.object({
  tools: z.string().min(1),
  /** The provider/model of a lite agent that names none. Empty until the user chooses one. */
  defaultProvider: z.string(),
  bypassPermissions: z.boolean(),
});

export const defaultLiteConfig = {
  tools: "Read,Grep,Glob,Bash,ToolSearch",
  defaultProvider: "",
  bypassPermissions: false,
};

export const automationConfigSchema = z.object({
  enabled: z.boolean(),
  thresholdPct: z.number().int().min(1).max(100),
  compactAfterPause: z.boolean(),
  providers: z.record(z.string(), z.boolean()),
  longestEarlyPauseHours: z.number().int().min(1).max(24).default(6),
  handoff: handoffConfigSchema.default(defaultHandoffConfig),
  lite: liteConfigSchema.default(defaultLiteConfig),
  pacing: z.object({ enabled: z.boolean() }).default({ enabled: true }),
});

export const defaultAutomationConfig: AutomationConfig = {
  enabled: true,
  thresholdPct: 90,
  compactAfterPause: false,
  providers: {},
  longestEarlyPauseHours: 6,
  handoff: defaultHandoffConfig,
  lite: defaultLiteConfig,
  pacing: { enabled: true },
};

/** Every provider is on until it is switched off. */
export function providerOn(config: AutomationConfig, provider: string): boolean {
  return config.providers[provider] !== false;
}

export const automationStatusSchema = z.object({
  connected: z.boolean(),
  lastCheckAt: z.string().nullable(),
  nextCheckAt: z.string().nullable(),
  /** Agents that have stopped. One that was asked to pause and still works is not here yet. */
  waitingAgents: z.array(z.object({
    agentId: z.string(),
    title: z.string().nullable(),
    /** Null when nothing resumes it, because its provider or all monitoring is switched off. */
    resumeAfter: z.string().nullable(),
  })),
  handoffs: z.array(z.object({
    fromAgentId: z.string(),
    toAgentId: z.string(),
    fromProvider: z.string(),
    toProvider: z.string(),
    at: z.string(),
  })),
  decisions: z.array(z.object({
    agentId: z.string(),
    kind: z.enum(["compact", "handoff"]),
    reason: z.string(),
    outcome: z.string(),
    at: z.string(),
  })),
  lastError: z.string().nullable(),
});

export const automationSnapshotSchema = z.object({
  config: automationConfigSchema,
  status: automationStatusSchema,
});

export const readAutomationRpc = defineRpc({
  name: "staff-level-paseo.automation.read",
  input: z.object({}),
  output: automationSnapshotSchema,
});

export const saveAutomationRpc = defineRpc({
  name: "staff-level-paseo.automation.save",
  input: z.object({ config: automationConfigSchema }),
  output: automationSnapshotSchema,
});

export type AutomationConfig = z.output<typeof automationConfigSchema>;
export type StoppedAgent = AutomationSnapshot["status"]["waitingAgents"][number];
export type AutomationSnapshot = z.output<typeof automationSnapshotSchema>;
