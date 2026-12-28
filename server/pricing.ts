import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";

const PRICES_URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
// Below the 20 seconds Paseo gives a usage fetch, which can be waiting on this download.
const FETCH_TIMEOUT_MS = 10_000;
const RETRY_PAUSE_MS = 5 * 60 * 1000;
// Anthropic bills a 1-hour cache write at 2x input, against 1.25x for the 5-minute write.
const ONE_HOUR_WRITE_FACTOR = 1.6;

export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

export interface PricedTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

const modelPrice = z.object({
  input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite5m: z.number(), cacheWrite1h: z.number(),
});

/** What a download writes. Without a date, a file would never look old enough to be downloaded again. */
const priceFile = z.object({ fetchedAt: z.iso.datetime(), prices: z.record(z.string(), modelPrice) });

type PriceFile = z.infer<typeof priceFile>;

function rate(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function toPrices(raw: unknown): Record<string, ModelPrice> {
  const prices: Record<string, ModelPrice> = {};
  if (typeof raw !== "object" || raw === null) return prices;
  for (const [model, entry] of Object.entries(raw)) {
    if (typeof entry !== "object" || entry === null) continue;
    const fields = entry as Record<string, unknown>;
    const input = rate(fields.input_cost_per_token);
    const output = rate(fields.output_cost_per_token);
    if (input === null || output === null) continue;
    const cacheWrite5m = rate(fields.cache_creation_input_token_cost) ?? input;
    prices[model] = {
      input,
      output,
      cacheRead: rate(fields.cache_read_input_token_cost) ?? input,
      cacheWrite5m,
      cacheWrite1h: rate(fields.cache_creation_input_token_cost_above_1hr) ?? cacheWrite5m * ONE_HOUR_WRITE_FACTOR,
    };
  }
  return prices;
}

export function priceKeys(vendor: string, model: string): string[] {
  const keys = vendor ? [`${vendor.replaceAll("-", "_")}/${model}`] : [];
  keys.push(model);
  const undated = model.replace(/-\d{8}$/, "");
  if (undated !== model) keys.push(undated);
  return keys;
}

export function costOf(
  prices: Record<string, ModelPrice>,
  vendor: string,
  model: string,
  tokens: PricedTokens,
  recordedCostUsd: number | null,
): number | null {
  const key = priceKeys(vendor, model).find((candidate) => prices[candidate]);
  if (!key) return recordedCostUsd !== null && recordedCostUsd > 0 ? recordedCostUsd : null;
  const price = prices[key];
  return (
    tokens.input * price.input +
    tokens.output * price.output +
    tokens.cacheRead * price.cacheRead +
    tokens.cacheWrite5m * price.cacheWrite5m +
    tokens.cacheWrite1h * price.cacheWrite1h
  );
}

export class PriceBook {
  private file: PriceFile | null = null;
  private refreshing: Promise<void> | null = null;
  private retryAt = 0;
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  fetchedAt(): string | null {
    return this.file?.fetchedAt ?? null;
  }

  async ready(): Promise<void> {
    if (!this.file) {
      try {
        this.file = priceFile.parse(JSON.parse(await readFile(this.path, "utf8")));
      } catch {
        this.file = null;
      }
    }
    // A date in the future would keep a file from ever being renewed.
    const age = this.file ? Date.now() - Date.parse(this.file.fetchedAt) : null;
    const stale = age === null || age < 0 || age > MAX_AGE_MS;
    if (stale && !this.refreshing && Date.now() >= this.retryAt) {
      this.refreshing = this.refresh().finally(() => {
        this.refreshing = null;
      });
    }
    // Old prices serve while new ones download; with none, every caller waits.
    if (!this.file) await this.refreshing;
  }

  cost(vendor: string, model: string, tokens: PricedTokens, recordedCostUsd: number | null): number | null {
    return costOf(this.file?.prices ?? {}, vendor, model, tokens, recordedCostUsd);
  }

  private async refresh(): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const response = await fetch(PRICES_URL, { signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const prices = toPrices(await response.json());
      if (Object.keys(prices).length === 0) throw new Error("the download has no prices");
      const file: PriceFile = { fetchedAt: new Date().toISOString(), prices };
      this.file = file;
      await writeFile(this.path, JSON.stringify(file));
    } catch (error) {
      this.retryAt = Date.now() + RETRY_PAUSE_MS;
      console.error("[staff-level-paseo] cannot refresh model prices", error);
    } finally {
      clearTimeout(timer);
    }
  }
}
