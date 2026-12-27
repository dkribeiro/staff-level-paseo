// Which skills and tools are unused, decided from the records alone. Where a use may go unseen,
// nothing is proposed: a wrong "unused" can cost the user a working tool, and a missed one costs nothing.
import { randomUUID } from "node:crypto";
import { basename, dirname, sep } from "node:path";
import type { Harness, InventoryItem } from "./review-inventory.ts";
import type { StoredProposal } from "./review-store.ts";
import { hasHiddenText } from "./review-text.ts";
import { displayName } from "../shared/provider-name.ts";
import type { UsageItem } from "./spend-uses.ts";

const DAY_MS = 86_400_000;
export const UNUSED_AFTER_MS = 14 * DAY_MS;

/** Harnesses whose recorded tool names are known to start with the MCP server's name. */
const NAMES_SERVERS: ReadonlySet<Harness> = new Set(["claude", "opencode"]);
/** The providers whose agents' skill use is recorded. */
const RECORDS_SKILL_USE: ReadonlySet<string> = new Set(["claude", "opencode", "omp"]);
/** The providers whose agents' command lines are all recorded. */
const RECORDS_COMMANDS: ReadonlySet<string> = new Set(["claude", "opencode"]);
/** The providers of which it is known what skill folders and settings they read. */
const KNOWN_PROVIDERS: ReadonlySet<string> = new Set<Harness>(["claude", "codex", "opencode", "pi", "omp"]);
/** A tool that lists or reads MCP resources: its record does not say which server's. */
const RESOURCE_TOOL = /mcp_?resource/i;
/** What can follow a folder's name in a command line, other than more of a longer name. */
const AFTER_FOLDER = ["/", " ", "\"", "'", ";", ")", "&", "|", "\n"];

export function time(value: number | string): number {
  return new Date(value).getTime();
}

export function itemKey({ kind, name }: { kind: InventoryItem["kind"]; name: string }): string {
  return `${kind}:${name}`;
}

/** Harnesses write a server's name into its tools' names with other characters turned into "_". */
function wireName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9-]/g, "_");
}

export function isUsed(item: InventoryItem, usage: UsageItem): boolean {
  if (item.type === "skill") {
    const used = usage.name.toLowerCase();
    // A harness may put a plugin or folder name before the skill's own.
    return usage.kind === "skill"
      && [item.name, ...item.aliases].some((name) => used === name.toLowerCase() || used.endsWith(`:${name.toLowerCase()}`));
  }
  if (item.type === "script") {
    // A server of the same name is another thing.
    return usage.kind !== "mcp" && (usage.name === item.name || usage.name.endsWith(`/${item.name}`));
  }
  if (usage.kind !== "mcp" && usage.kind !== "tool") return false;
  const used = wireName(usage.name);
  const server = wireName(item.name);
  if (usage.kind === "mcp" && used === server) return true;
  return used.startsWith(`${server}_`) || used.startsWith(`mcp__${server}_`);
}

/** The first and last time a recorded command line had a text. */
export interface Mention {
  firstAt: number;
  lastAt: number;
}

/** What the records and the settings say, apart from the items themselves. */
export interface Records {
  usage: readonly UsageItem[];
  /** By text, for the texts of `mentionTexts`. A text no command line had is not in it. */
  mentions: ReadonlyMap<string, Mention>;
  /** From when the recorded command lines are whole, or null when there are none. */
  commandLinesSince: number | null;
}

export interface Context extends Records {
  /** When the plugin first saw each path, by `pathKey`. */
  known: Record<string, string>;
  keep: readonly string[];
  /** The providers that ran in the last 14 days, each as the one whose records show its skill use. */
  ran: ReadonlySet<string>;
  now: number;
}

export function pathKey(item: { kind: InventoryItem["kind"]; name: string }, path: string): string {
  return `${itemKey(item)} ${path}`;
}

/**
 * What a command line that uses the item may have. For a skill, its folder: bare first, then ended. For a
 * script, its file name, which `_tools/<name>` has too; its module name, as Python is given it; or every
 * script of the folder at once.
 */
export function mentionTexts(item: InventoryItem): string[] {
  if (item.type === "skill") {
    const folder = `skills/${item.name}`;
    return [folder, ...AFTER_FOLDER.map((end) => folder + end)];
  }
  if (item.type !== "script") return [];
  const stem = item.name.replace(/\.[^.]*$/, "");
  return [item.name, `-m ${stem}`, `_tools.${stem}`, "_tools/*"];
}

/**
 * Looks in the command lines for the wanted items. Each text is a search of the whole history, so: none for
 * an item already known to be in use, and a skill's bare folder first, the rest only where it cannot decide.
 */
