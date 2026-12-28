// This plugin under its old name can still be installed. Two copies would pause and resume the
// same agents, and Paseo refuses to open an agent that gets one tool from two plugins.
import { setTimeout as delay } from "node:timers/promises";
import { withTimeLimit } from "./time-limit.ts";

/** Hooks ask on every agent launch, so an answer that does not come must not hold them. */
const ANSWER_MS = 5_000;
const POLL_MS = 15_000;
const CLOSING_MS = 5_000;
const RETRY_MS = 2_000;
const FIRST_ANSWER_TRIES = 5;

export const OLD_PLUGIN_ON = "Staff Level Paseo waits while the plugin usage-limits, its old version, is on: it leaves your agents alone, except that it still refuses an agent without a model, unless you switched that off. If it had already started, its usage records, the weekly review and the tools server go on. Turn usage-limits off in Settings → Plugins; its data is then copied here, unless that was done before.";

interface OldPluginDeps {
  isRunning(): Promise<boolean>;
  sleep?: (ms: number, signal: AbortSignal) => Promise<unknown>;
  answerMs?: number;
}

export class OldPlugin {
  private readonly isRunning: () => Promise<boolean>;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<unknown>;
  private readonly answerMs: number;
  private last: boolean | null = null;

  constructor({ isRunning, sleep, answerMs }: OldPluginDeps) {
    this.isRunning = isRunning;
    this.answerMs = answerMs ?? ANSWER_MS;
    this.sleep = sleep ?? ((ms, signal) => delay(ms, undefined, { signal, ref: false }));
  }

  /** Whether it runs now. Without an answer the last one holds; with none ever, it counts as off. */
  async running(): Promise<boolean> {
    try {
      this.last = await withTimeLimit(this.isRunning(), this.answerMs);
    } catch (error) {
      console.error(`[staff-level-paseo] cannot check for the old plugin: ${error instanceof Error ? error.message : String(error)}`);
    }
    return this.last ?? false;
  }

  /**
   * Resolves once the old plugin is off and its files are closed. `onRunning` is told when there is
   * something to wait for. Rejects when `signal` aborts.
   */
  async gone(signal: AbortSignal, onRunning: () => void = () => {}): Promise<void> {
    let running = await this.running();
    for (let tries = 1; this.last === null && tries < FIRST_ANSWER_TRIES; tries += 1) {
      await this.sleep(RETRY_MS, signal);
      if (signal.aborted) throw new Error("The wait for the old plugin was aborted.");
      running = await this.running();
    }
    if (!running) return;
    onRunning();
    console.log(`[staff-level-paseo] ${OLD_PLUGIN_ON}`);
    while (running) {
      await this.sleep(POLL_MS, signal);
      if (signal.aborted) throw new Error("The wait for the old plugin was aborted.");
      running = await this.running();
    }
    await this.sleep(CLOSING_MS, signal);
    if (signal.aborted) throw new Error("The wait for the old plugin was aborted.");
  }
}
