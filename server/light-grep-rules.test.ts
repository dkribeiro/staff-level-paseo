import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { GIT_GREP, GREP, RG, searchPlan } from "./light-grep/arguments.mjs";
import { endsInHead } from "./light-grep/command.mjs";
import { firstLine, isMarkdown } from "./light-grep/markdown.mjs";
import { summarize } from "./light-grep/summary.mjs";

const root = mkdtempSync(join(tmpdir(), "light-grep-rules-"));
after(() => rmSync(root, { recursive: true, force: true }));
mkdirSync(join(root, "docs"));
mkdirSync(join(root, "src"));
const files: Record<string, string | Buffer> = {
  "docs/a.md": "<!-- When to read: before a release -->\n# A\nneedle\nneedle\n",
  "docs/plain.md": "# Plain title\nneedle\n",
  "docs/skill.md": "---\nname: x\ndescription: \"Use when testing\"\n---\nneedle\n",
  "docs/folded.md": "---\ndescription: >-\n  Two\n  lines\nname: x\n---\n",
  "docs/bare.md": "---\nname: x\n---\nneedle\n",
  "docs/bom.md": Buffer.from("\ufeff# With BOM\r\nneedle\r\n"),
  "docs/empty.md": "",
  "my-notes.md": "# Dashes\nneedle\n",
  "src/a.ts": "// see docs/a.md:3: needle\n",
};
for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);

const plan = (tool: string, args: string[], stdin = false) => searchPlan(tool, args, { cwd: root, stdin });
const light = (text: string, tool: string, args: string[]) => {
  const found = plan(tool, args);
  assert.ok(found, "expected a plan");
  return summarize(text, found, "NOTICE");
};

test("only .md and .markdown count as Markdown", () => {
  assert.ok(isMarkdown("a.md") && isMarkdown("B.MD") && isMarkdown("c.markdown"));
  assert.ok(!isMarkdown("a.mdx") && !isMarkdown("a.ts") && !isMarkdown("md"));
});

test("the first line is the comment's text, a plain line, or the front matter's description", () => {
  const line = (name: string) => firstLine(join(root, "docs", name));
  assert.equal(line("a.md"), "When to read: before a release");
  assert.equal(line("plain.md"), "# Plain title");
  assert.equal(line("skill.md"), "Use when testing");
  assert.equal(line("folded.md"), "Two lines");
  assert.equal(line("bare.md"), "(front matter without a description)");
  assert.equal(line("bom.md"), "# With BOM");
  assert.equal(line("empty.md"), "(empty first line)");
  assert.equal(line("missing.md"), "(cannot read the first line)");
});

test("searches whose output is not content, and unknown flags, get no plan", () => {
  for (const args of [
    ["-rl", "x", "."], ["-rc", "x", "."], ["-rq", "x", "."], ["-rno", "x", "."], ["-rh", "x", "."],
    ["-r", "--files-with-matches", "x", "."], ["-rZ", "x", "."], ["-r", "--color=always", "x", "."],
    ["-r", "--some-new-flag", "x", "."], ["x"], ["x", "-"], ["-r", "x", "src/a.ts"], ["-f", "-", "docs"],
  ]) assert.equal(plan("grep", args), null, args.join(" "));
  for (const args of [
    ["-l", "x"], ["--count", "x"], ["-I", "x"], ["--heading", "x"], ["-p", "x"], ["--json", "x"], ["--files"], ["-0", "x"],
  ]) assert.equal(plan("rg", args), null, args.join(" "));
  assert.equal(plan("rg", ["x"], true), null, "rg reads a pipe");
  assert.ok(plan("rg", ["x"]), "rg searches the folder");
  for (const args of [["log"], ["grep", "-l", "x"], ["grep", "--name-only", "x"], ["--work-tree", "x", "grep", "x"]]) {
    assert.equal(plan("git", args), null, args.join(" "));
  }
});

test("flag values are not mistaken for files", () => {
  assert.ok(plan("grep", ["-rnA3", "x", "docs"]));
  assert.ok(plan("grep", ["-r", "-A", "3", "--include", "*.md", "x", "docs"]));
  assert.ok(plan("grep", ["-r", "-e", "-l", "docs"]), "-l is the pattern here");
  assert.ok(plan("grep", ["-r", "--", "-l", "docs"]));
  assert.ok(plan("rg", ["-g", "*.md", "-tmd", "x"]));
});

test("Markdown matches become one line for each file, other lines stay byte for byte", () => {
  const text = "src/a.ts:1:// see docs/a.md:3: needle\ndocs/a.md:3:needle\ndocs/a.md:4:needle\nmy-notes.md:2:needle\n";
  assert.equal(light(text, "grep", ["-rn", "needle", "."]), [
    "src/a.ts:1:// see docs/a.md:3: needle",
    "NOTICE",
    "docs/a.md: When to read: before a release (2 matches)",
    "my-notes.md: # Dashes (1 match)",
    "",
  ].join("\n"));
});

