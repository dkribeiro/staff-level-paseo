type ProviderEntry = { provider: string; label?: string; enabled: boolean; status: string };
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
