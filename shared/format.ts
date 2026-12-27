import type { Tokens } from "./spend.ts";

const COMPACT = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

export function compact(value: number): string {
  return COMPACT.format(value < 1000 ? Math.round(value) : value);
}

export function usd(value: number): string {
  if (value >= 1000) return `$${(value / 1000).toFixed(1)}K`;
  if (value >= 10) return `$${Math.round(value)}`;
  return `$${value.toFixed(2)}`;
}

export function usdWithCents(value: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(value);
}

/** Most people pay for a plan, so this amount must never read as money they spent. */
export const NOT_A_BILL = "API-equivalent, not a bill";

/** "+" means that some calls have no known price. */
export function apiEquivalent({ costUsd, unpricedCalls }: Pick<Tokens, "costUsd" | "unpricedCalls">): string {
  return `$${costUsd.toFixed(2)}${unpricedCalls > 0 ? "+" : ""}`;
}