export async function findMentions(
  { wanted, items, usage, now }: { wanted: readonly InventoryItem[]; items: readonly InventoryItem[]; usage: readonly UsageItem[]; now: number },
  search: (texts: string[]) => Promise<ReadonlyMap<string, Mention>>,
): Promise<Map<string, Mention>> {
  const unknown = wanted.filter((item) => !usage.some((entry) => isUsed(item, entry) && now - entry.lastAt <= UNUSED_AFTER_MS));
  const found = await search(unknown.flatMap((item) => (item.type === "skill" ? mentionTexts(item).slice(0, 1) : mentionTexts(item))));
  const more = unknown.filter((item) => item.type === "skill" && found.has(mentionTexts(item)[0])).flatMap((item) => {
    // The bare name was also in the lines that have a longer name. Only then is there something to tell apart.
    const longer = items.filter((other) => other.type === "skill" && other.name !== item.name && other.name.startsWith(item.name));
    return longer.length === 0 ? [] : [...mentionTexts(item).slice(1), ...longer.map((other) => mentionTexts(other)[0])];
  });
  return new Map([...found, ...(more.length > 0 ? await search(more) : [])]);
}

/** When command lines named the item. */
function mentionedAt(item: InventoryItem, mentions: Records["mentions"]): number[] {
  const texts = mentionTexts(item);
  if (item.type !== "skill") return texts.flatMap((text) => mentions.get(text)?.lastAt ?? []);
  const [bare, ...ended] = texts;
  const times = ended.flatMap((text) => mentions.get(text)?.lastAt ?? []);
  // A command line may end with the folder's name. The bare name has the longer names that start with it
  // too, so it counts only when it was seen after all of those.
  const last = mentions.get(bare)?.lastAt;
  const longer = [...mentions].filter(([text]) =>
    text.startsWith(bare) && text.length > bare.length && !AFTER_FOLDER.includes(text[bare.length]));
  if (last !== undefined && longer.every(([, { lastAt }]) => last > lastAt)) times.push(last);
  return times;
}

/** When the item was last used, or null when the records have no use. */
export function lastUse(item: InventoryItem, { usage, mentions }: Records): number | null {
  const times = [
    ...usage.filter((entry) => isUsed(item, entry)).map((entry) => entry.lastAt),
    ...mentionedAt(item, mentions),
  ];
  return times.length > 0 ? Math.max(...times) : null;
}

/** The providers because of which a use of the item may go unrecorded. */
function blockers(item: InventoryItem, { ran }: Context): string[] {
  if (item.type === "script") return [...ran].filter((provider) => !RECORDS_COMMANDS.has(provider));
  const unknown = [...ran].filter((provider) => !KNOWN_PROVIDERS.has(provider));
  const readers = item.type === "skill"
    ? item.harnesses.filter((harness) => ran.has(harness) && !RECORDS_SKILL_USE.has(harness))
    : item.harnesses.filter((harness) => !NAMES_SERVERS.has(harness));
  return [...unknown, ...readers];
}

/** Whether the item may have been used in a way that no record shows. */
function mayGoUnseen(item: InventoryItem, context: Context): boolean {
  if (blockers(item, context).length > 0) return true;
  const { usage, commandLinesSince, now } = context;
  if (item.type === "script") return commandLinesSince === null || now - commandLinesSince < UNUSED_AFTER_MS;
  return item.type === "mcp"
    && usage.some((entry) => entry.kind === "tool" && RESOURCE_TOOL.test(entry.name) && now - entry.lastAt <= UNUSED_AFTER_MS);
}

const KIND_NAMES: Record<InventoryItem["type"], [one: string, many: string]> = {
  skill: ["skill", "skills"],
  mcp: ["MCP server", "MCP servers"],
  script: ["script", "scripts"],
};

function providerName(provider: string): string {
  const name = provider.replace(/^unknown:/, "");
  if (name === "opencode-unread") return "OpenCode, whose database cannot be read";
  return name === "copilot" ? "Copilot" : displayName(name);
}

/** What was left unchecked because of a provider, in words for the user; null when nothing was. */
export function notChecked(items: readonly InventoryItem[], context: Context): string | null {
  const parts = (Object.keys(KIND_NAMES) as InventoryItem["type"][]).flatMap((type) => {
    const unchecked = items.filter((item) => {
      const used = lastUse(item, context);
      return item.type === type && !context.keep.includes(itemKey(item))
        && (used === null || context.now - used > UNUSED_AFTER_MS) && blockers(item, context).length > 0;
    });
    if (unchecked.length === 0) return [];
    const providers = [...new Set(unchecked.flatMap((item) => blockers(item, context)).map(providerName))].sort((a, b) => a.localeCompare(b));
    return [`${unchecked.length} ${KIND_NAMES[type][unchecked.length === 1 ? 0 : 1]} (${providers.join(", ")})`];
  });
  if (parts.length === 0) return null;
  return `Not checked for being unused, so not proposed: ${parts.join("; ")}. Not all use by these is recorded.`;
}

