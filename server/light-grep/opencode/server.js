// Shortens the result of OpenCode's own grep tool. OpenCode loads it only in a server of the agent's own.
import { isAbsolute } from "node:path";
import { isMarkdownText } from "../markdown.mjs";
import { fileLine, TOOL_NOTICE } from "../summary.mjs";

/** The tool prints `<path>:` and then `  Line 12: text` for each match. @param {string} text */
export function shorterText(text) {
  const printed = [];
  let shortened = false;
  /** @type {{ path: string, matches: number } | null} */
  let file = null;
  const close = () => {
    if (file) printed.push(fileLine(file.path, file.path, file.matches));
    file = null;
  };
  for (const line of text.split("\n")) {
    const path = /^(\S.*):$/.exec(line)?.[1];
    if (path !== undefined) {
      close();
      if (isAbsolute(path) && isMarkdownText(path)) {
        file = { path, matches: 0 };
        shortened = true;
        continue;
      }
    }
    if (file && /^ {2}Line \d+/.test(line)) file.matches += 1;
    else if (file && line.trim() !== "" && !line.startsWith(" ")) close();
    if (!file) printed.push(line);
  }
  close();
  return shortened ? `${TOOL_NOTICE}\n${printed.join("\n")}` : text;
}

export default {
  id: "staff-level-paseo.light-grep",
  /** @param {any} context */
  setup: async (context) => {
    await context.tool.hook("execute.after", (/** @type {any} */ event) => {
      if (event.tool !== "grep" || event.status !== "completed" || event.codemode) return;
      try {
        const { content } = event.result;
        if (!Array.isArray(content)) return;
        event.result = {
          ...event.result,
          content: content.map((part) => (part.type === "text" ? { ...part, text: shorterText(part.text) } : part)),
        };
      } catch {
        // The result stays as the tool made it.
      }
    });
  },
};
