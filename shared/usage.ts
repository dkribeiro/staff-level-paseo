import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const usageWindowSchema = z.object({
  id: z.string(),
  label: z.string(),
  usedPct: z.number().nullable(),
  remainingPct: z.number().nullable(),
  resetsAt: z.string().nullable(),
  durationMinutes: z.number().nullable().optional(),
  runsOutAt: z.string().nullable().optional(),
  tone: z.enum(["ok", "warning", "danger"]),
  accountWide: z.boolean().default(true),
  scope: z.string().nullable().default(null),
});

export const usageBalanceSchema = z.object({
  id: z.string(),
  label: z.string(),
  used: z.number().nullable(),
  remaining: z.number().nullable(),
  limit: z.number().nullable(),
  unit: z.enum(["usd", "credits", "requests", "tokens"]),
  resetsAt: z.string().nullable(),
  tone: z.enum(["ok", "warning", "danger"]),
});

export const usageProviderSchema = z.object({
  id: z.string(),
  label: z.string(),
  planLabel: z.string().nullable(),
  observedAt: z.string().nullable().optional(),
  status: z.enum(["available", "stale", "unavailable"]),
  windows: z.array(usageWindowSchema),
  balances: z.array(usageBalanceSchema).default([]),
  error: z.string().nullable(),
});

export const usageSnapshotSchema = z.object({
  fetchedAt: z.string(),
  providers: z.array(usageProviderSchema),
});

export const installedProvidersRpc = defineRpc({
  name: "staff-level-paseo.installed-providers",
  input: z.object({}),
  output: z.array(z.object({ id: z.string(), label: z.string() })),
});

export type UsageProvider = z.output<typeof usageProviderSchema>;
export type UsageBalance = z.output<typeof usageBalanceSchema>;
export type UsageSnapshot = z.output<typeof usageSnapshotSchema>;
export type UsageWindow = z.output<typeof usageWindowSchema>;
