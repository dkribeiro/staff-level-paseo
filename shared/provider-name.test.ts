import assert from "node:assert/strict";
import test from "node:test";
import { accountName } from "./provider-name.ts";

test("an account is named properly, whether it is a harness or a vendor", () => {
  assert.deepEqual(
    ["claude", "omp", "google", "openai", "opencode-go", "github-copilot", "my-vendor"].map(accountName),
    ["Claude", "Oh My Pi", "Google", "OpenAI", "OpenCode Go", "GitHub Copilot", "My Vendor"],
  );
});
