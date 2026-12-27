// Where the Paseo that runs this plugin lives, and how to reach it. Paseo tells a plugin neither its
// port nor its password. Like Paseo's own CLI, this reads the address from the file that the running
// daemon keeps in its home folder. The daemon's local socket is open to this user without a password.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

type Environment = Readonly<Record<string, string | undefined>>;

/** The daemon passes PASEO_HOME on to its plugins. */
export function paseoHome(environment: Environment = process.env, home = homedir()): string {
  return resolve((environment.PASEO_HOME ?? "~/.paseo").replace(/^~(?=\/|$)/, home));
}

/** Throws while the daemon is not ready. A guess could reach another daemon, whose agents are not ours. */
export function daemonAddress(environment: Environment = process.env): string {
  if (environment.PASEO_DAEMON_URL) return environment.PASEO_DAEMON_URL;
  const file = join(paseoHome(environment), "paseo.pid");
  let running: { ownerEndpoint?: unknown; listen?: unknown } | null;
  try {
    running = JSON.parse(readFileSync(file, "utf8")) as typeof running;
  } catch (error) {
    throw new Error(`Paseo's address cannot be read from ${file}.`, { cause: error });
  }
  const address = [running?.ownerEndpoint, running?.listen].find((value) => typeof value === "string" && value !== "");
  if (typeof address !== "string") throw new Error(`Paseo is not ready: ${file} has no address yet.`);
  return address;
}
