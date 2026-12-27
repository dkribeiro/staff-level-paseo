// Whether a subagent call names the model it runs on.
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { frontMatter } from "../markdown.mjs";

/** Built-in types with a model of their own: https://code.claude.com/docs/en/sub-agents#built-in-subagents */
const BUILT_IN = new Set(["statusline-setup", "claude-code-guide", "web-fetch"]);

const REFUSAL = "This subagent has no model, so it was not started. Choose one by how complex the task is: "
  + "a small model for a simple task, a middle one for a normal task, the top one for a complex task. "
  + "Then make the same call again with `model`.";

/** @param {string[]} lines @param {string} key */
function field(lines, key) {
  const line = lines.find((entry) => entry.startsWith(`${key}:`));
  return line?.slice(key.length + 1).replace(/\s+#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2") ?? "";
}

/**
 * The model in the definition of an agent type: "" for none, null when the folder does not define the type.
 * In a plugin, the folders inside `agents` are part of the type: `review:security` is `review/security.md`.
 */
function modelIn(/** @type {string} */ folder, /** @type {string} */ type, /** @type {boolean} */ inPlugin) {
  /** @type {string[]} */
  let names = [];
  try {
    names = readdirSync(folder, { recursive: true, encoding: "utf8" });
  } catch {
    // Most projects have no such folder.
  }
  for (const name of names) {
    if (!name.endsWith(".md")) continue;
    try {
      const matter = frontMatter(readFileSync(join(folder, name), "utf8"));
      if (!matter) continue;
      const own = field(matter.lines, "name") || (inPlugin ? basename(name, ".md") : "");
      const defined = inPlugin ? [...name.split(sep).slice(0, -1), own].join(":") : own;
      if (defined === type) return field(matter.lines, "model");
    } catch {
      // A file that cannot be read defines nothing.
    }
  }
  return null;
}

/** The folders of installed plugins with this name. @param {string} config @param {string} plugin */
function pluginFolders(config, plugin) {
  try {
    const { plugins } = JSON.parse(readFileSync(join(config, "plugins", "installed_plugins.json"), "utf8"));
    return Object.entries(plugins)
      .filter(([id]) => id.split("@")[0] === plugin)
      .flatMap(([, installs]) => installs.map((/** @type {{ installPath: string }} */ entry) => entry.installPath));
  } catch {
    return [];
  }
}

/** Claude Code takes the definition nearest to the folder, then the user's. */
function ownModel(/** @type {string} */ type, /** @type {string} */ cwd, /** @type {NodeJS.ProcessEnv} */ env) {
  const config = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
  const colon = type.indexOf(":");
  const plugin = type.slice(0, Math.max(colon, 0));
  const folders = [];
  if (plugin) {
    folders.push(...pluginFolders(config, plugin).map((folder) => join(folder, "agents")));
  } else {
    for (let folder = cwd; ; folder = dirname(folder)) {
      folders.push(join(folder, ".claude", "agents"));
      if (folder === dirname(folder)) break;
    }
    folders.push(join(config, "agents"));
  }
  for (const folder of folders) {
    const model = modelIn(folder, type.slice(colon + 1), plugin !== "");
    if (model !== null) return model !== "" && model !== "inherit";
  }
  return BUILT_IN.has(type);
}

/**
 * Why a call of the Agent tool must not run, or null.
 * @param {{ model?: unknown, subagent_type?: unknown }} input
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 */
export function agentRefusal(input, cwd, env) {
  if (typeof input.model === "string" && input.model.trim() !== "") return null;
  // With this setting the user has chosen one model for all, and the tool takes none.
  if (/^(1|true|yes|on)$/i.test(env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE ?? "")) return null;
  const type = typeof input.subagent_type === "string" ? input.subagent_type : "";
  // A fork always runs on its parent's model.
  if (type === "fork" || (type !== "" && ownModel(type, cwd, env))) return null;
  return REFUSAL;
}
