import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const tokensSchema = z.object({
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
  calls: z.number(),
  costUsd: z.number(),
  unpricedCalls: z.number(),
});

export const spendRowSchema = z.object({
  label: z.string(),
  tokens: tokensSchema,
});

export const providerRowSchema = z.object({
  /** Paseo's id, or the account that a harness names. */
  provider: z.string(),
  /** Whether the sessions belong to agents of Paseo. */
  inPaseo: z.boolean(),
  tokens: tokensSchema,
});

export const toolRowSchema = z.object({
  name: z.string(),
  calls: z.number(),
  /** Calls known to have failed. */
  failed: z.number(),
  /** Null when no call has a recorded duration of its own. */
  medianMs: z.number().nullable(),
});

export const agentRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  provider: z.string(),
  models: z.array(z.string()),
  skills: z.array(z.string()),
  tools: z.array(z.string()),
  tokens: tokensSchema,
  turns: z.number(),
  /** The time of the turns that have one; null when none has. */
  turnMs: z.number().nullable(),
  toolCalls: z.number(),
  failedCalls: z.number(),
});

export const spendReportSchema = z.object({
  status: z.enum(["scanning", "ready"]),
  scannedFiles: z.number(),
  totalFiles: z.number(),
  generatedAt: z.string(),
  pricesFetchedAt: z.string().nullable(),
  /** Why nothing new is counted now. */
  problem: z.string().nullable(),
  /** The first day with an event that only this plugin records. */
  pacingSince: z.string().nullable(),
  pacing: z.array(z.object({
    day: z.string(),
    limitStops: z.number(),
    guardPauses: z.number(),
    resumes: z.number(),
    agentCompactions: z.number(),
    agentHandoffs: z.number(),
    autoHandoffs: z.number(),
    routed: z.number(),
    autoCompactions: z.number(),
    manualCompactions: z.number(),
    heartbeats: z.number(),
    calls: z.number(),
    tokensPerCall: z.number().nullable(),
  })),
  lastCheck: z.object({
    at: z.string(),
    files: z.number(),
    /** Sources that could not be read. */
    failed: z.number(),
    changedFiles: z.number(),
    bytes: z.number(),
    calls: z.number(),
    ms: z.number(),
  }).nullable(),
  totals: tokensSchema,
  byProvider: z.array(providerRowSchema),
  byModel: z.array(spendRowSchema),
  bySkill: z.array(spendRowSchema),
  bySubagent: z.array(spendRowSchema),
  byMode: z.array(spendRowSchema),
  byProject: z.array(spendRowSchema),
  byTool: z.array(toolRowSchema),
  byBashCommand: z.array(toolRowSchema),
  /** Whole command lines, with their secrets masked. */
  commandLines: z.array(toolRowSchema),
  skillCalls: z.array(toolRowSchema),
  subagentCalls: z.array(toolRowSchema),
  activity: z.object({
    toolCalls: z.number(),
    failedCalls: z.number(),
    turns: z.number(),
    turnMs: z.number().nullable(),
    medianTurnMs: z.number().nullable(),
  }),
  agents: z.array(agentRowSchema),
});

export const readSpendRpc = defineRpc({
  name: "staff-level-paseo.spend",
  input: z.object({ days: z.number().int().nonnegative() }),
  output: spendReportSchema,
});

/** Tokens without cache reads, for the usage card and the sidebar popover. */
export const tokenSummarySchema = z.object({
  status: z.enum(["scanning", "failed", "ready"]),
  periods: z.array(z.object({ id: z.string(), label: z.string(), tokens: z.number() })),
  /** The longest period, by provider. */
  providers: z.array(z.object({
    /** The account's id, as the breakdown's rows have it. */
    provider: z.string(),
    label: z.string(),
    tokens: z.number(),
  })),
  topModel: z.string().nullable(),
  notCounted: z.array(z.string()),
});

export const readTokenSummaryRpc = defineRpc({
  name: "staff-level-paseo.token-summary",
  input: z.object({}),
  output: tokenSummarySchema,
});

export type TokenSummary = z.output<typeof tokenSummarySchema>;
export type Tokens = z.output<typeof tokensSchema>;
export type SpendRow = z.output<typeof spendRowSchema>;
export type ProviderRow = z.output<typeof providerRowSchema>;
export type ToolRow = z.output<typeof toolRowSchema>;
export type AgentRow = z.output<typeof agentRowSchema>;
export type SpendReport = z.output<typeof spendReportSchema>;
