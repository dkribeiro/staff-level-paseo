// The Claude Code hook. It loads light grep into the shell, shortens the Grep tool's result, and
// refuses a subagent without a model. A fault prints nothing, and Claude Code goes on as without it.
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { isMarkdownText } from "../markdown.mjs";
import { summarize, TOOL_NOTICE } from "../summary.mjs";
import { agentRefusal } from "./agent-model.mjs";

/** Claude Code runs this file's text before each shell command, after its own grep function is there. */
function loadInShell() {
  const { CLAUDE_ENV_FILE: file, STAFF_LIGHT_GREP_DIR: folder } = process.env;
  if (!file || !folder) return;
  const script = `'${`${folder}/shell.sh`.replaceAll("'", `'\\''`)}'`;
  const line = `if [ -r ${script} ]; then . ${script}; fi\n`;
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    // The hook that writes first makes the file.
  }
  if (!text.includes(line)) appendFileSync(file, text === "" || text.endsWith("\n") ? line : `\n${line}`);
}

/** @param {string} path */
function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** @param {any} event */
function shorterGrep({ tool_input: input, tool_response: response, cwd }) {
  if (response?.mode !== "content" || typeof response.content !== "string" || input["-o"]) return null;
  const only = typeof input.path === "string" && isFile(resolve(cwd, input.path)) ? input.path : null;
  if (only !== null && !isMarkdownText(resolve(cwd, only))) return null;
  const context = ["-A", "-B", "-C", "context"].some((name) => input[name]);
  const content = summarize(response.content, { base: cwd, only, numbered: input["-n"] !== false, context }, TOOL_NOTICE)
    .replace(/\n$/, "");
  if (content === response.content) return null;
  return { hookEventName: "PostToolUse", updatedToolOutput: { ...response, content, numLines: content.split("\n").length } };
}

/**
 * The user can switch the model rule off on the setup screen. The file is read at each call, so that this
 * also works in an agent that is open. One that is missing or cannot be read leaves the rule on.
 */
function modelRuleOff() {
  try {
    return JSON.parse(readFileSync(process.env.STAFF_FEATURES_FILE ?? "", "utf8")).requireModel === false;
  } catch {
    return false;
  }
}

/** @param {any} event */
function answer(event) {
  if (event.hook_event_name === "SessionStart") {
    loadInShell();
    return null;
  }
  if (event.hook_event_name === "PostToolUse") return shorterGrep(event);
  if (modelRuleOff()) return null;
  const reason = agentRefusal(event.tool_input ?? {}, event.cwd, process.env);
  return reason && { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason };
}

try {
  const output = answer(JSON.parse(readFileSync(0, "utf8")));
  if (output) process.stdout.write(JSON.stringify({ hookSpecificOutput: output }));
} catch {
  // Nothing printed: the call goes on unchanged.
}
