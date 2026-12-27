// What this plugin saves on an agent. Agents marked under the plugin's old name keep working.
import type { PluginHookRequests } from "@getpaseo/plugin/server";

type Metadata = NonNullable<PluginHookRequests["agent.create.before"]["metadata"]>;

/** Says that the agent was created with this plugin, and gets its tools from the open hook. */
const TOOLS_KEYS = ["staff-level-paseo.tools", "usage-limits.tools"] as const;
/** Saved at creation: an agent stays lite whatever its title becomes. */
const LITE_KEYS = ["staff-level-paseo.lite", "usage-limits.lite"] as const;
/** Names the tool group of an agent that this plugin started for one of its own jobs. */
export const JOB_KEY = "staff-level-paseo.job";

export function isMarked(metadata: Readonly<Metadata> | undefined): boolean {
  return TOOLS_KEYS.some((key) => metadata?.[key] === "native");
}

export function isLite(metadata: Readonly<Metadata>): boolean {
  return LITE_KEYS.some((key) => metadata[key] === true);
}

export function jobOf(metadata: Readonly<Metadata>): string | null {
  const job = metadata[JOB_KEY];
  return typeof job === "string" ? job : null;
}

/** A new agent's metadata. Marks copied from another agent are dropped first. */
export function withMarks(metadata: Metadata | undefined, lite: boolean): Metadata {
  const old = new Set<string>([...TOOLS_KEYS, ...LITE_KEYS]);
  const kept = Object.fromEntries(Object.entries(metadata ?? {}).filter(([key]) => !old.has(key)));
  return { ...kept, [TOOLS_KEYS[0]]: "native", ...(lite ? { [LITE_KEYS[0]]: true } : {}) };
}
