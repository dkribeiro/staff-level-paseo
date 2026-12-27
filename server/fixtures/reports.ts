// Usage reports as Paseo 0.22.4 returns them, one per quota source, with no real account or report id.
// Where a source passes a vendor's ids and names through, the values are those of its own tests.
import type { ReportEntry } from "../native-usage.ts";

const fetchedAt = "2026-12-25T14:00:00.000Z";
const successfulAt = "2026-12-25T14:00:01.000Z";
const sessionReset = "2026-12-25T17:40:00.000Z";
const weeklyReset = "2026-12-27T06:00:00.000Z";
const monthlyReset = "2027-01-01T00:00:00.000Z";

function entry(
  sourceId: string,
  sourceLabel: string,
  report: ReportEntry["report"],
): ReportEntry {
  return { id: `report-${sourceId}`, sourceId, sourceLabel, icon: "icon.svg", account: {}, fetchedAt, successfulAt, report };
}

// `paseo usage ls --json`; source plugins/claude-usage-source/server/usage.ts
export const claude = entry("claude", "Claude", {
  status: "available",
  planLabel: "Pro",
  windows: [
    { id: "five_hour", label: "Session", shortLabel: "5h", summary: true, usedPct: 34, remainingPct: 66, resetsAt: sessionReset, durationSeconds: 18000, tone: "ok" },
    { id: "weekly", label: "Weekly", shortLabel: "wk", summary: true, usedPct: 17, remainingPct: 83, resetsAt: weeklyReset, durationSeconds: 604800, tone: "ok" },
    { id: "weekly_model_fable", label: "Weekly · Fable", shortLabel: "wk Fable", usedPct: 0, remainingPct: 100, resetsAt: "2026-12-27T06:00:00+00:00", durationSeconds: 604800, tone: "ok" },
  ],
  balances: [],
  details: [{ id: "extra_usage", label: "Extra usage", value: "Disabled" }],
});

// `paseo usage ls --json`; source plugins/cursor-usage-source/server/usage.ts
export const cursor: ReportEntry = {
  ...entry("cursor", "Cursor", {
    status: "available",
    windows: [
      { id: "plan_usage", label: "Total", summary: true, usedPct: 0, remainingPct: 100, resetsAt: "2027-01-09T12:00:00.000Z", tone: "ok" },
      { id: "cursor_usage", label: "Cursor", usedPct: 0, remainingPct: 100, resetsAt: "2027-01-09T12:00:00.000Z", tone: "ok" },
      { id: "third_party_usage", label: "Third Party", usedPct: 0, remainingPct: 100, resetsAt: "2027-01-09T12:00:00.000Z", tone: "ok" },
    ],
    balances: [],
    details: [],
  }),
  defaultEnabled: false,
};

// `paseo usage ls --json`; source plugins/opencode-go-usage-source/server/usage.ts
export const openCodeGo = entry("opencode-go", "OpenCode Go", {
  status: "available",
  planLabel: "Go",
  windows: [
    { id: "rolling", label: "Rolling", shortLabel: "", usedPct: 0.25, remainingPct: 99.75, resetsAt: "2026-12-25T18:00:00.000Z", tone: "ok" },
    { id: "weekly", label: "Weekly", shortLabel: "wk", usedPct: 0.125, remainingPct: 99.875, resetsAt: "2026-12-28T00:00:00.000Z", tone: "ok" },
    { id: "monthly", label: "Monthly", shortLabel: "mo", usedPct: 40.5, remainingPct: 59.5, resetsAt: "2026-12-26T12:00:00.000Z", tone: "ok" },
  ],
});

