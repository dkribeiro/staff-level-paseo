// Where the plugin keeps its data, and the one-time copy of what it kept under its old name.
import { cp, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { paseoHome } from "./paseo-home.ts";

export const OLD_PLUGIN_ID = "usage-limits";
export const PLUGIN_ID = "staff-level-paseo";

function pluginData(paseo: string, id: string): string {
  return join(paseo, "plugin-data", id);
}

export function dataDir(paseo = paseoHome()): string {
  return pluginData(paseo, PLUGIN_ID);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Copies the old plugin's folder when this plugin has none yet; the old one stays. Run it before
 * anything writes to the new folder, and only while the old plugin is stopped: a database that is
 * being written cannot be copied safely. Returns whether it copied. The old plugin kept its data in
 * `~/.paseo`, wherever Paseo's own home was.
 */
export async function copyOldData(paseo = paseoHome(), home = homedir()): Promise<boolean> {
  const target = dataDir(paseo);
  const old = pluginData(join(home, ".paseo"), OLD_PLUGIN_ID);
  if (await exists(target) || !(await exists(old))) return false;
  const partial = `${target}.copying`;
  await rm(partial, { recursive: true, force: true });
  // SQLite rebuilds a database's -shm file, and one from another process must not be reused.
  await cp(old, partial, { recursive: true, filter: (source) => !basename(source).endsWith("-shm") });
  await rename(partial, target);
  return true;
}
