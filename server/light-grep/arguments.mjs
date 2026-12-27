// Reads the arguments of a search to learn which file each output line belongs to.
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { isMarkdown, isMarkdownText } from "./markdown.mjs";

/**
 * @typedef {object} SearchPlan
 * @property {string} base The folder that the printed paths start from.
 * @property {string | null} only The one Markdown file searched: its lines can come without a name.
 * @property {boolean} numbered Lines carry their number.
 * @property {boolean} context Lines around a match are printed too.
 */

const words = (/** @type {string} */ text) => new Set(text.split(/\s+/).filter(Boolean));

/** A flag in none of these lists ends the analysis: the output may have a shape this program does not know. */
export const GREP = {
  flags: "EFGPivwxynHrRsabIU",
  values: "efmABCdD",
  digits: true,
  longFlags: words(`extended-regexp fixed-strings basic-regexp perl-regexp ignore-case no-ignore-case invert-match
    word-regexp line-regexp line-number with-filename recursive dereference-recursive no-messages text byte-offset
    binary line-buffered color colour`),
  longValues: words(`regexp file max-count after-context before-context include exclude exclude-dir
    exclude-from directories devices binary-files`),
};

export const RG = {
  flags: "iSsFwxvnNHuaLzPUb.",
  values: "efgtTmABCMrjEd",
  digits: false,
  longFlags: words(`ignore-case smart-case case-sensitive fixed-strings word-regexp line-regexp invert-match
    line-number no-line-number with-filename hidden no-hidden no-ignore no-ignore-vcs no-ignore-parent no-ignore-dot
    no-ignore-global no-ignore-exclude no-ignore-files unrestricted text follow no-follow search-zip pcre2 multiline
    multiline-dotall no-heading column byte-offset trim no-messages no-config mmap no-mmap crlf one-file-system
    glob-case-insensitive max-columns-preview vimgrep line-buffered block-buffered`),
  longValues: words(`regexp file glob iglob type type-not type-add type-clear max-count after-context before-context
    context max-columns replace threads encoding max-depth maxdepth max-filesize sort sortr engine ignore-file
    dfa-size-limit regex-size-limit color colors`),
};

export const GIT_GREP = {
  flags: "aIiwvEGFPnHrWp",
  values: "efmABC",
  digits: true,
  longFlags: words(`cached no-index untracked exclude-standard no-exclude-standard text ignore-case word-regexp
    invert-match extended-regexp basic-regexp fixed-strings perl-regexp line-number column show-function
    function-context recursive no-recursive textconv no-textconv recurse-submodules all-match and or not no-color`),
  longValues: words("max-depth threads after-context before-context context max-count"),
};

/** @param {string[]} args @param {typeof GREP} syntax */
function parse(args, syntax) {
  /** @type {Array<[string, string]>} */
  const options = [];
  /** @type {string[]} */
  const operands = [];
  const queue = [...args];
  for (let word = queue.shift(); word !== undefined; word = queue.shift()) {
    if (word === "--") {
      operands.push(...queue);
      break;
    }
    if (word === "-" || !word.startsWith("-")) {
      operands.push(word);
    } else if (word.startsWith("--")) {
      const at = word.indexOf("=");
      const name = word.slice(2, at === -1 ? undefined : at);
      const inline = at === -1 ? null : word.slice(at + 1);
      if ((name === "color" || name === "colour") && inline !== null) {
        if (inline !== "never" && inline !== "auto") return null;
      } else if (name === "context" && inline !== null) {
        // The grep of BSD takes no other form, and GNU grep takes the next word too.
        options.push([name, inline]);
      } else if (syntax.longValues.has(name)) {
        const value = inline ?? queue.shift();
        if (value === undefined || (name === "color" && value !== "never" && value !== "auto")) return null;
        options.push([name, value]);
      } else if (syntax.longFlags.has(name) && inline === null) {
        options.push([name, ""]);
      } else {
        return null;
      }
    } else if (syntax.digits && /^-\d+$/.test(word)) {
      options.push(["context", word.slice(1)]);
    } else {
      for (let index = 1; index < word.length; index += 1) {
        const letter = word.charAt(index);
        if (syntax.values.includes(letter)) {
          const value = word.slice(index + 1) || queue.shift();
          if (value === undefined) return null;
          options.push([letter, value]);
          break;
        }
        if (!syntax.flags.includes(letter)) return null;
        options.push([letter, ""]);
      }
    }
  }
  return { options, operands };
}

/** The folder and arguments of a `git ... grep ...`, or null. @param {string[]} args @param {string} cwd */
function gitGrep(args, cwd) {
  let base = cwd;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index];
    if (word === "grep") return { base, args: args.slice(index + 1) };
    if (word === "-C") base = resolve(base, args[index += 1] ?? "");
    else if (word === "-c") index += 1;
    else if (word !== "--no-pager") return null;
  }
  return null;
}

/**
 * The arguments with the ones that ripgrep reads from its config file: one on each line, before the others.
 * @param {string[]} args
 * @param {string | undefined} config
 */
function withConfig(args, config) {
  if (!config || parse(args, RG)?.options.some(([name]) => name === "no-config")) return args;
  const lines = readFileSync(config, "utf8").split("\n").map((line) => line.trim());
  return [...lines.filter((line) => line !== "" && !line.startsWith("#")), ...args];
}

/** @param {string} path */
function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * How to read the output of a search, or null when it must stay as it is.
 * @param {string} tool "grep", "rg" or "git"
 * @param {string[]} args
 * @param {{ cwd: string, stdin: boolean, env?: Readonly<Record<string, string | undefined>> }} situation `stdin`: a pipe or a file is waiting there.
 * @returns {SearchPlan | null}
 */
export function searchPlan(tool, args, { cwd, stdin, env = {} }) {
  const git = tool === "git" ? gitGrep(args, cwd) : null;
  if (tool === "git" && !git) return null;
  // The grep of macOS and BSD still takes options from here.
  if (tool === "grep" && env.GREP_OPTIONS) return null;
  const parsed = git ? parse(git.args, GIT_GREP)
    : tool === "rg" ? parse(withConfig(args, env.RIPGREP_CONFIG_PATH), RG) : parse(args, GREP);
  if (!parsed) return null;
  const { options, operands } = parsed;
  const has = (/** @type {string[]} */ ...names) => options.some(([name]) => names.includes(name));
  if (options.some(([name, value]) => (name === "f" || name === "file") && value === "-")) return null;
  const shape = {
    base: git ? git.base : cwd,
    only: null,
    numbered: has("n", "line-number") && !has("N", "no-line-number"),
    context: has("A", "B", "C", "after-context", "before-context", "context"),
  };
  // git grep always prints names.
  if (git) return shape;
  const paths = has("e", "regexp", "f", "file") ? operands : operands.slice(1);
  if (paths.includes("-")) return null;
  if (paths.length === 0) {
    const recursive = has("r", "R", "recursive", "dereference-recursive")
      || options.some(([name, value]) => (name === "d" || name === "directories") && value === "recurse");
    return (tool === "rg" ? !stdin : recursive) ? shape : null;
  }
  if (paths.every((path) => !isMarkdown(path) && isFile(resolve(cwd, path)))) return null;
  const [path] = paths;
  if (paths.length === 1 && path !== undefined && isFile(resolve(cwd, path))) {
    return isMarkdownText(resolve(cwd, path)) ? { ...shape, only: path } : null;
  }
  return shape;
}
