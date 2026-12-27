// Reads the shell's command line, only to learn where a pipe ends. It never runs or changes it.

/** @typedef {{ word: string } | { operator: string }} Token */

/**
 * The words and operators of a command, or null for syntax that can send output somewhere this
 * reader does not follow: substitutions, subshells, here-documents, or a write to a file.
 * @param {string} text
 * @returns {Token[] | null}
 */
function tokens(text) {
  /** @type {Token[]} */
  const found = [];
  /** @type {string | null} */
  let word = null;
  // The next word is the file of a redirection.
  let file = false;
  const end = () => {
    if (word === null) return;
    if (!file) found.push({ word });
    word = null;
    file = false;
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    const next = text.charAt(index + 1);
    if (char === "\\") {
      word = (word ?? "") + (next === "\n" ? "" : next);
      index += 1;
    } else if (char === "'") {
      const close = text.indexOf("'", index + 1);
      if (close === -1) return null;
      word = (word ?? "") + text.slice(index + 1, close);
      index = close;
    } else if (char === '"') {
      word ??= "";
      for (index += 1; text.charAt(index) !== '"'; index += 1) {
        if (index >= text.length || text.charAt(index) === "`") return null;
        if (text.charAt(index) === "$" && text.charAt(index + 1) === "(") return null;
        if (text.charAt(index) === "\\") index += 1;
        word += text.charAt(index);
      }
    } else if (char === "`" || char === "(" || char === ")" || (char === "#" && word === null)) {
      return null;
    } else if (char === "<") {
      if (/[<(>&]/.test(next)) return null;
      end();
      file = true;
    } else if (char === ">") {
      // Only the error stream may go elsewhere.
      if (word !== "2" || next === "(") return null;
      word = null;
      if (next === "&") {
        if (text.charAt(index + 2) !== "1") return null;
        index += 2;
      } else {
        if (next === ">") index += 1;
        file = true;
      }
    } else if (char === "|" || char === "&" || char === ";" || char === "\n") {
      end();
      if (char === "|" && next === "&") return null;
      if (char === "&" && next === ">") return null;
      const double = next === char && (char === "|" || char === "&");
      found.push({ operator: double ? char + char : char });
      if (double) index += 1;
    } else if (/\s/.test(char)) {
      end();
    } else {
      word = (word ?? "") + char;
    }
  }
  end();
  return found;
}

/** Claude Code runs `… && eval '<command>' < /dev/null && pwd …`: the command inside, or the text itself. @param {string} text */
function agentCommand(text) {
  const before = "&& eval ";
  const start = text.indexOf(before);
  const stop = text.lastIndexOf(" < /dev/null && pwd -P >|");
  if (start === -1 || stop < start) return text;
  const inner = tokens(text.slice(start + before.length, stop));
  const [only] = inner ?? [];
  return inner?.length === 1 && only && "word" in only ? only.word : null;
}

/** @param {string[]} args */
function takesNoFile(args) {
  return /^(\s?(-\d+|-[nc]\s?\d+|--(lines|bytes)=\d+))*$/.test(args.join(" "));
}

/** Words that stand before a command, some with options of their own. */
const BEFORE = new Set("if then elif else while until do ! { time command builtin exec noglob nocorrect - coproc".split(" "));
/** These run text or files that this reader does not see. */
const HIDES = new Set(["eval", "source", ".", "trap", "alias", "emulate"]);
const SEARCHES = new Set(["grep", "rg", "git"]);

/** The program that a simple command runs. @param {string[]} words */
function program(words) {
  let prefixed = false;
  for (const word of words) {
    if (/^[A-Za-z_]\w*\+?=/.test(word)) continue;
    if (BEFORE.has(word)) prefixed = true;
    else if (!prefixed || !word.startsWith("-")) return word;
  }
  return "";
}

/**
 * Whether every pipe in the command surely goes to a `head` that prints for the agent.
 * @param {string} text
 */
export function endsInHead(text) {
  const command = agentCommand(text);
  const found = command === null ? null : tokens(command);
  if (!found) return false;
  /** @type {Array<{ words: string[], operator: string }>} */
  const commands = [{ words: [], operator: "" }];
  for (const token of found) {
    const last = commands.at(-1);
    if (!last) return false;
    if ("word" in token) {
      last.words.push(token.word);
    } else {
      last.operator = token.operator;
      commands.push({ words: [], operator: "" });
    }
  }
  if (commands.some(({ words }) => HIDES.has(program(words)) || program(words).includes("$"))) return false;
  const pipes = commands.flatMap(({ operator }, index) => operator === "|" ? [index] : []);
  return pipes.length > 0 && pipes.every((index) => {
    const [name, ...args] = commands[index + 1]?.words ?? [];
    if (name !== "head" || !takesNoFile(args) || commands[index + 1]?.operator === "|") return false;
    // With more than one, a loop or a function before a pipe can have another one inside.
    return pipes.length === 1 || SEARCHES.has(program(commands[index]?.words ?? []));
  });
}