test("context lines are not counted, and separators stay only between other files' groups", () => {
  const text = "docs/a.md-2-# A\ndocs/a.md:3:needle\n--\nsrc/a.ts:1:x\n--\nmy-notes.md:2:needle\n--\nsrc/a.ts:9:y\n";
  assert.equal(light(text, "grep", ["-rnC1", "needle", "."]), [
    "NOTICE",
    "docs/a.md: When to read: before a release (1 match)",
    "src/a.ts:1:x",
    "my-notes.md: # Dashes (1 match)",
    "--",
    "src/a.ts:9:y",
    "",
  ].join("\n"));
});

test("one Markdown file as the operand prints no names, and still becomes one line", () => {
  assert.equal(light("3:needle\n4:needle\n", "grep", ["-n", "needle", "docs/a.md"]),
    "NOTICE\ndocs/a.md: When to read: before a release (2 matches)\n");
  assert.equal(light("2-# A\n3:needle\n4:needle\n", "grep", ["-nB1", "needle", "docs/a.md"]),
    "NOTICE\ndocs/a.md: When to read: before a release (2 matches)\n");
  assert.equal(light("# A\nneedle\n", "grep", ["-B1", "needle", "docs/a.md"]),
    "NOTICE\ndocs/a.md: When to read: before a release (2 lines)\n");
  assert.equal(light("", "grep", ["needle", "docs/a.md"]), "");
});

test("git grep follows -C", () => {
  assert.equal(light("a.md:3:needle\n", "git", ["-C", "docs", "grep", "-n", "needle"]),
    "NOTICE\na.md: When to read: before a release (1 match)\n");
});

test("a link to a Markdown file is a Markdown file", () => {
  symlinkSync("a.md", join(root, "docs", "link.md"));
  assert.match(light("docs/link.md:1:x\n", "rg", ["x"]), /link\.md: When to read/);
});

test("a pipe shows its output only when it ends in head", () => {
  for (const command of [
    "grep -rn x . | head", "grep -rn x . | head -20", "grep x . 2>/dev/null | head -n 5 && echo ok",
    "cd docs; grep 'a|b' . | head -5\necho done", 'grep "a > b" . 2>&1 | head -c 100',
    `source snap && eval 'grep '"'"'a b'"'"' . | head -3' < /dev/null && pwd -P >| /tmp/x-cwd`,
  ]) assert.equal(endsInHead(command), true, command);
  for (const command of [
    "grep x . | wc -l", "grep x . | head | sort", "x=$(grep x . | head -1)", "grep x . | head > out", "grep x . | head file",
    "diff <(grep x . | head) b", "grep x . | sort | head", "`grep x . | head`", "grep x . > out | head", "grep 'x . | head",
    "(grep x . | head)", "grep x .", "cat <<E | head\nE", "grep x . |& head",
    `source snap && eval 'grep x . | wc -l' < /dev/null && pwd -P >| /tmp/x-cwd`,
  ]) assert.equal(endsInHead(command), false, command);
});

test("review 2: options from a ripgrep config and GREP_OPTIONS count as the search's own", () => {
  const config = join(root, "rg.conf");
  writeFileSync(config, "# comment\n\n--smart-case\n--line-number\n");
  const withEnv = (tool: string, args: string[], env: Record<string, string>) => searchPlan(tool, args, { cwd: root, stdin: false, env });
  assert.equal(withEnv("rg", ["needle"], { RIPGREP_CONFIG_PATH: config })?.numbered, true);
  assert.equal(withEnv("grep", ["-r", "needle", "."], { GREP_OPTIONS: "--count" }), null);
  writeFileSync(config, "--count\n");
  assert.equal(withEnv("rg", ["needle"], { RIPGREP_CONFIG_PATH: config }), null);
  assert.ok(withEnv("rg", ["--no-config", "needle"], { RIPGREP_CONFIG_PATH: config }));
  assert.throws(() => withEnv("rg", ["needle"], { RIPGREP_CONFIG_PATH: join(root, "none") }));
});

test("review 12: a line that belongs to no searched file for certain ends the summary", () => {
  const rest = "stray\ndocs/a.md:3:needle\n";
  assert.equal(light(`docs/plain.md:2:needle\n${rest}`, "grep", ["-rn", "needle", "."]),
    `NOTICE\ndocs/plain.md: # Plain title (1 match)\n${rest}`);
  const unnumbered = "docs/a.md:odd\ndocs/a.md:3:needle\n";
  assert.equal(light(unnumbered, "grep", ["-rn", "needle", "."]), unnumbered);
  // Another file's name starts with this one's and a separator: the line can be from either.
  writeFileSync(join(root, "docs/bom.md-old"), "");
  assert.equal(light("docs/bom.md-old:1:needle\n", "grep", ["-rn", "needle", "."]), "docs/bom.md-old:1:needle\n");
  // A message about a binary file names its file, so the summary goes on.
  const binary = "Binary file src/a.ts matches\n";
  assert.equal(light(`${binary}docs/plain.md:2:needle\n`, "grep", ["-rn", "needle", "."]),
    `${binary}NOTICE\ndocs/plain.md: # Plain title (1 match)\n`);
});

