// Turns the matches in Markdown files into one line for each file.
import { readdirSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { firstLine, isMarkdown, isMarkdownText } from "./markdown.mjs";

/** @typedef {import("./arguments.mjs").SearchPlan} SearchPlan */

// Plain statements: an agent that was told nothing about light grep must not read an order in them.
const SHOWN = "[light grep] Markdown files are shown as their first line and a match count, not the matching lines. "
  + "The light_grep tool lists the first line of every Markdown file in a folder.";
export const SHELL_NOTICE = `${SHOWN} The same command with --full prints the matching lines.`;
/** For a search tool that has no such argument. */
export const TOOL_NOTICE = `${SHOWN} \`grep --full\` in the shell prints the matching lines, and reading the file shows all of it.`;

/** One Markdown file's line. @param {string} name @param {string} file @param {number} count @param {string} unit */
export function fileLine(name, file, count, unit = "match") {
  const plural = unit === "match" ? "matches" : `${unit}s`;
  return `${name}: ${firstLine(file)} (${count} ${count === 1 ? unit : plural})`;
}

/** Which file a line comes from. `markdown`: it is certain, and the file can be summarized. @typedef {{ path: string, markdown: boolean, match: boolean }} Owner */

/** No path is longer, on any system. */
const MAX_PATH = 4096;

/** What a search says about a binary file, in place of its matches. */
const BINARY_MESSAGES = [
  /^Binary file (.+) matches\r?\n?$/,
  /^grep: (.+): binary file matches\r?\n?$/,
  /^(.+?): (?:binary file matches \(|WARNING: stopped searching binary file)/,
];

/** Follows the output of one search. `write` gets the bytes to print. */
export class Summary {
  /** @type {Map<string, "markdown" | "other" | null>} */
  #kinds = new Map();
  /** For each folder, the names that another name there continues with one of `:=-`. @type {Map<string, Set<string>>} */
  #continued = new Map();
  /** @type {{ path: string, matches: number, lines: number } | null} */
  #file = null;
  #noticed = false;
  #separator = false;
  #printed = false;
  #lost = false;

  /**
   * @param {SearchPlan} plan
   * @param {string} notice
   * @param {(bytes: Buffer | string) => void} write
   * @param {{ noticeLast?: boolean }} [options]
   */
  constructor(plan, notice, write, { noticeLast = false } = {}) {
    this.plan = plan;
    this.notice = notice;
    this.write = write;
    this.noticeLast = noticeLast;
  }

  /** One line with its line break. @param {Buffer} bytes */
  line(bytes) {
    if (this.#lost) {
      this.write(bytes);
      return;
    }
    const text = bytes.toString("utf8");
    const { only, context } = this.plan;
    if (/^--\r?\n?$/.test(text) && (context || only === null)) {
      this.#separator = true;
      return;
    }
    const owner = only === null ? this.#owner(text) : this.#onlyOwner(text, only);
    if (owner?.markdown) {
      this.#count(owner.path, owner.match);
      return;
    }
    this.#close();
    if (this.#separator && this.#printed) this.write("--\n");
    this.#separator = false;
    this.#printed = true;
    // A line from no searched file, as half of a file name with a line break in it: the lines after
    // it can look like another file's, so nothing more is summarized.
    this.#lost = owner === null;
    this.write(bytes);
  }

  end() {
    this.#close();
    if (this.noticeLast && this.#noticed) this.write(`${this.notice}\n`);
  }

  /** The file that a `path:12:text` line names. @param {string} text @returns {Owner | null} */
  #owner(text) {
    for (const message of BINARY_MESSAGES) {
      const path = message.exec(text)?.[1];
      if (path !== undefined && this.#kind(path)) return { path, markdown: false, match: true };
    }
    for (const { index } of text.matchAll(/[:=-]/g)) {
      if (index > MAX_PATH) return null;
      const path = text.slice(0, index);
      const kind = this.#kind(path);
      if (!kind) continue;
      if (this.plan.numbered && !/^\d+[:=-]/.test(text.slice(index + 1))) return null;
      return { path, markdown: kind === "markdown", match: text.charAt(index) === ":" };
    }
    return null;
  }

  /** @param {string} text @param {string} path @returns {Owner | null} */
  #onlyOwner(text, path) {
    const named = text.startsWith(path) && /[:=-]/.test(text.charAt(path.length));
    const rest = named ? text.slice(path.length + 1) : text;
    if (this.plan.numbered && !/^\d+[:=-]/.test(rest)) return null;
    const match = named ? text.charAt(path.length) === ":" : this.plan.numbered ? /^\d+:/.test(text) : !this.plan.context;
    return { path, markdown: true, match };
  }

  /** @param {string} path */
  #kind(path) {
    let kind = this.#kinds.get(path);
    if (kind === undefined) {
      kind = this.#look(path);
      this.#kinds.set(path, kind);
    }
    return kind;
  }

  /** @param {string} path @returns {"markdown" | "other" | null} */
  #look(path) {
    const file = resolve(this.plan.base, path);
    try {
      if (path === "" || !statSync(file).isFile()) return null;
      if (!isMarkdown(path) || !isMarkdownText(file)) return "other";
      // With a neighbour `a.md-old`, a line that starts with `a.md-` can be from either.
      return this.#continuedIn(dirname(file)).has(basename(file)) ? "other" : "markdown";
    } catch {
      return null;
    }
  }

  /** @param {string} folder */
  #continuedIn(folder) {
    let names = this.#continued.get(folder);
    if (!names) {
      names = new Set();
      for (const entry of readdirSync(folder)) {
        for (const { index } of entry.matchAll(/[:=-]/g)) names.add(entry.slice(0, index));
      }
      this.#continued.set(folder, names);
    }
    return names;
  }

  /** @param {string} path @param {boolean} match */
  #count(path, match) {
    if (this.#file?.path !== path) {
      this.#close();
      this.#file = { path, matches: 0, lines: 0 };
    }
    if (!this.#file) return;
    this.#file.lines += 1;
    if (match) this.#file.matches += 1;
  }

  #close() {
    const file = this.#file;
    if (!file) return;
    this.#file = null;
    if (!this.#noticed && !this.noticeLast) this.write(`${this.notice}\n`);
    this.#noticed = true;
    const [count, unit] = file.matches > 0 ? [file.matches, "match"] : [file.lines, "line"];
    this.write(`${fileLine(file.path, resolve(this.plan.base, file.path), count, unit)}\n`);
  }
}

/** The same for output that is already complete. @param {string} text @param {SearchPlan} plan @param {string} notice */
export function summarize(text, plan, notice) {
  /** @type {string[]} */
  const printed = [];
  const summary = new Summary(plan, notice, (bytes) => printed.push(bytes.toString()));
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) summary.line(Buffer.from(line));
  summary.end();
  return printed.join("");
}
