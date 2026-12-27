// Reads a command line as a shell does, as far as hiding its secrets needs: words, quotes, comments,
// heredocs and pipelines, also in the command lines inside it. It runs in linear time.

export interface Range {
  start: number;
  end: number;
}

/** A shell or subshell: `cd` in it does not move the ones around it. */
export interface Scope {
  parent: Scope | null;
}

export interface Command extends Range {
  words: Range[];
  hereStrings: Range[];
  hereDocs: Range[];
  /** The files that its output is redirected to. */
  outputs: Range[];
  /** False for a text that only looks like a command, such as a commit message. */
  runs: boolean;
  /** Inside a quoted text or a heredoc. */
  inText: boolean;
  scope: Scope;
}

export interface Shell {
  commands: Command[];
  /** Each command that another one gets its input from, by index: [first, last of the sources, receiver]. */
  pipes: Array<[from: number, to: number, receiver: number]>;
  /** For each character, 1 where a quote is open. */
  quoted: Uint8Array;
  /** For each character, where the command line that it is in ends. */
  limit: Int32Array;
}

const MAX_DEPTH = 4;
const MAX_NAME = 80;
const MAX_NESTED_PARENTHESES = 50;
const RUNS_ITS_TEXT = /^(?:ba|z|da|k|fi)?sh$|^(?:su|ssh|eval)$/;

/** `text` without its quotes, to compare a word with a name. */
export function plain(text: string): string {
  return /["'\\]/.test(text) ? text.replace(/\\?["']|\$(?=["'])|\\\r?\n/g, "") : text;
}

