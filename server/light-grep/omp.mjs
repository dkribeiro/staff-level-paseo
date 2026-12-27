// An Oh My Pi extension that shortens the result of its own grep tool. That result is a tree with
// anchors for edits, so it changes only when every match is in a Markdown file.
import { resolve } from "node:path";
import { isMarkdownText } from "./markdown.mjs";
import { fileLine, TOOL_NOTICE } from "./summary.mjs";

/** @param {any} event The `tool_result` event. */
export function shorterResult({ toolName, isError, details }) {
  const files = details?.fileMatches;
  if (toolName !== "grep" || isError || !Array.isArray(files) || files.length === 0) return undefined;
  const base = details.cwd ?? ".";
  if (!files.every(({ path }) => typeof path === "string" && isMarkdownText(resolve(base, path)))) return undefined;
  const lines = files.map(({ path, count }) => fileLine(path, resolve(base, path), count));
  return { content: [{ type: "text", text: [TOOL_NOTICE, ...lines].join("\n") }] };
}

/** @param {any} pi */
export default function lightGrep(pi) {
  pi.on("tool_result", async (/** @type {any} */ event) => {
    try {
      return shorterResult(event);
    } catch {
      return undefined;
    }
  });
}
