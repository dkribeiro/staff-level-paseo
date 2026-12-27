// What a Markdown file says about itself in its first line.
import { isUtf8 } from "node:buffer";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";

const HEAD_BYTES = 64 * 1024;
const MAX_LINE = 300;

/** @param {string} path */
export function isMarkdown(path) {
  return /\.(md|markdown)$/i.test(path);
}

/** Whether a path is a Markdown file that every search reads as text. For a binary one, a search prints a message. @param {string} path */
export function isMarkdownText(path) {
  try {
    if (!isMarkdown(path) || !statSync(path).isFile()) return false;
    const bytes = readFileSync(path);
    return isUtf8(bytes) && !bytes.includes(0);
  } catch {
    return false;
  }
}

/** The first bytes of a file, without a byte order mark. @param {string} path */
export function readHead(path) {
  const file = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    return buffer.toString("utf8", 0, readSync(file, buffer, 0, HEAD_BYTES, 0)).replace(/^\ufeff/, "");
  } finally {
    closeSync(file);
  }
}

/**
 * The YAML front matter's lines, and where the text after it starts. Null when the text has none: a first
 * `---` that nothing closes is only a line across the page.
 * @param {string} text
 */
export function frontMatter(text) {
  const found = /^---[ \t]*\r?\n(?:([^]*?)\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
  return found && { lines: (found[1] ?? "").split(/\r?\n/), end: found[0].length };
}

/** @param {string[]} lines */
function description(lines) {
  const at = lines.findIndex((line) => /^description\s*:/.test(line));
  if (at === -1) return null;
  const value = (lines[at] ?? "").replace(/^description\s*:\s*/, "").trim();
  if (value !== "" && !/^[>|][-+\d]*$/.test(value)) return value.replace(/^(["'])(.*)\1$/, "$2");
  const block = [];
  for (const line of lines.slice(at + 1)) {
    if (!/^\s+\S/.test(line)) break;
    block.push(line.trim());
  }
  return block.join(" ") || null;
}

/** The value of a one-line `description = "…"` before the first table. @param {string} toml */
function tomlDescription(toml) {
  const top = toml.split(/^\s*\[/m)[0] ?? "";
  const [, basic, literal] = /^description\s*=\s*(?:("(?:[^"\\\n]|\\.)*")|'([^'\n]*)')[ \t]*(?:#.*)?\r?$/m.exec(top) ?? [];
  if (basic === undefined) return literal || null;
  try {
    return JSON.parse(basic) || null;
  } catch {
    return null;
  }
}

/** Where the object that a text starts with ends, or -1. @param {string} text */
function objectEnd(text) {
  let depth = 0;
  for (const { 0: part, index } of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}]/g)) {
    if (part === "{") depth += 1;
    if (part === "}") depth -= 1;
    if (depth === 0) return index + 1;
  }
  return -1;
}

/**
 * What must stay first in a file: front matter in YAML, TOML or JSON, or Pandoc's title block. `end` is
 * where the text after it starts, or null when that is not certain. Null when the file starts with text.
 * @param {string} text
 * @returns {{ end: number | null, description: string | null, title?: boolean } | null}
 */
export function opening(text) {
  const yaml = frontMatter(text);
  if (yaml) return { end: yaml.end, description: description(yaml.lines) };
  const unclear = { end: null, description: null };
  if (/^\+\+\+[ \t]*(?:\r?\n|$)/.test(text)) {
    const toml = /^\+\+\+[ \t]*\r?\n(?:([^]*?)\r?\n)?\+\+\+[ \t]*(?:\r?\n|$)/.exec(text);
    return toml ? { end: toml[0].length, description: tomlDescription(toml[1] ?? "") } : unclear;
  }
  // Not `{{…}}`, `{%…%}` or `{:…}`, which are text.
  if (/^\{(?:\s*["}]|[ \t]*(?:\r?\n|$))/.test(text)) {
    const end = objectEnd(text);
    const after = /^[ \t]*(?:\r?\n|$)/.exec(text.slice(end));
    if (end === -1 || !after) return unclear;
    try {
      const own = JSON.parse(text.slice(0, end)).description;
      return { end: end + after[0].length, description: typeof own === "string" ? own.replace(/\s+/g, " ").trim() || null : null };
    } catch {
      return unclear;
    }
  }
  if (text.startsWith("%")) {
    const title = /^(?:%(?:[ \t][^\n]*)?\r?\n(?:[ \t]+[^\s][^\n]*\n)*){1,3}[ \t]*\r?\n/.exec(text);
    return title ? { end: title[0].length, description: null, title: true } : unclear;
  }
  return null;
}

/** What a file says about when to read it, or null: its comment, or its front matter's description. @param {string} text */
export function whenToRead(text) {
  const first = opening(text);
  // What must stay first does, so the comment comes right after it.
  const start = first?.end ? text.slice(first.end).trimStart() : text;
  return first?.description ?? /^<!--\s*(When to read:.*?)\s*-->/i.exec(start)?.[1] ?? null;
}

/** One line that stands for the file. Never throws. @param {string} path */
export function firstLine(path) {
  let text;
  try {
    text = readHead(path);
  } catch {
    return "(cannot read the first line)";
  }
  if (text.includes("\0")) return "(not a text file)";
  const first = opening(text);
  const line = whenToRead(text) ?? (first?.end && !first.title
    ? "(front matter without a description)"
    : /^.*/.exec(text)?.[0].trim() || "(empty first line)");
  return line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line;
}