export function baseName(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

/** The end of a `$'…'` text, whose quote can be escaped, or the end of the limit. */
export function ansiQuoteEnd(text: string, start: number, limit = text.length): number {
  let index = start;
  while (index < limit && text[index] !== "'") index += text[index] === "\\" ? 2 : 1;
  return Math.min(index, limit);
}

/** The place after the `)` that closes what is open at `start`, or the end of the limit. */
export function parenthesisEnd(text: string, start: number, limit: number, nesting = 0): number {
  let index = start;
  while (index < limit) {
    const character = text[index];
    if (character === ")") return index + 1;
    if (character === "\\") {
      index += 2;
    } else if (character === "'") {
      const end = text.indexOf("'", index + 1);
      index = end === -1 || end >= limit ? limit : end + 1;
    } else if (character === "(" && nesting < MAX_NESTED_PARENTHESES) {
      index = parenthesisEnd(text, index + 1, limit, nesting + 1);
    } else {
      index += 1;
    }
  }
  return limit;
}

interface Context {
  from: number;
  to: number;
  depth: number;
  /** Inside a double-quoted text a quote has a backslash before it. */
  escaped: boolean;
  /** In a heredoc a quote that does not close on its line is an apostrophe. */
  byLine: boolean;
  /** Whether quotes and limits here are those of a command line of its own. */
  own: boolean;
  /** Whether the commands here run, and those in a `$(…)` here. */
  runs: boolean;
  expands: boolean;
  inText: boolean;
}

class Reader {
  readonly shell: Shell;
  private readonly text: string;

  constructor(text: string) {
    this.text = text;
    this.shell = { commands: [], pipes: [], quoted: new Uint8Array(text.length + 1), limit: new Int32Array(text.length + 1).fill(text.length) };
  }

  read(context: Context): void {
    const { text, shell } = this;
    const { from, to, depth, escaped, byLine, own, runs, expands, inText } = context;
    if (own) {
      shell.quoted.fill(0, from, to);
      shell.limit.fill(to, from, to);
    }
    const nested: Context[] = [];
    /** No quote of this kind closes before that place. */
    const unclosed = { "'": -1, '"': -1 };
    let command: Command | null = null;
    let word = -1;
    let target: "word" | "input" | "output" | "hereString" | "hereDoc" = "word";
    let waiting: Array<{ delimiter: string; indented: boolean; quoted: boolean; runs: boolean; command: Command }> = [];
    let scope: Scope = { parent: null };
    let dashed = false;
    let runsItsText = false;
    const groups: number[] = [];
    let unit = shell.commands.length;
    let source = -1;
    let index = from;

    const current = (): Command => {
      if (!command) {
        command = { start: index, end: index, words: [], hereStrings: [], hereDocs: [], outputs: [], runs, inText, scope };
        if (source >= 0) shell.pipes.push([source, shell.commands.length - 1, shell.commands.length]);
        unit = shell.commands.length;
        runsItsText = false;
        shell.commands.push(command);
      }
      return command;
    };
    const endWord = (): void => {
      if (word < 0) return;
      const range = { start: word, end: index };
      const owner = current();
      if (target === "word") {
        owner.words.push(range);
        runsItsText ||= index - word < MAX_NAME && RUNS_ITS_TEXT.test(baseName(plain(text.slice(word, index))));
      }
      if (target === "output") owner.outputs.push(range);
      else if (target === "hereString") owner.hereStrings.push(range);
      else if (target === "hereDoc") waiting.push({
        delimiter: plain(text.slice(word, index)), indented: dashed, quoted: /["'\\]/.test(text.slice(word, index)), runs: runs && runsItsText, command: owner,
      });
      owner.end = index;
      target = "word";
      word = -1;
    };
    const endCommand = (piped: boolean): void => {
      endWord();
      if (piped) {
        if (source < 0) source = unit;
      } else {
        source = -1;
        unit = shell.commands.length;
      }
      command = null;
    };
    /** Whether the character here is the first of a command. */
    const startsCommand = (): boolean => word === index && command?.start === index;
    const lineEnd = (start: number): number => {
      const end = text.indexOf("\n", start);
      return end === -1 || end > to ? to : end;
    };
    /** The place of the closing quote, or -1. */
    const closing = (quote: "'" | '"', start: number, ansi: boolean): number => {
      if (start <= unclosed[quote]) return -1;
      const until = byLine ? lineEnd(start) : to;
      let end = start;
      if (ansi) {
        end = ansiQuoteEnd(text, start, until);
      } else if (quote === "'") {
        end = text.indexOf("'", start);
        if (end === -1 || end > until) end = until;
      } else if (escaped) {
        end = text.indexOf('\\"', start);
        if (end === -1 || end > until) end = until;
      } else {
        while (end < until && text[end] !== '"') {
          if (text[end] === "\\") end += 2;
          else if (text[end] === "$" && text[end + 1] === "(") end = parenthesisEnd(text, end + 2, until);
          else end += 1;
        }
      }
      if (end < until) return end;
      unclosed[quote] = until;
      return -1;
    };
    const heredocs = (): void => {
      for (const { delimiter, indented, quoted, runs: bodyRuns, command: owner } of waiting) {
        const start = index;
        while (index < to) {
          const end = lineEnd(index);
          const line = text.slice(index, end).replace(/\r$/, "");
          if ((indented ? line.replace(/^\t+/, "") : line) === delimiter) break;
          index = Math.min(end + 1, to);
        }
        const body = { start, end: index };
        owner.hereDocs.push(body);
        if (depth < MAX_DEPTH) nested.push({
            from: body.start, to: body.end, depth: depth + 1, escaped: false, byLine: true, own, runs: bodyRuns, expands: bodyRuns || (expands && !quoted), inText: true,
          });
        index = lineEnd(index);
        if (index < to) index += 1;
      }
      waiting = [];
    };
    /** Goes past a quoted text, and remembers it when it can hold a command line. */
    const quotedText = (quote: "'" | '"', start: number, ansi: boolean): boolean => {
      const end = closing(quote, start, ansi);
      if (end === -1) return false;
      if (own) shell.quoted.fill(1, start, end + 1);
      if (depth < MAX_DEPTH && (runsItsText || /\s|\$\(|`/.test(text.slice(start, end)))) {
        // In a double-quoted text the quotes are escaped, and a value ends as in any quoted text.
        const textRuns = runs && runsItsText;
        nested.push({
          from: start, to: end, depth: depth + 1, escaped: quote === '"', byLine: false, own: own && runsItsText && quote === "'" && !ansi,
          runs: textRuns, expands: textRuns || (expands && quote === '"'), inText: true,
        });
      }
      index = end + (escaped && quote === '"' ? 2 : 1);
      return true;
    };

    while (index < to) {
      const character = text[index];
      const next = text[index + 1];
      if (character === "\n") {
        endCommand(false);
        index += 1;
        if (waiting.length > 0) heredocs();
      } else if (character === " " || character === "\t" || character === "\r") {
        endWord();
        index += 1;
      } else if (character === "#" && word < 0) {
        index = lineEnd(index);
      } else if (character === "\\" && (next === "\n" || (next === "\r" && text[index + 2] === "\n"))) {
        index += next === "\n" ? 2 : 3;
      } else if (character === ";") {
        endCommand(false);
        index += 1;
      } else if (character === "&") {
        if (next !== ">") endCommand(false);
        index += next === "&" ? 2 : 1;
      } else if (character === "|") {
        endCommand(next !== "|");
        index += next === "|" || next === "&" ? 2 : 1;
      } else if (character === "(") {
        endWord();
        command = null;
        groups.push(shell.commands.length);
        scope = { parent: scope };
        index += 1;
      } else if (character === ")") {
        endCommand(false);
        scope = scope.parent ?? scope;
        unit = groups.pop() ?? unit;
        index += 1;
      } else if (character === "<" || character === ">") {
        if (word >= 0 && /^\d+$/.test(text.slice(word, Math.min(index, word + 4)))) word = -1;
        endWord();
        current();
        target = character === ">" ? "output" : "input";
        if (text.startsWith("<<<", index)) {
          target = "hereString";
          index += 3;
        } else if (text.startsWith("<<", index)) {
          target = "hereDoc";
          dashed = text[index + 2] === "-";
          index += dashed ? 3 : 2;
        } else {
          index += next === "&" || next === ">" || next === "|" ? 2 : 1;
        }
      } else {
        if (word < 0) {
          word = index;
          current();
        }
        if (escaped && character === "\\" && next === '"') {
          if (!quotedText('"', index + 2, false)) index += 2;
        } else if (character === "\\") {
          index += 2;
        } else if (character === "$" && next === "'") {
          if (!quotedText("'", index + 2, true)) index += 2;
        } else if (character === "'" || (character === '"' && !escaped)) {
          if (!quotedText(character, index + 1, false)) index += 1;
        } else if (character === "$" && next === "(") {
          const end = parenthesisEnd(text, index + 2, to);
          if (depth < MAX_DEPTH) nested.push({
              from: index + 2, to: Math.max(index + 2, end - 1), depth: depth + 1, escaped: false, byLine: false, own, runs: expands, expands, inText,
            });
          index = Math.min(end, to);
        } else if (character === "{" && startsCommand() && /\s/.test(next ?? "")) {
          word = -1;
          command = null;
          shell.commands.pop();
          groups.push(shell.commands.length);
          index += 1;
        } else if (character === "}" && startsCommand()) {
          word = -1;
          shell.commands.pop();
          command = null;
          unit = groups.pop() ?? unit;
          index += 1;
        } else {
          index += 1;
        }
      }
    }
    index = Math.min(index, to);
    endWord();
    for (const inside of nested) this.read(inside);
  }
}

export function readShell(text: string): Shell {
  const reader = new Reader(text);
  reader.read({ from: 0, to: text.length, depth: 0, escaped: false, byLine: false, own: true, runs: true, expands: true, inText: false });
  return reader.shell;
}
