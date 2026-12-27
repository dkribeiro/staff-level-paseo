interface ProviderModels {
  models?: readonly { id: string; label: string }[];
}

/** The name that Paseo gives a model, or its id. */
export function modelName(entries: readonly ProviderModels[], id: string): string {
  for (const { models } of entries) {
    const model = models?.find((candidate) => candidate.id === id);
    if (model) return model.label;
  }
  return id;
}
