// What the user has that a review may call unused: their skills, their MCP servers and their _tools scripts.
import { constants } from "node:fs";
import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, sep } from "node:path";

export type Harness = "claude" | "codex" | "opencode" | "pi" | "omp";

export interface InventoryItem {
  kind: "skill" | "tool";
  type: "skill" | "mcp" | "script";
  name: string;
  /** Other names the same item can be recorded under. */
  aliases: string[];
  /** For a server, whose settings name it; for a skill, who reads its folder. Empty for scripts. */
  harnesses: Harness[];
  /** The skill folders, the files that configure the server, or the scripts. */
  paths: string[];
  /** Where an agent would work on it: its project, or the home folder. */
  cwd: string;
  /** The projects that have a copy of it: others may use that one. */
  projects?: string[];
}

export interface Inventory {
  items: InventoryItem[];
  /** What could not be read. While there is any, an absent item is not known to be gone. */
  problems: string[];
}

export interface InventoryOptions {
  home: string;
  env: NodeJS.ProcessEnv;
  /** Project and workspace folders. */
  roots: readonly string[];
  /** Skill folders the plugin installed: never candidates. */
  exclude?: readonly string[];
}

type Found = Omit<InventoryItem, "aliases" | "paths" | "projects"> & { alias?: string; path: string };