// plugins/antigravity-provider/server/usage.ts
export const antigravity: ReportEntry = {
  ...entry("antigravity", "Antigravity", {
    status: "available",
    windows: [
      { id: "gemini-5h", label: "Gemini · 5h", shortLabel: "Gemini 5h", usedPct: 40, remainingPct: 60, resetsAt: sessionReset, durationSeconds: 18000, tone: "ok" },
      { id: "gemini-weekly", label: "Gemini · Weekly", shortLabel: "Gemini wk", summary: true, usedPct: 30, remainingPct: 70, resetsAt: weeklyReset, durationSeconds: 604800, tone: "ok" },
      { id: "3p-5h", label: "Claude and GPT · 5h", shortLabel: "Claude and GPT 5h", usedPct: 0, remainingPct: 100, resetsAt: null, durationSeconds: 18000, tone: "ok" },
      { id: "3p-weekly", label: "Claude and GPT · Weekly", shortLabel: "Claude and GPT wk", summary: true, usedPct: 0, remainingPct: 100, resetsAt: null, durationSeconds: 604800, tone: "ok" },
    ],
  }),
  refresh: "manual",
};

// plugins/codex-usage-source/server/usage.ts
export const codex = entry("codex", "Codex", {
  status: "available",
  planLabel: "plus",
  windows: [
    { id: "five_hour", label: "5-hour", shortLabel: "5h", summary: true, usedPct: 30, remainingPct: 70, resetsAt: sessionReset, durationSeconds: 18000, tone: "ok" },
    { id: "weekly", label: "Weekly", shortLabel: "wk", summary: true, usedPct: 92, remainingPct: 8, resetsAt: weeklyReset, durationSeconds: 604800, tone: "danger" },
    { id: "limit:codex_bengalfox:five_hour", label: "GPT-5.3-Codex-Spark · 5-hour", shortLabel: "GPT-5.3-Codex-Spark 5h", usedPct: 0, remainingPct: 100, resetsAt: sessionReset, durationSeconds: 18000, tone: "ok" },
    { id: "code_review:weekly", label: "Code review · Weekly", shortLabel: "Code review wk", usedPct: 10, remainingPct: 90, resetsAt: weeklyReset, durationSeconds: 604800, tone: "ok" },
  ],
  balances: [{ id: "credits", label: "Credits", shortLabel: "cr", remaining: 12.5, unit: "credits", tone: "ok" }],
  details: [],
});

// plugins/copilot-usage-source/server/usage.ts
export const copilot = entry("copilot", "GitHub Copilot", {
  status: "available",
  planLabel: "individual",
  windows: [
    { id: "premium_interactions", label: "Premium requests", usedPct: 25, remainingPct: 75, resetsAt: monthlyReset },
    { id: "chat", label: "Chat credits", usedPct: 5, remainingPct: 95, resetsAt: monthlyReset },
    { id: "completions", label: "Inline completions", usedPct: 0, remainingPct: 100, resetsAt: monthlyReset },
  ],
  balances: [],
  details: [
    { id: "reset", label: "Quota reset", value: "2027-01-01" },
    { id: "premium_remaining", label: "Premium requests remaining", value: "225 / 300" },
  ],
});

// plugins/grok-usage-source/server/usage.ts
export const grok = entry("grok", "Grok", {
  status: "available",
  windows: [{ id: "weekly", label: "Weekly", shortLabel: "wk", usedPct: 72, remainingPct: 28, resetsAt: weeklyReset, tone: "warning" }],
  balances: [{ id: "monthly_credits", label: "Monthly credits", shortLabel: "cr mo", used: 950, remaining: 50, limit: 1000, unit: "credits", tone: "danger" }],
  details: [],
});

// plugins/kimi-usage-source/server/usage.ts
export const kimi = entry("kimi", "Kimi", {
  status: "available",
  windows: [
    { id: "coding_usage", label: "Usage limit", usedPct: 20, remainingPct: 80, resetsAt: weeklyReset, tone: "ok" },
    { id: "coding_limit_300_time_unit_minute", label: "5-hour limit", usedPct: 45, remainingPct: 55, resetsAt: sessionReset, tone: "ok" },
  ],
  balances: [],
  details: [],
});

