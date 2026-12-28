// The user's setup choices, in one file that is written whole.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { defaultFeatures, featuresSchema, type Features, type FeaturesChange } from "../shared/features.ts";
import { dataDir } from "./data-dir.ts";

/** In the plugin's data folder. Light grep's hook reads it too. */
export const FEATURES_FILE = "features.json";

/** What the setup screen sent, over what is saved. */
export function applyChange(features: Features, { review, ...change }: FeaturesChange): Features {
  return { ...features, ...change, review: { ...features.review, ...review } };
}

export class FeaturesStore {
  private readonly path: string;
  private readonly now: () => number;
  private writes: Promise<unknown> = Promise.resolve();

  constructor(directory = dataDir(), now: () => number = Date.now) {
    this.path = join(directory, FEATURES_FILE);
    this.now = now;
  }

  /** Rejects when the file cannot be read, so that broken settings are never taken for new ones. */
  read(): Promise<Features> {
    return this.enqueue(() => this.current());
  }

  /**
   * Whether a new agent needs a model. It creates no file, because agents are created before the plugin has
   * started too. The rule holds while the choices cannot be read.
   */
  requiresModel(): Promise<boolean> {
    return this.enqueue(async () => (await this.load())?.requireModel ?? true).catch((error: unknown) => {
      console.error(`[staff-level-paseo] ${error instanceof Error ? error.message : String(error)}`);
      return true;
    });
  }

  update(change: (features: Features) => Features): Promise<Features> {
    return this.enqueue(async () => {
      const features = featuresSchema.parse(change(await this.current()));
      await this.write(features);
      return features;
    });
  }

  private async current(): Promise<Features> {
    return (await this.load()) ?? this.create();
  }

  private async create(): Promise<Features> {
    const features = defaultFeatures(new Date(this.now()).toISOString());
    await this.write(features);
    return features;
  }

  private async load(): Promise<Features | null> {
    try {
      return featuresSchema.parse(JSON.parse(await readFile(this.path, "utf8")));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw new Error(`The setup choices in ${this.path} cannot be read. Repair or delete the file.`, { cause: error });
    }
  }

  private async write(features: Features): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temporaryPath = `${this.path}.${process.pid}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(features, null, 2)}\n`, { mode: 0o600 });
    await rename(temporaryPath, this.path);
  }

  private enqueue<Result>(task: () => Promise<Result>): Promise<Result> {
    const result = this.writes.then(task);
    this.writes = result.catch(() => undefined);
    return result;
  }
}
