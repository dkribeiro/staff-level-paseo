// Proper names for harnesses and model vendors: the accounts that usage is shown under.
const HARNESSES = new Map([
  ["claude", "Claude"],
  ["codex", "Codex"],
  ["opencode", "OpenCode"],
  ["pi", "Pi"],
  ["omp", "Oh My Pi"],
]);
const VENDORS = new Map([
  ["anthropic", "Anthropic"],
  ["openai", "OpenAI"],
  ["openai-codex", "Codex"],
  ["opencode-go", "OpenCode Go"],
  ["openrouter", "OpenRouter"],
  ["google", "Google"],
  ["google-vertex", "Google Vertex"],
  ["amazon-bedrock", "Amazon Bedrock"],
  ["github-copilot", "GitHub Copilot"],
  ["xai", "xAI"],
  ["zai", "Z.AI"],
  ["minimax", "MiniMax"],
  ["deepseek", "DeepSeek"],
]);

/** A harness's name; else the id as it is, which can be a provider that the user set up. */
export function displayName(provider: string): string {
  return HARNESSES.get(provider) ?? provider;
}

/** For a usage row, whose account is a harness or a model vendor. An id that nobody named gets capital letters. */
export function accountName(account: string): string {
  return HARNESSES.get(account) ?? VENDORS.get(account)
    ?? account.replace(/(^|[-_ ])([a-z])/g, (_match, gap: string, letter: string) => `${gap ? " " : ""}${letter.toUpperCase()}`);
}
