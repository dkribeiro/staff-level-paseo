// When the plugin may act: after its data is in place, and only while its old version is off.
import { setTimeout as delay } from "node:timers/promises";
import { OLD_PLUGIN_ON, type OldPlugin } from "./old-plugin.ts";

const RETRY_MS = 15_000;
// Paseo fails an agent whose hook runs longer than 30 seconds.
const DECISION_WAIT_MS = 10_000;

interface StartupDeps {
  old: Pick<OldPlugin, "running" | "gone">;
  /** Puts the data in place and starts the services. Tried again when it rejects. */
  prepare(): Promise<void>;
  sleep?: (ms: number, signal: AbortSignal) => Promise<unknown>;
  decisionWaitMs?: number;
}

export class Startup {
  private readonly deps: StartupDeps;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<unknown>;
  private readonly stopping = new AbortController();
  /** Why the plugin does nothing yet; null once it has started. */
  private blocked: string | null = "Staff Level Paseo is starting. Try again in a moment.";
  private decide = () => {};
  /** Resolves when it is first known whether the plugin starts now or must wait. */
  private readonly decided = new Promise<void>((resolve) => { this.decide = resolve; });

  constructor(deps: StartupDeps) {
    this.deps = deps;
    this.sleep = deps.sleep ?? ((ms, signal) => delay(ms, undefined, { signal, ref: false }));
  }

  /** Never rejects. Resolves when the plugin has started or was stopped. */
  async start(): Promise<void> {
    const { signal } = this.stopping;
    try {
      while (this.blocked !== null && !signal.aborted) await this.attempt(signal);
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      this.decide();
    }
  }

  stop(): void {
    this.stopping.abort();
    this.decide();
  }

  async active(): Promise<boolean> {
    return (await this.obstacle()) === null;
  }

  /** For the screens: rejects with the reason while the plugin does nothing. */
  async requireActive(): Promise<void> {
    const obstacle = await this.obstacle();
    if (obstacle !== null) throw new Error(obstacle);
  }

  private async obstacle(): Promise<string | null> {
    const waited = delay(this.deps.decisionWaitMs ?? DECISION_WAIT_MS, undefined, { ref: false });
    await Promise.race([this.decided, waited]);
    if (this.blocked !== null) return this.blocked;
    return await this.deps.old.running() ? OLD_PLUGIN_ON : null;
  }

  private async attempt(signal: AbortSignal): Promise<void> {
    await this.deps.old.gone(signal, () => this.block(OLD_PLUGIN_ON));
    if (signal.aborted) return;
    try {
      await this.deps.prepare();
      this.blocked = null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[staff-level-paseo] the plugin cannot start: ${message}`);
      this.block(`Staff Level Paseo cannot start: ${message}`);
      await this.sleep(RETRY_MS, signal);
    }
  }

  private block(reason: string): void {
    this.blocked = reason;
    this.decide();
  }
}
