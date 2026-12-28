import type { ProviderEntry as ScreenEntry } from "../shared/usage.ts";

type ProviderEntry = { provider: string; label?: string; enabled: boolean; status: string };
type ScreenSource = { providers: { snapshot(): Promise<{ entries: readonly ScreenEntry[] }> } };
type ProviderSource = { providers: { snapshot(): Promise<{ entries: readonly ProviderEntry[] }> } };
export type InstalledProvider = { id: string; label: string };

const refreshMilliseconds = 5 * 60 * 1000;
let known: InstalledProvider[] | null = null;
let knownAt = 0;

/** Whether the daemon can run this provider: enabled in Paseo and not reported unavailable. */
export function isUsableProvider(entry: Pick<ProviderEntry, "enabled" | "status">): boolean {
  return entry.enabled && entry.status !== "unavailable";
}

export function usableProviders(entries: readonly ProviderEntry[]): InstalledProvider[] {
  return entries.filter(isUsableProvider).map((entry) => ({ id: entry.provider, label: entry.label ?? entry.provider }));
}

/**
 * The providers as the screens use them. A screen does not read Paseo's snapshot itself: the app can
 * hand a plugin a client that leaves the list compact, with no entries in it.
 * Not cached: a screen asks again while a provider is loading.
 */
export async function screenProviders(paseo: ScreenSource): Promise<ScreenEntry[]> {
  const { entries } = await paseo.providers.snapshot();
  return entries.map(({ provider, label, enabled, status, models }) => ({
    provider,
    label,
    enabled,
    status,
    models: models?.map(({ id, label, isSelectable, legacy, thinkingOptions }) => ({
      id,
      label,
      isSelectable,
      legacy,
      thinkingOptions: thinkingOptions?.map(({ id, label }) => ({ id, label })),
    })),
  }));
}

/**
 * Reads the daemon's provider list, cached for five minutes. A failed refresh keeps the last known
 * list; until a first read succeeds there is none, so the failure reaches the caller.
 */
export async function installedProviders(paseo: ProviderSource): Promise<readonly InstalledProvider[]> {
  if (known && Date.now() - knownAt < refreshMilliseconds) return known;
  try {
    const snapshot = await paseo.providers.snapshot();
    known = usableProviders(snapshot.entries);
    knownAt = Date.now();
  } catch (error) {
    if (!known) throw error;
    console.error(`[staff-level-paseo] provider list unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  return known;
}