test("review 7: front matter without a description can have the line right after it", () => {
  const file = join(root, "docs/after.md");
  writeFileSync(file, "---\nname: x\n---\n<!-- When to read: before y -->\n# X\n");
  assert.equal(firstLine(file), "When to read: before y");
  writeFileSync(file, "---\n# After a rule that never closes\n");
  assert.equal(firstLine(file), "---");
  writeFileSync(file, "a\0b\n");
  assert.equal(firstLine(file), "(not a text file)");
});

test("final S2: a folder with many Markdown files is read once", () => {
  const many = join(root, "many");
  mkdirSync(many);
  const names = Array.from({ length: 5000 }, (_, index) => `many/${index}.md`);
  for (const name of names) writeFileSync(join(root, name), "# T\n");
  const started = Date.now();
  const out = light(names.map((name) => `${name}:1:needle\n`).join(""), "grep", ["-rn", "needle", "."]);
  assert.equal(out.split("\n").length, 5002);
  // The code before took 13 seconds.
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`);
  rmSync(many, { recursive: true });
});

test("final S3: a long line from no file on disk passes at once", () => {
  const line = `HEAD:bundle.js:1:needle ${"a:b-c=".repeat(50_000)}\n`;
  const started = Date.now();
  assert.equal(light(line, "git", ["grep", "-n", "needle", "HEAD"]), line);
  assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
});

test("final M2: the line is found after TOML and JSON front matter and a Pandoc title block", () => {
  const file = join(root, "docs/matter.md");
  const line = (text: string) => { writeFileSync(file, text); return firstLine(file); };
  const comment = "<!-- When to read: before y -->\n";
  assert.equal(line(`+++\ntitle = "x"\n+++\n${comment}`), "When to read: before y");
  assert.equal(line(`{\n "title": "a } b"\n}\n\n${comment}`), "When to read: before y");
  assert.equal(line(`% Title\n  goes on\n% Author\n\n${comment}`), "When to read: before y");
  assert.equal(line('+++\ndescription = "Use for x"\n[extra]\ndescription = "no"\n+++\n'), "Use for x");
  assert.equal(line('+++\n[extra]\ndescription = "no"\n+++\n'), "(front matter without a description)");
  assert.equal(line('{"description": "Use for y"}\nbody\n'), "Use for y");
  assert.equal(line("{{< hint >}}\nbody\n"), "{{< hint >}}");
  assert.equal(line("{: .class }\nbody\n"), "{: .class }");
});

/**
 * The one intended difference between the lists of both: ripgrep's options that take a value and that
 * arguments.mjs does not know, so that their output stays as it is. The shell must know that they take
 * one, or it could read the value as its own `--full`. The shell's other lists, of options that change
 * the output, have no counterpart: arguments.mjs leaves alone whatever it does not know.
 */
const SHELL_ONLY_LONG_VALUES: Record<string, string[]> = {
  rg: ["context-separator", "field-context-separator", "field-match-separator", "generate", "hostname-bin",
    "hyperlink-format", "path-separator", "pre", "pre-glob"],
};

test("shell.sh and arguments.mjs sort the options of grep, rg and git grep the same way", () => {
  const shell = readFileSync(new URL("light-grep/shell.sh", import.meta.url), "utf8").replaceAll("\\\n", "");
  const sorted = (items: Iterable<string>) => [...items].sort();
  const both = (items: Iterable<string>, others: Iterable<string>) => {
    const known = new Set(others);
    return [...items].filter((item) => known.has(item));
  };
  for (const [tool, syntax] of [["grep", GREP], ["rg", RG], ["git", GIT_GREP]] as const) {
    const part = shell.slice(shell.indexOf(`\n    ${tool})\n`)).split(";;")[0] ?? "";
    const list = (name: string) => new RegExp(`(?:^|\\s)__light_grep_${name}="?([^"\\n]*?)(?:"|\\s\\w+=|\\n)`).exec(part)?.[1] ?? "";
    const words = (name: string) => list(name).split(/\s+/).filter(Boolean);
    assert.deepEqual(sorted(list("plain")), sorted(syntax.flags), tool);
    assert.deepEqual(sorted(list("values")), sorted(syntax.values), tool);
    assert.deepEqual(sorted(words("long_plain")), sorted(syntax.longFlags), tool);
    assert.deepEqual(sorted(words("long_values")), sorted([...syntax.longValues, ...SHELL_ONLY_LONG_VALUES[tool] ?? []]), tool);
    // What changes the output for one must not keep it for the other.
    const added = /__light_grep_shaping\}(\w+)"/.exec(part)?.[1] ?? "";
    assert.ok(list("shaping") && words("long_shaping").length > 0, tool);
    assert.deepEqual(both(list("shaping") + added, syntax.flags + syntax.values), [], tool);
    assert.deepEqual(both(words("long_shaping"), [...syntax.longFlags, ...syntax.longValues]), [], tool);
    // `-3` is a number of lines for both, or for neither.
    assert.equal(syntax.digits, tool !== "rg", tool);
  }
  assert.ok(shell.includes('if [ "$__light_grep_tool" != rg ]; then continue; fi'));
});