/** The item's paths that a deletion may name: none, unless the item is unused today. */
export function unusedPaths(item: InventoryItem, context: Context): string[] {
  const { known, usage, keep, now } = context;
  const history = Math.min(...usage.map((entry) => entry.firstAt));
  // A short history cannot show that something was not used for 14 days.
  if (usage.length === 0 || now - history < UNUSED_AFTER_MS) return [];
  if (keep.includes(itemKey(item)) || hasHiddenText(item.name) || mayGoUnseen(item, context)) return [];
  const used = lastUse(item, context);
  if (used !== null && now - used <= UNUSED_AFTER_MS) return [];
  return item.paths.filter((path) => {
    const seen = known[pathKey(item, path)];
    return seen !== undefined && now - time(seen) > UNUSED_AFTER_MS && !hasHiddenText(path);
  });
}

/** An answer that settles a deletion. "kept" does not: the keep list says what is still kept. */
function settles(proposal: StoredProposal, now: number): boolean {
  if (proposal.state === "open" || proposal.state === "rejected") return true;
  // The agent that was asked to delete it may still be at work.
  return proposal.state === "accepted" && now - time(proposal.answeredAt ?? proposal.createdAt) <= UNUSED_AFTER_MS;
}

const REMOVAL: Record<InventoryItem["type"], string> = {
  skill: "Delete these skill folders",
  mcp: "Remove this MCP server from the settings in",
  script: "Delete these scripts",
};

const NAMES = new Intl.ListFormat("en-GB");

/** Why the item is proposed, with what the records cannot show and who else may use it. */
function why(item: InventoryItem, paths: readonly string[], context: Context): string {
  const used = lastUse(item, context);
  const found = used === null
    ? "No use recorded."
    : `No use recorded for more than 14 days. Last used ${new Date(used).toISOString().slice(0, 10)}.`;
  if (item.type === "mcp") return `${found} Use of its resources only is not recorded.`;
  if (item.type === "script") return `${found} Use by a person, a Git hook, CI or another script is not recorded.`;
  const sentences = [found, "Reading or running its files in other ways than a command line that names its folder is not recorded."];
  const unrecorded = [...context.ran].filter((provider) => !RECORDS_SKILL_USE.has(provider)).map(providerName).sort();
  if (unrecorded.length > 0) {
    sentences.push(`${NAMES.format(unrecorded)} agents ran in this period, and their skill use is not recorded.`);
  }
  const projects = (item.projects ?? []).filter((project) => paths.some((path) => path.startsWith(project + sep)));
  if (projects.length > 0) {
    sentences.push(`It is a skill of the project${projects.length > 1 ? "s" : ""} ${NAMES.format(projects)}, and other people may use it.`);
  }
  return sentences.join(" ");
}

/** What a deletion says today, or null when the item is not unused. */
export function deletionText(item: InventoryItem, context: Context): Pick<StoredProposal, "why" | "change" | "evidence"> | null {
  const paths = unusedPaths(item, context);
  if (paths.length === 0) return null;
  return { why: why(item, paths, context), change: `${REMOVAL[item.type]}: ${paths.join(", ")}`, evidence: paths };
}

function deletion(item: InventoryItem, text: NonNullable<ReturnType<typeof deletionText>>, now: number): StoredProposal {
  return {
    ...text,
    id: randomUUID(),
    kind: item.kind === "skill" ? "delete-skill" : "delete-tool",
    target: item.name,
    title: `Delete the unused ${item.type === "mcp" ? "MCP server" : item.type} "${item.name}"`,
    createdAt: new Date(now).toISOString(),
    state: "open",
    agentId: null,
    cwd: item.cwd,
    answeredAt: null,
  };
}

/** What a stored deletion deletes. A server and a script can have one name, and a script is in `_tools`. */
export function deletionType({ kind, evidence }: StoredProposal): InventoryItem["type"] {
  if (kind === "delete-skill") return "skill";
  return evidence.every((path) => basename(dirname(path)) === "_tools") ? "script" : "mcp";
}

export function isAbout(proposal: StoredProposal, item: InventoryItem): boolean {
  return proposal.kind === `delete-${item.kind}` && proposal.target === item.name && deletionType(proposal) === item.type;
}

export function unusedProposals(input: Context & { items: readonly InventoryItem[]; proposals: readonly StoredProposal[] }): StoredProposal[] {
  const { items, proposals, now } = input;
  return items
    .filter((item) => !proposals.some((proposal) => isAbout(proposal, item) && settles(proposal, now)))
    .flatMap((item) => {
      const text = deletionText(item, input);
      return text ? [deletion(item, text, now)] : [];
    });
}
