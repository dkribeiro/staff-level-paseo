// Which programs and which `_tools/` scripts a command line runs.
import { maskSecrets } from "./spend-mask.ts";
import { baseName, plain, readShell, type Scope } from "./spend-shell.ts";

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
/** Agents read these names, so a piece of an argument must not pass for one. */
const PROGRAM_NAME = /^[\w+@.][\w+@.-]*$/;
/** Only a whole path shows that a name with a space is a program: "/Applications/Google Chrome". */
const PROGRAM_PATH = /^\/[\w+@./ -]+$/;
const SHELL_PREFIXES = new Set(["if", "then", "elif", "while", "until", "do", "else", "!", "time"]);
const SHELL_STRUCTURES = new Set(["case", "done", "esac", "fi", "for", "function", "in", "select"]);
const SHELL_BUILTINS = new Set([
  ".", "[", "alias", "bg", "break", "cd", "continue", "declare", "dirs", "echo", "eval", "exit", "export",
  "false", "fg", "getopts", "hash", "jobs", "let", "local", "popd", "printf", "pushd", "pwd", "read",
  "readonly", "return", "set", "shift", "source", "test", "trap", "true", "type", "typeset", "ulimit",
  "umask", "unalias", "unset", "wait", "{", "}",
]);
const COMMAND_WRAPPERS = new Set(["command", "env", "exec", "nohup", "sudo"]);

/** Programs that run the program or script in their arguments. */
const RUNNER = /^(?:command|env|exec|nohup|sudo|doas|nice|ionice|timeout|gtimeout|stdbuf|caffeinate|watch|xargs|uvx?|npx|bunx|pnpx|npm|pnpm|yarn|poetry|pipenv|bundle)$/;
const SHELL = /^(?:(?:ba|z|da|k|fi)?sh|source|\.)$/;
const INTERPRETER = /^(?:python[\d.]*|pypy[\d.]*|node|bun|deno|tsx|ts-node|ruby|perl|php|Rscript)$/;
const RUN_WORD = /^(?:run|exec|dlx|x)$/;
const AMOUNT = /^\d+(?:\.\d+)?[smhd]?$/;
/** Options whose argument is the code or the module, so that no script follows. */
const SHELL_CODE = /^-[a-z]*c$/;
const INTERPRETER_CODE = /^(?:-[a-zA-Z]*[cemp]|--eval|--print)$/;

const TOOL = /(?:^|\/)_tools\/((?!\.)[\w.-]+)/;
const TOOLS_FOLDER = /(?:^|\/)_tools\/?$/;
const HERE = /^\.\/((?!\.)[\w.-]+)/;
const SCRIPT_FILE = /^((?!\.)[\w-][\w.-]*\.[a-z]+)$/i;

interface Run {
  script: string | null;
  program: string | null;
  inText: boolean;
}

function scriptOf(words: string[], inTools: boolean): string | null {
  let code: RegExp | null = null;
  let ran = false;
  let afterOption = false;
  for (const word of words) {
    if (ASSIGNMENT.test(word) || SHELL_PREFIXES.has(word)) continue;
    const name = baseName(word);
    const isRunner = SHELL.test(name) || INTERPRETER.test(name) || RUNNER.test(name);
    const script = TOOL.exec(word) ?? (inTools ? HERE.exec(word) ?? (code && !isRunner ? SCRIPT_FILE.exec(word) : null) : null);
    if (script && !word.startsWith("-")) return script[1];
    if (isRunner) {
      code = SHELL.test(name) ? SHELL_CODE : INTERPRETER.test(name) ? INTERPRETER_CODE : code;
      ran = true;
      afterOption = false;
    } else if (!ran || code?.test(word)) {
      return null;
    } else if (word.startsWith("-")) {
      afterOption = !word.includes("=");
    } else if (!RUN_WORD.test(word) && !AMOUNT.test(word)) {
      if (!afterOption) return null;
      afterOption = false;
    }
  }
  return null;
}

export function isProgramName(name: string): boolean {
  return PROGRAM_NAME.test(name) && maskSecrets(name) === name;
}

function programOf(words: string[]): string | null {
  let index = 0;
  while (ASSIGNMENT.test(words[index] ?? "") || SHELL_PREFIXES.has(words[index] ?? "")) index += 1;
  if (SHELL_STRUCTURES.has(words[index] ?? "")) return null;
  while (COMMAND_WRAPPERS.has(words[index] ?? "")) {
    index += 1;
    while ((words[index] ?? "").startsWith("-") || ASSIGNMENT.test(words[index] ?? "")) index += 1;
  }
  const word = words[index];
  if (!word || /^\d/.test(word) || word.startsWith("$") || word.includes("_tools/")) return null;
  const name = baseName(word);
  return (isProgramName(name) || PROGRAM_PATH.test(word)) && !SHELL_BUILTINS.has(name) ? name : null;
}

function runsOf(line: string): Run[] {
  const { commands } = readShell(line);
  /** Whether a `cd` in this shell went to the `_tools` folder. */
  const folders = new Map<Scope, boolean>();
  const isInTools = (scope: Scope): boolean => {
    const path: Scope[] = [];
    let known: Scope | null = scope;
    for (; known && !folders.has(known); known = known.parent) path.push(known);
    const inTools = known !== null && folders.get(known) === true;
    // A shell inherits the folder once, when it starts.
    for (const inner of path) folders.set(inner, inTools);
    return inTools;
  };
  const runs: Array<Run & { start: number }> = [];
  for (const { start, words: ranges, runs: isRun, inText, scope } of commands) {
    if (!isRun) continue;
    const words = ranges.map((range) => plain(line.slice(range.start, range.end)).replace(/\\(.)/g, "$1"));
    const at = words.findIndex((word) => !SHELL_PREFIXES.has(word));
    if (words[at] === "cd" || words[at] === "pushd") folders.set(scope, TOOLS_FOLDER.test(words[at + 1] ?? ""));
    const script = scriptOf(words, isInTools(scope));
    runs.push({ start, inText, script, program: script === null ? programOf(words) : null });
  }
  // The reader comes to a `$(…)` after the commands around it.
  return runs.sort((a, b) => a.start - b.start);
}

/** The `_tools/` scripts that a command line runs, and the other programs, in their order. */
export function programsIn(line: string): { scripts: string[]; programs: string[] } {
  const runs = runsOf(line);
  return {
    scripts: runs.flatMap(({ script }) => script ?? []),
    programs: runs.flatMap(({ program, inText }) => (inText ? [] : program ?? [])),
  };
}
