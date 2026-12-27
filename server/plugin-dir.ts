// Plugins as Paseo has them installed. Paseo evaluates a plugin as one bundle that does not know its
// own file, so the folder with this plugin's skills and programs comes from the daemon. Its `path`
// is the folder Paseo compiled, whether that is a local folder, a Git checkout or an npm package.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { InstalledPlugin } from "./daemon.ts";
import { OLD_PLUGIN_ID, PLUGIN_ID } from "./data-dir.ts";

export interface PluginList {
  plugins(): Promise<InstalledPlugin[]>;
}

/** The id in the manifest: a user can install a plugin under another one. Null without a readable manifest. */
async function manifestId({ path }: InstalledPlugin): Promise<string | null> {
  try {
    const manifest: unknown = JSON.parse(await readFile(join(path, "paseo-plugin.json"), "utf8"));
    return typeof manifest === "object" && manifest !== null && "id" in manifest ? String(manifest.id) : null;
  } catch {
    return null;
  }
}

/** This plugin's folder. Ask each time it is needed: an update of the plugin moves it. */
export async function pluginDir(daemon: PluginList): Promise<string> {
  for (const plugin of await daemon.plugins()) {
    if (plugin.enabled && await manifestId(plugin) === PLUGIN_ID) return plugin.path;
  }
  throw new Error("Paseo's plugin list does not have this plugin's folder.");
}

export async function oldPluginRunning(daemon: PluginList): Promise<boolean> {
  for (const plugin of await daemon.plugins()) {
    if (plugin.status !== "running") continue;
    if (plugin.id === OLD_PLUGIN_ID || await manifestId(plugin) === OLD_PLUGIN_ID) return true;
  }
  return false;
}