// plugins/minimax-usage-source/server/usage.ts
export const minimax = entry("minimax", "MiniMax", {
  status: "available",
  windows: [
    { id: "interval_MiniMax-M2.7", label: "MiniMax-M2.7 · Interval", usedPct: 25, remainingPct: 75, resetsAt: sessionReset, tone: "ok" },
    { id: "weekly_MiniMax-M2.7", label: "MiniMax-M2.7 · Weekly", usedPct: 100, remainingPct: 0, resetsAt: weeklyReset, tone: "danger" },
  ],
  balances: [],
  details: [],
});

// plugins/mistral-vibe-provider/server/usage.ts
export const mistralVibe = entry("mistral-vibe", "Mistral Vibe", {
  status: "available",
  windows: [
    { id: "monthly", label: "Monthly", shortLabel: "mo", summary: true, usedPct: 12, remainingPct: 88, resetsAt: monthlyReset, tone: "ok" },
    { id: "api_monthly", label: "API · Monthly", shortLabel: "API", summary: true, usedPct: 3, remainingPct: 97, resetsAt: monthlyReset, tone: "ok" },
  ],
  details: [{ id: "extra_usage", label: "Extra usage", value: "Disabled" }],
});

// plugins/muse-provider/server/usage.ts
export const muse = entry("muse", "Muse Code", {
  status: "available",
  observedAt: fetchedAt,
  planLabel: "Pro",
  windows: [
    { id: "five_hour", label: "5-hour", shortLabel: "5h", summary: true, usedPct: 60, remainingPct: 40, resetsAt: sessionReset, durationSeconds: 18000, tone: "ok" },
    { id: "weekly", label: "Weekly", shortLabel: "wk", summary: true, usedPct: 15, remainingPct: 85, resetsAt: weeklyReset, tone: "ok" },
  ],
  details: [{ id: "observed", label: "Observed", value: fetchedAt }],
});

// plugins/omp-usage-source/server/usage.ts
export const omp = entry("omp", "Oh My Pi", {
  status: "available",
  planLabel: "plus",
  windows: [
    { id: "anthropic:5h", label: "Claude 5 Hour", shortLabel: "5h", summary: true, usedPct: 2, remainingPct: 98, resetsAt: sessionReset, durationSeconds: 18000, tone: "ok" },
    { id: "anthropic:7d", label: "Claude 7 Day", shortLabel: "wk", summary: true, usedPct: 3, remainingPct: 97, resetsAt: weeklyReset, durationSeconds: 604800, tone: "ok" },
    { id: "anthropic:7d:opus", label: "Claude 7 Day (Opus)", shortLabel: "wk opus", usedPct: 75, remainingPct: 25, resetsAt: weeklyReset, durationSeconds: 604800, tone: "warning" },
  ],
  balances: [],
  details: [],
});

// plugins/openrouter-host-usage-source/server/usage.ts
export const openRouterHost = entry("openrouter-host", "OpenRouter", {
  status: "available",
  windows: [],
  balances: [
    { id: "spend_daily", label: "Spent today (UTC)", shortLabel: "today", used: 1.25, unit: "usd" },
    { id: "spend_weekly", label: "Spent this week (UTC)", shortLabel: "wk", used: 6.5, unit: "usd" },
    { id: "spend_monthly", label: "Spent this month (UTC)", shortLabel: "mo", used: 20, unit: "usd" },
  ],
});

// plugins/zai-usage-source/server/usage.ts
export const zai = entry("zai", "Z.ai", {
  status: "available",
  planLabel: "GLM Coding Lite",
  windows: [],
  balances: [],
  details: [{ id: "status", label: "Status", value: "VALID" }],
});

/** The plugin's own card, which must never be read back as a quota. */
export const tokenCard = entry("token-usage", "Token usage", {
  status: "available",
  windows: [],
  balances: [{ id: "24h", label: "Last 24 h", used: 4_200, unit: "tokens" }],
});

export const quotaReports: readonly ReportEntry[] = [
  antigravity, claude, codex, copilot, cursor, grok, kimi, minimax, mistralVibe, muse, omp, openCodeGo, openRouterHost, zai,
];