// OpenCode reads both folders, and Codex only .agents. That Pi and OMP read .agents too is assumed.
const SKILL_FOLDERS: ReadonlyArray<{ folder: string; readers: Harness[] }> = [
  { folder: ".claude", readers: ["claude", "opencode"] },
  { folder: ".agents", readers: ["codex", "opencode", "pi", "omp"] },
];
const SCRIPT_EXTENSION = /\.(sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl)$/;
// A skill reached through these belongs to a harness plugin, not to the user.
const PLUGIN_FOLDERS = [["plugins", "cache"], ["plugins", "marketplaces"], ["superpowers"]].map(
  (parts) => `${sep}${parts.join(sep)}${sep}`,
);

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function ifPresent<T>(reading: Promise<T>): Promise<T | null> {
  try {
    return await reading;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function realOrSame(path: string): Promise<string> {
  return (await ifPresent(realpath(path))) ?? path;
}

async function skillsIn(folder: string, cwd: string, harnesses: Harness[], excluded: ReadonlySet<string>): Promise<Found[]> {
  const found: Found[] = [];
  for (const name of (await ifPresent(readdir(folder))) ?? []) {
    const path = join(folder, name);
    const manifest = name.startsWith(".") ? null : await ifPresent(readFile(join(path, "SKILL.md"), "utf8"));
    if (manifest === null) continue;
    const real = await realOrSame(path);
    if (excluded.has(real) || PLUGIN_FOLDERS.some((part) => `${real}${sep}`.includes(part))) continue;
    const declared = /^---\r?\n(?:(?!---).*\r?\n)*?name:\s*["']?([^"'\r\n]+?)["']?\s*\r?$/m.exec(manifest)?.[1];
    found.push({ kind: "skill", type: "skill", name, harnesses, path, cwd, ...(declared && declared !== name ? { alias: declared } : {}) });
  }
  return found;
}

/** JSON with comments and trailing commas, as harness settings files allow. */
function parseJsonc(content: string): unknown {
  const token = /"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\/|,(?=(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*[}\]])/g;
  return JSON.parse(content.replace(token, (match) => (match.startsWith("\"") ? match : "")));
}

function keysOf(value: unknown): string[] {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? Object.keys(value) : [];
}

function valueOf(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

function claudeServers(content: string): string[] {
  const config = parseJsonc(content);
  const local = Object.values(valueOf(config, "projects") ?? {}).flatMap((project) => keysOf(valueOf(project, "mcpServers")));
  return [...keysOf(valueOf(config, "mcpServers")), ...local];
}

// OpenCode 1 lists servers directly under "mcp", OpenCode 2 under "mcp.servers".
function openCodeServers(content: string): string[] {
  const mcp = valueOf(parseJsonc(content), "mcp");
  const direct = keysOf(mcp).filter((key) => ["type", "command", "url", "enabled"].some((field) => valueOf(valueOf(mcp, key), field) !== undefined));
  return [...direct, ...keysOf(valueOf(mcp, "servers"))];
}

function piServers(content: string): string[] {
  const config = parseJsonc(content);
  return keysOf(valueOf(config, "mcpServers") ?? valueOf(config, "mcp-servers"));
}

const TOML_KEY = `(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))`;

/** The server names of Codex's `mcp_servers` table, however they are written. */
function codexServers(content: string): string[] {
  const names = new Set<string>();
  let table = "";
  for (const line of content.split("\n")) {
    const header = /^\s*\[\[?\s*(.+?)\s*\]\]?\s*(?:#.*)?$/.exec(line)?.[1];
    if (header !== undefined) table = header;
    const pattern = header !== undefined
      ? new RegExp(`^mcp_servers\\s*\\.\\s*${TOML_KEY}`)
      : table === ""
        ? new RegExp(`^\\s*mcp_servers\\s*\\.\\s*${TOML_KEY}\\s*[.=]`)
        : table === "mcp_servers"
          ? new RegExp(`^\\s*${TOML_KEY}\\s*[.=]`)
          : null;
    const match = pattern?.exec(header ?? line);
    const name = match?.[1] ?? match?.[2] ?? match?.[3];
    if (name) names.add(name);
  }
  return [...names];
}

/** The harnesses whose MCP settings are read. */
type ServerHarness = Exclude<Harness, "omp">;

const SERVER_NAMES: Record<ServerHarness, (content: string) => string[]> = {
  claude: claudeServers,
  codex: codexServers,
  opencode: openCodeServers,
  pi: piServers,
};

interface ConfigFile {
  harness: ServerHarness;
  path: string;
  cwd: string;
}

function configFiles({ home, env, roots }: InventoryOptions): ConfigFile[] {
  const user = (harness: ServerHarness, path: string): ConfigFile => ({ harness, path, cwd: home });
  const claude = env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, ".claude.json") : join(home, ".claude.json");
  const openCode = join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode");
  return [
    user("claude", claude),
    user("codex", join(env.CODEX_HOME || join(home, ".codex"), "config.toml")),
    user("opencode", join(openCode, "opencode.json")),
    user("opencode", join(openCode, "opencode.jsonc")),
    user("pi", join(env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent"), "mcp.json")),
    ...roots.flatMap((root): ConfigFile[] => [
      { harness: "claude", path: join(root, ".mcp.json"), cwd: root },
      { harness: "codex", path: join(root, ".codex", "config.toml"), cwd: root },
      { harness: "opencode", path: join(root, "opencode.json"), cwd: root },
      { harness: "opencode", path: join(root, "opencode.jsonc"), cwd: root },
    ]),
  ];
}

async function serversIn({ harness, path, cwd }: ConfigFile): Promise<Found[]> {
  const content = await ifPresent(readFile(path, "utf8"));
  if (content === null) return [];
  return SERVER_NAMES[harness](content).map((name) => ({ kind: "tool", type: "mcp", name, harnesses: [harness], path, cwd }));
}

async function isScript(path: string, name: string): Promise<boolean> {
  if (name.startsWith(".") || !(await ifPresent(stat(path)))?.isFile()) return false;
  if (SCRIPT_EXTENSION.test(name)) return true;
  return access(path, constants.X_OK).then(() => true, () => false);
}

/** The scripts of a `_tools` folder and of the folders in it. */
async function scriptFiles(folder: string): Promise<Array<{ path: string; name: string; top: boolean }>> {
  const found: Array<{ path: string; name: string; top: boolean }> = [];
  const walk = async (at: string) => {
    for (const name of (await ifPresent(readdir(at))) ?? []) {
      const path = join(at, name);
      if (name.startsWith(".") || name === "node_modules") continue;
      const entry = await ifPresent(stat(path));
      if (entry?.isDirectory()) await walk(path);
      else if (await isScript(path, name)) found.push({ path, name, top: at === folder });
    }
  };
  await walk(folder);
  return found;
}

/** Whether a script's text has another's name: its file name, or its module name as a word of its own. */
function namesIt(text: string, name: string): boolean {
  const stem = name.replace(SCRIPT_EXTENSION, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.includes(name) || new RegExp(`(?<![A-Za-z0-9_-])${stem}(?![A-Za-z0-9_-])`).test(text);
}

/** The top scripts that no other script of the folder names: a use through another script is not recorded. */
async function scriptsIn(root: string): Promise<Found[]> {
  const folder = join(root, "_tools");
  const files = await scriptFiles(folder);
  const texts = await Promise.all(files.map(async ({ path }) => ({ path, text: await readFile(path, "utf8") })));
  return files
    .filter(({ top, path, name }) => top && !texts.some((other) => other.path !== path && namesIt(other.text, name)))
    .map(({ path, name }) => ({ kind: "tool", type: "script", name, harnesses: [], path, cwd: dirname(folder) }));
}

/** One item for each name of one type: a use of any copy is a use of the name. */
function merge(found: readonly Found[], home: string): InventoryItem[] {
  const items = new Map<string, InventoryItem>();
  for (const { alias, harnesses, path, ...entry } of found) {
    const key = `${entry.type}:${entry.name}`;
    const item = items.get(key) ?? { ...entry, aliases: [], harnesses: [], paths: [] };
    if (alias && !item.aliases.includes(alias)) item.aliases.push(alias);
    item.harnesses = [...new Set([...item.harnesses, ...harnesses])];
    if (!item.paths.includes(path)) item.paths.push(path);
    if (entry.cwd !== home && !item.projects?.includes(entry.cwd)) item.projects = [...(item.projects ?? []), entry.cwd];
    items.set(key, item);
  }
  return [...items.values()];
}

/** The skills Codex finds in its own folders, which may be links to another harness's. */
async function codexLinks({ home, env, roots }: InventoryOptions, problems: string[]): Promise<(skill: InventoryItem) => Promise<boolean>> {
  const folders = [join(env.CODEX_HOME || join(home, ".codex"), "skills"), ...roots.map((root) => join(root, ".codex", "skills"))];
  const linked = new Set<string>();
  let unreadable = false;
  for (const folder of folders) {
    try {
      for (const name of (await ifPresent(readdir(folder))) ?? []) linked.add(await realOrSame(join(folder, name)));
    } catch (error) {
      problems.push(`Cannot read ${folder}: ${error instanceof Error ? error.message : String(error)}`);
      unreadable = true;
    }
  }
  return async (skill) => unreadable || (await Promise.all(skill.paths.map(realOrSame))).some((path) => linked.has(path));
}

export async function listInventory(options: InventoryOptions): Promise<Inventory> {
  const { home, env, roots, exclude = [] } = options;
  const excluded = new Set(await Promise.all(exclude.map(realOrSame)));
  const claudeHome = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const skillFolders = SKILL_FOLDERS.flatMap(({ folder, readers }) => [
    { folder: join(folder === ".claude" ? claudeHome : join(home, folder), "skills"), cwd: home, readers },
    ...roots.map((root) => ({ folder: join(root, folder, "skills"), cwd: root, readers })),
  ]);
  const sources: Array<{ path: string; harness?: Harness; read: () => Promise<Found[]> }> = [
    ...skillFolders.map(({ folder, cwd, readers }) => ({ path: folder, read: () => skillsIn(folder, cwd, readers, excluded) })),
    ...configFiles(options).map((file) => ({ path: file.path, harness: file.harness, read: () => serversIn(file) })),
    ...roots.map((root) => ({ path: join(root, "_tools"), read: () => scriptsIn(root) })),
  ];
  const found: Found[] = [];
  const problems: string[] = [];
  // A server may also be set up for a harness whose settings cannot be read.
  const unread: Harness[] = [];
  for (const { path, harness, read } of sources) {
    try {
      found.push(...(await read()));
    } catch (error) {
      problems.push(`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
      if (harness) unread.push(harness);
    }
  }
  const codexReads = await codexLinks(options, problems);
  const items = await Promise.all(merge(found, home).map(async (item) => {
    const more: Harness[] = item.type === "mcp" ? unread : item.type === "skill" && await codexReads(item) ? ["codex"] : [];
    return { ...item, harnesses: [...new Set([...item.harnesses, ...more])] };
  }));
  return { items, problems };
}
