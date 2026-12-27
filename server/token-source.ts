// The plugin's token totals as a card in Paseo's Usage window.
import type { UsageDetail, UsageReport, UsageSourceRegistration } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { compact } from "../shared/format.ts";
import type { TokenSummary } from "../shared/spend.ts";
import { TOKEN_SOURCE_ID } from "./native-usage.ts";
import { withTimeLimit } from "./time-limit.ts";

interface TokenSourceDeps {
  /** False while the plugin waits, so that it shows no card. */
  active(): Promise<boolean>;
  scanned(): boolean;
  firstScan(): Promise<void>;
  failure(): string | null;
  summary(): Promise<TokenSummary>;
  waiting(): Promise<number>;
  /** The name that Paseo gives a model, or its id. */
  modelName(id: string): Promise<string>;
}

// Paseo stops a fetch after 20 seconds, and the totals are read after this wait.
const FIRST_SCAN_WAIT_MS = 8_000;
const MODEL_NAME_WAIT_MS = 5_000;

function detailsOf({ providers, topModel, notCounted }: TokenSummary, waiting: number): UsageDetail[] {
  const details: UsageDetail[] = providers.map(({ provider, label, tokens }) => ({
    id: `provider_${provider}`,
    label: `${label}, 30 days`,
    value: compact(tokens),
  }));
  if (topModel !== null) details.push({ id: "top_model", label: "Top model, 30 days", value: topModel });
  if (notCounted.length > 0) details.push({ id: "not_counted", label: "Not counted", value: notCounted.join(", ") });
  details.push({ id: "excludes", label: "Excludes", value: "Cache reads" });
  if (waiting > 0) details.push({ id: "waiting", label: "Agents waiting for reset", value: String(waiting) });
  return details;
}

function reportOf(summary: TokenSummary, waiting: number): UsageReport {
  return {
    status: "available",
    windows: [],
    balances: summary.periods.map(({ id, label, tokens }) => ({ id, label, used: tokens, unit: "tokens" })),
    details: detailsOf(summary, waiting),
  };
}

async function atMost(ms: number, work: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

export function createTokenSource(deps: TokenSourceDeps): UsageSourceRegistration {
  const named = async (summary: TokenSummary): Promise<TokenSummary> => {
    const { topModel } = summary;
    if (topModel === null) return summary;
    // The totals are worth showing without the name.
    return { ...summary, topModel: await withTimeLimit(deps.modelName(topModel), MODEL_NAME_WAIT_MS).catch(() => topModel) };
  };
  return {
    id: TOKEN_SOURCE_ID,
    label: "Token usage",
    icon: "icon.svg",
    providers: ["claude", "codex", "opencode", "pi", "omp"],
    input: z.object({}),
    cacheTtlMs: 60_000,
    discover: async (scope) => (scope.kind === "global" && await deps.active() ? [{ key: "local", input: {} }] : []),
    async fetch() {
      if (!deps.scanned()) await atMost(FIRST_SCAN_WAIT_MS, deps.firstScan());
      if (!deps.scanned() && deps.failure() !== null) {
        return {
          status: "error",
          error: "The usage database cannot be opened, so nothing is counted. The plugin tries again every minute. Its settings show the cause.",
        };
      }
      if (!deps.scanned()) {
        return { status: "error", error: "Token usage is still being counted. Totals appear after the first scan." };
      }
      try {
        return reportOf(await named(await deps.summary()), await deps.waiting());
      } catch (error) {
        // Paseo would print a thrown message on the card, and file system messages name paths.
        console.error("[staff-level-paseo] cannot read token usage for the usage card", error);
        return { status: "error", error: "Token usage could not be read. The daemon log has the cause." };
      }
    },
  };
}
