import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

const programs = fileURLToPath(new URL("./light-grep", import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), "light-grep-shell-")));
after(() => rmSync(root, { recursive: true, force: true }));
const home = join(root, "home");
const work = join(root, "work");
mkdirSync(home);
mkdirSync(join(work, "docs"), { recursive: true });
writeFileSync(join(work, "docs", "a.md"), "<!-- When to read: before a release -->\nneedle one\nneedle two\n");
writeFileSync(join(work, "docs", "it's $HOME \"b\".md"), "# Odd name\nneedle\n");
writeFileSync(join(work, "code.ts"), "needle --full \\n $HOME\n");
writeFileSync(join(work, "names.txt"), "docs/a.md\n");
const gitEnv = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
execFileSync("git", ["init", "-q"], { cwd: work, env: gitEnv });
execFileSync("git", ["add", "."], { cwd: work, env: gitEnv });

/** Every name that shell.sh has assigned, now or before each got its prefix, and names that a shell or Node reads. */
const SHELL_FILE = readFileSync(join(programs, "shell.sh"), "utf8");
const COMMON_NAMES = `tool word rest letter skip ended unknown folder index pattern recursive operands first others kind plain shaping values long_plain
  long_shaping long_values traced full real count out situation result id body space end line expression match mbegin mend funcstack
  NODE_OPTIONS ELECTRON_RUN_AS_NODE STAFF_LIGHT_GREP_COMMAND REPLY`.split(/\s+/);
const OWN_NAMES = [...new Set([...SHELL_FILE.matchAll(/(?<![\w-])(__light_grep_[a-z_]+)(?==| in )/g)].map(([, name = ""]) => name))];

const SHELLS = ["/bin/zsh", "/bin/bash", "/opt/homebrew/bin/bash"].filter(existsSync);
const RELEASE = "docs/a.md: When to read: before a release (2 matches)";
const hasRg = spawnSync("rg", ["--version"]).status === 0;

interface Run { out: string; err: string; code: number | null }

function run(shell: string, command: string, { light = true, flag = "-c", env = {} }: {
  light?: boolean; flag?: string; env?: Record<string, string>;
} = {}): Run {
  const zsh = shell.endsWith("zsh");
  const done = spawnSync(shell, [flag, command], {
    cwd: work,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      ...(light ? {
        STAFF_LIGHT_GREP_DIR: programs,
        STAFF_LIGHT_GREP_NODE: process.execPath,
        ...(zsh ? { ZDOTDIR: join(programs, "zsh") } : { BASH_ENV: join(programs, "bash-env.sh") }),
      } : {}),
      ...env,
    },
  });
  return { out: done.stdout, err: done.stderr, code: done.status };
}

for (const shell of SHELLS) {
  const same = (command: string) => assert.deepEqual(run(shell, command), run(shell, command, { light: false }), command);

  test(`${shell}: Markdown matches show the first line, other matches stay`, () => {
    const { out, err, code } = run(shell, "grep -rn needle code.ts docs/a.md");
    const lines = out.trimEnd().split("\n");
    assert.equal(lines[0], "code.ts:1:needle --full \\n $HOME");
    assert.match(lines[1] ?? "", /--full/);
    assert.deepEqual([lines[2], lines.length, err, code], [RELEASE, 3, "", 0]);
  });

  test(`${shell}: --full gives the normal output and never reaches grep`, () => {
    const normal = run(shell, "grep -n needle docs/a.md", { light: false });
    for (const command of ["grep --full -n needle docs/a.md", "grep -n needle docs/a.md --full"]) {
      assert.deepEqual(run(shell, command), normal);
    }
    assert.deepEqual(run(shell, "git grep --full needle"), run(shell, "git grep needle", { light: false }));
    same("grep -rn -e --full code.ts");
    same("grep -rn -- --full code.ts");
  });

  test(`${shell}: quoting reaches grep unchanged`, () => {
    const { out } = run(shell, `grep -n 'needle' docs/it\\'s\\ \\$HOME\\ \\"b\\".md`);
    assert.match(out, /docs\/it's \$HOME "b"\.md: # Odd name \(1 match\)/);
    same(`grep -n 'needle --full \\\\n $HOME' code.ts`);
    same(`grep -n "needle.*$(printf '%s' full)" code.ts`);
    same("grep -c '' code.ts; echo 'a  b' \"$HOME\" '$(touch hacked)'");
    assert.ok(!existsSync(join(work, "hacked")));
  });

  test(`${shell}: exit codes stay`, () => {
    for (const command of [
      "grep -rn nothing docs", "grep -rn needle missing-folder", "grep -r needle docs >/dev/null", "git grep nothing",
      "if grep -q needle docs/a.md; then echo yes; fi", "grep -rn nothing docs || echo none", "set -e; grep nothing docs/a.md; echo no",
    ]) assert.equal(run(shell, command).code, run(shell, command, { light: false }).code, command);
    assert.equal(run(shell, "set -e; grep needle docs/a.md; echo after").out.trimEnd().split("\n").at(-1), "after");
  });

  test(`${shell}: pipes, files, variables and output that is not content stay as they are`, () => {
    for (const command of [
      "cat docs/a.md | grep needle", "printf 'docs/a.md:1:x\\n' | grep a", "grep -rn needle docs/a.md | sort -r", "grep -rl needle docs/a.md",
      "grep -rc needle docs/a.md", "grep -o needle docs/a.md", "x=$(grep -n needle docs/a.md); echo \"$x\"",
      "grep needle docs/a.md > out.txt; cat out.txt; rm out.txt", "grep needle < docs/a.md", "xargs grep needle < names.txt",
      "grep -n needle docs/a.md | wc -l", "grep needle code.ts", "git status --short -uno", "git --version",
    ]) same(command);
  });

  test(`${shell}: a loop that reads names from a file still finds them all`, () => {
    const { out } = run(shell, "while read -r f; do grep -n needle \"$f\"; done < names.txt");
    assert.match(out, /a\.md: When to read/);
  });

  test(`${shell}: | head is still for the agent`, () => {
    const { out, code } = run(shell, "grep -rn needle docs/a.md code.ts | head -20");
    assert.ok(out.includes(RELEASE), out);
    assert.equal(code, 0);
    same("echo $(grep -n needle docs/a.md | head -1)");
  });

  test(`${shell}: git grep and -C`, () => {
    assert.ok(run(shell, "git grep -n needle").out.includes(RELEASE));
    assert.ok(run(shell, "git -C docs grep -n needle").out.includes("a.md: When to read: before a release (2 matches)"));
  });

  test(`${shell}: rg`, { skip: !hasRg }, () => {
    assert.ok(run(shell, "rg -n needle").out.includes(RELEASE));
    assert.deepEqual(run(shell, "rg --full --sort path -n needle"), run(shell, "rg --sort path -n needle", { light: false }));
    assert.equal(run(shell, "rg nothing").code, 1);
  });

  test(`${shell}: a function or alias that is already there keeps working`, () => {
    // Claude Code puts its own grep function in the shell before light grep loads.
    const setup = `unset ZDOTDIR BASH_ENV; grep() { ARGV0=ugrep command grep -i "$@"; }; . '${programs}/shell.sh'\n`;
    const { out, err } = run(shell, `${setup}grep -n NEEDLE docs/a.md`, {
      light: false, env: { STAFF_LIGHT_GREP_DIR: programs, STAFF_LIGHT_GREP_NODE: process.execPath },
    });
    assert.ok(out.includes(RELEASE), out + err);
    writeFileSync(join(home, "aliases"), "alias grep='grep -i'\n");
    const file = `. '${join(home, "aliases")}'\n. '${programs}/shell.sh'\ngrep -n NEEDLE docs/a.md`;
    const aliased = run(shell, `${shell.endsWith("zsh") ? "" : "shopt -s expand_aliases\n"}${file}`, {
      light: false, env: { STAFF_LIGHT_GREP_DIR: programs, STAFF_LIGHT_GREP_NODE: process.execPath },
    });
    assert.equal(aliased.err, "");
  });

  test(`${shell}: review 1: | head prints results first, and the notice never takes their place`, () => {
    assert.equal(run(shell, "grep -n needle docs/a.md | head -1").out, `${RELEASE}\n`);
    const lines = run(shell, "grep -rn needle docs/a.md code.ts | head -5").out.trimEnd().split("\n");
    assert.deepEqual([lines[0], lines.length], [RELEASE, 3]);
    assert.match(lines[2] ?? "", /^\[light grep\]/);
  });

  test(`${shell}: review 2: a ripgrep config that changes the output's shape gives the real output`, { skip: !hasRg }, () => {
    for (const option of ["--count", "--files-with-matches", "--heading", "--no-such-option"]) {
      writeFileSync(join(home, "rg.conf"), `# mine\n${option}\n`);
      const env = { RIPGREP_CONFIG_PATH: join(home, "rg.conf") };
      assert.deepEqual(run(shell, "rg needle docs/a.md", { env }), run(shell, "rg needle docs/a.md", { env, light: false }), option);
    }
    writeFileSync(join(home, "rg.conf"), "--smart-case\n");
    assert.ok(run(shell, "rg needle docs/a.md", { env: { RIPGREP_CONFIG_PATH: join(home, "rg.conf") } }).out.includes(RELEASE));
  });

  test(`${shell}: review 3: a search function from the user's startup file gives the real output`, () => {
    const own = join(root, "own-function");
    mkdirSync(own, { recursive: true });
    const text = 'grep() { command grep -c "$@"; }\n';
    writeFileSync(join(own, ".zshenv"), text);
    writeFileSync(join(own, "env.sh"), text);
    const env = { STAFF_LIGHT_GREP_ZDOTDIR: own, STAFF_LIGHT_GREP_BASH_ENV: join(own, "env.sh") };
    assert.deepEqual(run(shell, "grep needle docs/a.md", { env }), { out: "2\n", err: "", code: 0 });
    assert.ok(run(shell, "git grep needle", { env }).out.includes(RELEASE), "the other searches stay light");
  });

  test(`${shell}: review 4: a binary Markdown file gives the real output`, () => {
    writeFileSync(join(work, "binary.md"), Buffer.concat([Buffer.from("head\0hidden\nneedle\n"), Buffer.from([0xff, 0xfe])]));
    writeFileSync(join(work, "latin.md"), Buffer.from("caf\xe9\nneedle\n", "latin1"));
    const commands = ["binary.md", "latin.md"].flatMap((file) => [
      `grep -rn needle ${file}`, `grep -rna needle ${file}`, `grep -Hn needle ${file} code.ts`,
      ...(hasRg ? [`rg -n needle ${file}`, `rg -na needle ${file}`, `rg --sort path -n needle ${file} code.ts`] : []),
    ]);
    for (const command of commands) same(command);
    const { out } = run(shell, "grep -n needle binary.md docs/a.md");
    assert.ok(out.includes(RELEASE) && !out.includes("\0"), out);
    rmSync(join(work, "binary.md"));
    rmSync(join(work, "latin.md"));
  });

  test(`${shell}: review 5: --full as the value of an option, or after --, belongs to the search`, () => {
    writeFileSync(join(work, "--full"), "needle\n");
    const commands = [
      "grep -r --include --full needle .", "grep -rn -e --full .", "grep -rn -- --full .", "grep -n -A --full needle code.ts",
      "grep -rnf --full code.ts", "git grep -n -e --full",
      ...(hasRg ? ["rg -g --full needle .", "rg --replace --full needle docs/a.md", "rg -r --full needle docs/a.md", "rg -ne --full code.ts"] : []),
    ];
    for (const command of commands) same(command);
    rmSync(join(work, "--full"));
    const normal = run(shell, "grep -n -A1 -m 2 needle docs/a.md", { light: false });
    for (const command of [
      "grep -n --full -A1 -m 2 needle docs/a.md", "grep -n -A1 --full -m 2 needle docs/a.md", "grep -n -A1 -m 2 --full needle docs/a.md",
      "grep --line-number --full --after-context=1 --full -m 2 needle docs/a.md",
    ]) assert.deepEqual(run(shell, command), normal, command);
  });

  test(`${shell}: review 11: a filter that cannot run leaves one output and one error message`, () => {
    const env = { STAFF_LIGHT_GREP_NODE: "/usr/bin/false" };
    for (const command of ["grep needle absent-file", "grep -n needle docs/a.md absent-file", "grep -rn needle docs | head -1"]) {
      assert.deepEqual(run(shell, command, { env }), run(shell, command, { light: false }), command);
    }
  });

  test(`${shell}: review 12: a file name with a line break gives the real output`, () => {
    writeFileSync(join(work, "line\nbreak.md"), "# Newline\nneedle\n");
    writeFileSync(join(work, "break.md"), "# Wrong owner\nno match\n");
    for (const command of [
      "grep -n needle $'line\\nbreak.md' docs/a.md", "grep needle $'line\\nbreak.md' docs/a.md",
      ...(hasRg ? ["rg --sort path -n needle $'line\\nbreak.md' docs/a.md"] : []),
    ]) same(command);
    const { out } = run(shell, "grep -rn needle .");
    assert.doesNotMatch(out, /Wrong owner/);
    rmSync(join(work, "line\nbreak.md"));
    rmSync(join(work, "break.md"));
  });

  test(`${shell}: final M1: a search program that is not there stays unknown, and a question about one is answered as before`, () => {
    // Linux has rg beside the other programs.
    const programs = join(root, "without-rg");
    if (existsSync("/usr/bin/rg") && !existsSync(programs)) {
      mkdirSync(programs);
      for (const name of readdirSync("/usr/bin")) if (name !== "rg") symlinkSync(join("/usr/bin", name), join(programs, name));
    }
    const env = { PATH: existsSync(programs) ? programs : "/usr/bin:/bin" };
    const as = (command: string) => assert.deepEqual(run(shell, command, { env }), run(shell, command, { env, light: false }), command);
    for (const command of [
      "command -v rg >/dev/null && echo has-rg || echo no-rg; true # grep",
      "if command -v rg >/dev/null 2>&1; then rg -n needle code.ts; else grep -n needle code.ts; fi",
      "type rg >/dev/null 2>&1 && rg needle code.ts || grep needle code.ts",
      "which rg >/dev/null 2>&1 && rg needle code.ts || grep needle code.ts",
      "[ -x \"$(command -v git)\" ] && git grep needle && echo ok || echo missing",
      "[ -x \"$(command -v git)\" ] && git log -1 | grep x; [ -x \"$(command -v grep)\" ] && echo ok",
      "command -v grep; type git; which grep",
    ]) as(command);
    // Without a word about them in the command, as from a file that it reads.
    writeFileSync(join(work, "has.sh"), "command -v rg || echo no-rg\n[ -x \"$(command -v git)\" ] && echo git\n");
    as(". ./has.sh; git log -1 2>/dev/null | grep x");
    assert.match(run(shell, "git -C . grep -n needle", { env }).out, /When to read/);
    assert.match(run(shell, "grep -n 'which type' docs/a.md; grep -n needle docs/a.md", { env }).out, /When to read/);
  });

  test(`${shell}: final S1: a pipe that is not surely the last | head keeps the real output`, () => {
    writeFileSync(join(work, "lib.sh"), "count() { grep needle docs/a.md | wc -l; }\nplain() { grep needle docs/a.md; }\n");
    const own = join(root, "own-count");
    mkdirSync(own, { recursive: true });
    const text = "count() { grep needle docs/a.md | wc -l; }\n";
    writeFileSync(join(own, ".zshenv"), text);
    writeFileSync(join(own, "env.sh"), text);
    for (const command of [
      "eval 'grep needle docs/a.md | wc -l' | head", ". ./lib.sh && count | head -1   # grep", ". ./lib.sh; count | head -1; : grep",
      "source ./lib.sh; echo 'grep count:'; count | head", "cmd='grep needle docs/a.md | sort -r'; eval \"$cmd\" | head -3",
      "command eval 'grep needle docs/a.md | wc -l' | head", "e=eval; $e 'grep needle docs/a.md | wc -l' | head",
      "for f in docs/a.md; do grep needle $f | head -1; done | head -2",
    ]) same(command);
    const env = { STAFF_LIGHT_GREP_ZDOTDIR: own, STAFF_LIGHT_GREP_BASH_ENV: join(own, "env.sh") };
    assert.equal(run(shell, "grep needle code.ts | head -1; count", { env }).out.trim().split(/\s+/).at(-1), "2");
    for (const command of [
      "grep needle docs/a.md | head -5", "x=1 grep needle docs/a.md | head -5; grep needle code.ts | head -1", "for f in docs/a.md; do grep needle $f; done | head -5",
      "git grep needle -- docs/a.md | head -5", "if true; then grep needle docs/a.md | head -5; fi", "grep -e source -e needle docs/a.md | head -5",
    ]) assert.ok(run(shell, command).out.includes(RELEASE), command);
    // The same, as Claude Code runs a command.
    const wrapped = `true && eval 'grep needle docs/a.md | head -5' < /dev/null && pwd -P >| '${join(root, "pwd")}'`;
    assert.ok(run(shell, wrapped).out.includes(RELEASE));
  });

  test(`${shell}: final S4: Node does not start when nothing can be summarized`, () => {
    const log = join(root, "started");
    const node = join(root, "node.sh");
    writeFileSync(node, `#!/bin/sh\necho x >> '${log}'\nexec '${process.execPath}' "$@"\n`);
    chmodSync(node, 0o755);
    const starts = (command: string) => {
      rmSync(log, { force: true });
      const { out, err, code } = run(shell, command, { env: { STAFF_LIGHT_GREP_NODE: node } });
      assert.deepEqual({ err, code }, (({ err, code }) => ({ err, code }))(run(shell, command, { light: false })), command);
      return { out, count: existsSync(log) ? readFileSync(log, "utf8").length / 2 : 0 };
    };
    for (const command of [
      "grep -q needle docs/a.md", "grep -c needle docs/a.md", "grep -l needle docs/a.md", "grep -L needle docs/a.md", "grep -rnq needle docs",
      "grep --count needle docs/a.md", "grep -n needle code.ts names.txt", "grep -ne needle code.ts", "grep needle code.ts -e x", "cat docs/a.md | grep needle",
      "grep needle < docs/a.md", "git grep -q needle", "git grep -c needle -- docs", "git grep -n needle -- code.ts",
      ...(hasRg ? ["rg -q needle", "rg --sort path -l needle docs", "rg --count needle docs/a.md", "rg -n needle code.ts", "cat docs/a.md | rg needle"] : []),
    ]) {
      const { out, count } = starts(command);
      assert.equal(count, 0, command);
      assert.equal(out, run(shell, command, { light: false }).out, command);
    }
    for (const command of [
      "grep -n -e needle -e -q docs/a.md", "grep -n -A -1 needle docs/a.md; true", "grep -rn needle docs --exclude -q", "grep -n needle -- docs/a.md code.ts",
      "grep -n needle docs/a.md -m 2", "grep -rn needle code.ts docs", "git grep -n -e needle -e -c",
    ]) assert.equal(starts(command).count, 1, command);
  });

  test(`${shell}: final minor 1: --full works after every flag without a value, and stays after one with a value`, () => {
    // From the manuals of GNU and BSD grep, ripgrep 16 (rg --generate complete-fish) and git grep.
    const flags: Record<string, string> = {
      grep: `-E -F -G -P -i -y -v -w -x -c -l -L -o -q -s -b -H -h -n -T -Z -z -a -I -U -u -r -R -V -S -p -X -O -J -M -5 -A3 -rn -rnl -ie5 --color --colour
        --extended-regexp --fixed-strings --basic-regexp --perl-regexp --ignore-case --no-ignore-case --invert-match --word-regexp --line-regexp --count
        --files-without-match --files-with-matches --only-matching --quiet --silent --no-messages --byte-offset --with-filename --no-filename --line-number
        --initial-tab --null --null-data --text --recursive --dereference-recursive --line-buffered --binary --no-group-separator --color=auto --include=*.md
        --version --help`,
      rg: `-F -H -I -L -N -P -S -U -V -a -b -c -h -i -l -n -o -p -q -s -u -v -w -x -z -0 -. -uu -A3 --auto-hybrid-regex --binary --block-buffered --byte-offset
        --case-sensitive --column --count --count-matches --crlf --debug --files --files-with-matches --files-without-match --fixed-strings --follow
        --glob-case-insensitive --heading --help --hidden --ignore-case --ignore-file-case-insensitive --include-zero --invert-match --json --line-buffered
        --line-number --line-regexp --max-columns-preview --mmap --multiline --multiline-dotall --no-config --no-context-separator --no-filename --no-heading
        --no-ignore --no-ignore-dot --no-ignore-vcs --no-line-number --no-messages --no-require-git --no-unicode --null --null-data --one-file-system
        --only-matching --passthru --pcre2 --pcre2-version --pretty --quiet --search-zip --smart-case --sort-files --stats --stop-on-nonmatch --text --trace
        --trim --type-list --unrestricted --version --vimgrep --with-filename --word-regexp --color=never`,
      git: `-a -I -i -w -v -h -H -E -G -F -P -n -l -L -z -o -c -p -W -q -r -O -Oless -5 -A3 --cached --index --untracked --no-index --no-exclude-standard
        --exclude-standard --recurse-submodules --text --textconv --no-textconv --ignore-case --recursive --no-recursive --word-regexp --invert-match --full-name
        --extended-regexp --basic-regexp --perl-regexp --fixed-strings --line-number --column --files-with-matches --name-only --files-without-match
        --open-files-in-pager --null --only-matching --count --color --no-color --break --heading --show-function --function-context --and --or --not
        --all-match --quiet`,
    };
    const values: Record<string, string> = {
      grep: "-e -f -m -A -B -C -d -D -ne --regexp --file --max-count --after-context --before-context --include --exclude --exclude-dir --exclude-from --directories --devices --binary-files",
      rg: "-e -f -g -t -T -m -A -B -C -M -r -j -E -d -G -ne --regexp --file --glob --iglob --type --type-not --replace --color --colors --sort --pre --context-separator --max-columns --encoding --threads --engine",
      git: "-e -f -m -A -B -C -ne --max-depth --threads --max-count --after-context --before-context --context",
    };
    const words = (text: string) => text.split(/\s+/).map((word) => `'${word}'`).join(" ");
    const grep = (tool: string) => (tool === "git" ? "grep" : "");
    const script = Object.keys(flags).map((tool) => `
      __light_grep_real_${tool}() { case " $* " in *" --full "*) echo "kept ${tool} $*" ;; *) echo "dropped ${tool} $*" ;; esac; }
      for flag in ${words(flags[tool] ?? "")}; do __light_grep_run ${tool} ${grep(tool)} "$flag" --full needle; done
      for flag in ${words(values[tool] ?? "")}; do __light_grep_run ${tool} ${grep(tool)} "$flag" --full needle; done`).join("\n");
    const { out, err } = run(shell, `unset __light_grep_out; . '${programs}/shell.sh'; __light_grep_out=\n${script}\n: grep`, { light: false });
    assert.equal(err, "");
    const kept = out.split("\n").filter((line) => line.startsWith("kept ")).map((line) => line.replace("git grep", "git").split(" ").slice(1, 3).join(" "));
    assert.deepEqual(kept, Object.entries(values).flatMap(([tool, text]) => text.split(/\s+/).map((flag) => `${tool} ${flag}`)));
    assert.match(run(shell, "grep --color --full needle docs/a.md").out, /^needle one\nneedle two\n$/);
  });

  test(`${shell}: final minor 2 and 5: the search keeps the command's open files, and a trace stays short`, () => {
    for (const command of [
      "grep -rn -f /dev/fd/3 code.ts docs/a.md --include '*.ts' 3<<<needle", "grep -n -f /dev/fd/4 docs/a.md 4<<<nothing", "grep -n -f /dev/fd/9 docs/a.md 9<<<needle",
    ]) same(command);
    assert.ok(run(shell, "set -x; grep -n needle docs/a.md").err.split("\n").length < 10);
  });

  test(`${shell}: round 2, N2: --full is removed where light grep steps aside, and the output is the real one`, () => {
    const env = { PATH: `${root}/bin:/usr/bin:/bin` };
    const own = join(root, "own-grep");
    mkdirSync(own, { recursive: true });
    for (const name of [".zshenv", "env.sh"]) writeFileSync(join(own, name), "grep() { command grep -i \"$@\"; }\n");
    const cases: Array<[string, Record<string, string>?]> = [
      ["set -x; grep -n --full needle docs/a.md"], ["set -eux; git grep -n --full needle"],
      ["command -v grep >/dev/null && grep -n --full needle docs/a.md"], ["if type git >/dev/null; then git grep --full -n needle; fi"],
      ["[ -n \"$(command -v grep)\" ] && grep -n --full needle docs/a.md"], ["command -v rg >/dev/null || grep -n --full needle docs/a.md", env],
      ["grep -rn --full type \"$PWD/docs\"; grep -n --full needle docs/a.md"], ["git \\\ngrep -n --full needle"], ["g=git; $g grep -n --full needle"],
      ["exec 9>/dev/null; grep -n --full needle docs/a.md"], ["grep -n --full needle docs/a.md", { STAFF_LIGHT_GREP_NODE: "/nowhere/node" }],
      ["grep -n --full NEEDLE docs/a.md", { STAFF_LIGHT_GREP_ZDOTDIR: own, STAFF_LIGHT_GREP_BASH_ENV: join(own, "env.sh") }],
      ...(hasRg ? [["command -v rg >/dev/null && rg --full -n needle docs/a.md"], ["set -x; rg --full -n needle docs/a.md"]] as Array<[string]> : []),
    ];
    for (const [command, more = {}] of cases) {
      const light = run(shell, command, { env: more });
      const plain = run(shell, command.replaceAll(" --full", ""), { light: false, env: more.STAFF_LIGHT_GREP_ZDOTDIR ? { ZDOTDIR: own, BASH_ENV: join(own, "env.sh") } : more });
      assert.deepEqual({ out: light.out, code: light.code }, { out: plain.out, code: plain.code }, command);
      if (command.startsWith("set -")) assert.ok(light.err.split("\n").length < 20, light.err);
      else assert.equal(light.err, plain.err, command);
    }
  });

  test(`${shell}: round 2, N3: only a lookup that is a command switches the summary off`, () => {
    for (const command of [
      "grep -rn type \"$PWD/docs\"; grep -rn needle docs", "echo \"which files mention $x\"; grep -rn needle docs", "# where is $x\ngrep -rn needle docs",
      "grep -rn 'which git' docs; grep -rn needle docs", "D=docs; echo \"the type of $D\"; grep -rn needle $D", "grep -rnE \"needle|type $x.\" docs", "grep -rnE \"(type $x|needle)\" docs",
    ]) assert.match(run(shell, command).out, /When to read: before a release \([23] (matches|lines)\)/, command);
    for (const command of [
      "which grep; grep -rn needle docs", "x=$(command -v grep); echo $x; grep -rn needle docs", "if ! type grep; then :; fi; grep -rn needle docs",
      "true && which $SHELL grep; grep -rn needle docs", "eval 'type grep'; grep -rn needle docs", "echo `which git`; git grep needle", "(command -v grep); grep -rn needle docs",
    ]) same(command);
  });

  test(`${shell}: round 2, N1: a number as the context is summarized`, () => {
    for (const command of ["grep -3 needle docs/a.md", "grep -rn -2 needle docs", "git grep -n -3 needle", "git grep -12 needle"]) assert.match(run(shell, command).out, /When to read: before a release \([23] (matches|lines)\)/, command);
    if (hasRg) same("rg -0 -l needle docs/a.md");
  });

  test(`${shell}: the agent's output is known by its device too, because each file system has its own numbers`, () => {
    const { dev, ino } = statSync(join(work, "code.ts"));
    assert.match(run(shell, "__light_grep_look < code.ts; : grep").out, new RegExp(`^Regular .*\\b${dev}:${ino}\\n$`));
  });

  test(`${shell}: without a usable stat, nothing counts as the agent's output`, () => {
    // As on a system that is not macOS: this file runs before light grep.
    const own = join(root, "not-macos");
    mkdirSync(own, { recursive: true });
    for (const name of [".zshenv", "env.sh"]) writeFileSync(join(own, name), "OSTYPE=linux-gnu\n");
    const stats = { missing: null, "without -c": "echo 'stat: illegal option -- c' >&2; exit 1", "half an answer": "echo 12:", "an answer and a fault": "echo 12:34; exit 1" };
    for (const [name, script] of Object.entries(stats)) {
      const bin = join(root, `stat ${name}`);
      if (!existsSync(bin)) {
        mkdirSync(bin);
        for (const program of ["cat", "grep", "ls", "sort", "wc"]) {
          symlinkSync(["/bin", "/usr/bin"].map((folder) => join(folder, program)).find(existsSync) ?? "", join(bin, program));
        }
        if (script !== null) writeFileSync(join(bin, "stat"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      }
      for (const command of [
        "x=$(grep -n needle docs/a.md); echo \"$x\"", "grep -n needle docs/a.md > found.tmp; cat found.tmp", "grep -n needle docs/a.md | wc -l", "grep -n needle docs/a.md | sort -r",
        "set -eu; x=$(grep -n needle docs/a.md); grep -n needle docs/a.md; echo \"$x\" end",
      ]) {
        // The agent reads from a pipe, and then from a file.
        for (const after of [" | cat", " > agent.tmp; code=$?; cat agent.tmp; exit $code"]) {
          const light = (on: boolean) => spawnSync("/bin/sh", ["-c", `"$0" -c "$1"${after}`, shell, command], {
            cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
            env: {
              PATH: bin, HOME: home,
              ...(on ? {
                STAFF_LIGHT_GREP_DIR: programs, STAFF_LIGHT_GREP_NODE: process.execPath, STAFF_LIGHT_GREP_ZDOTDIR: own, STAFF_LIGHT_GREP_BASH_ENV: join(own, "env.sh"),
                ZDOTDIR: join(programs, "zsh"), BASH_ENV: join(programs, "bash-env.sh"),
              } : {}),
            },
          });
          const [real, found] = [light(false), light(true)].map(({ stdout, stderr, status }) => ({ stdout, stderr, status }));
          assert.match(real?.stdout ?? "", /needle|2/, command);
          assert.deepEqual(found, real, `stat ${name}: ${command}${after}`);
        }
      }
    }
    for (const name of ["found.tmp", "agent.tmp"]) rmSync(join(work, name), { force: true });
  });

  test(`${shell}: round 5, N8: the command's own variables change no search, and keep their values`, () => {
    // zsh has made this one read-only itself.
    const commonNames = COMMON_NAMES.filter((name) => name !== "funcstack" || !shell.endsWith("zsh"));
    const declared = {
      "readonly @=1": "$@", "declare -i @=7": "$@", "declare -a @; @=(1 2)": "${@[*]}", "export @=own": "$@", "declare -ir @=7": "$@", "declare -rx @=own": "$@", "typeset -a @; readonly @": "",
      ...(spawnSync(shell, ["-c", "declare -u x=a; [ \"$x\" = A ]"]).status === 0 ? { "declare -u @=own": "$@", "declare -l @=OWN": "$@" } : {}),
      ...(spawnSync(shell, ["-c", "y=1; declare -n x=y; [ \"$x\" = 1 ]"]).status === 0 ? { "declare -n @=target": "$@" } : {}),
    };
    for (const [declaration, value] of Object.entries(declared)) {
      const each = (text: string) => commonNames.map((name) => text.replaceAll("@", name)).join("; ");
      const set = each(declaration);
      const after = `; echo "exit $?"; echo "${commonNames.map((name) => value.replace("@", name)).join(",")}"`;
      for (const command of [
        "grep -n needle docs/a.md", "grep -rn -e needle docs/a.md code.ts", "git grep -n needle -- docs/a.md", ...(declaration.includes("(") ? [] : ["grep -n needle docs/a.md | head -3"]), ...(hasRg ? ["rg -n needle docs/a.md"] : []),
      ]) {
        const { out, err } = run(shell, `${set}; ${command}${after}`);
        assert.equal(err, "", `${declaration}: ${command}`);
        assert.ok(out.includes(RELEASE) && out.includes("\nexit 0\n"), `${declaration}: ${command}: ${out}`);
        assert.equal(out.split("\n").at(-2), run(shell, `${set}; true${after}`, { light: false }).out.split("\n").at(-2), declaration);
      }
      for (const command of [
        "x=$(grep -n needle docs/a.md); echo \"$x\"", "grep -n needle docs/a.md | wc -l", "grep -q needle docs/a.md && echo found || echo absent", "grep -c nothing docs/a.md",
        "git log -1 2>/dev/null; git grep -c needle", "f() { local first=2; grep needle docs/a.md | sort -r; }; f",
      ]) same(`${set}; ${command}${after}`);
      assert.equal(run(shell, `${set}; grep -n --full needle docs/a.md`).out, "2:needle one\n3:needle two\n", declaration);
    }
    // In a function, and in a file that the command reads.
    writeFileSync(join(work, "names.sh"), `readonly ${commonNames.map((name) => `${name}=1`).join(" ")}\n`);
    for (const command of [
      `f() { local -r ${commonNames.map((name) => `${name}=1`).join(" ")}; grep -n needle docs/a.md; }; f`, ". ./names.sh; grep -n needle docs/a.md",
    ]) assert.deepEqual([run(shell, command).out.includes(RELEASE), run(shell, command).err], [true, ""], command);
  });

  test(`${shell}: round 5, N8: the real program gets the command's environment, not light grep's`, () => {
    const names = COMMON_NAMES.filter((name) => name !== "funcstack");
    const bin = join(root, "own-program");
    if (!existsSync(bin)) {
      mkdirSync(bin);
      writeFileSync(join(bin, "grep"), "#!/bin/sh\n/usr/bin/env | /usr/bin/grep =own | /usr/bin/sort\n", { mode: 0o755 });
    }
    const env = { PATH: `${bin}:${process.env.PATH ?? ""}` };
    const command = `export ${names.map((name) => `${name}=own`).join(" ")}; grep -rn needle .`;
    assert.deepEqual(run(shell, command, { env }), run(shell, command, { env, light: false }));
    assert.equal(run(shell, command, { env }).out.trim().split("\n").length, names.length);
  });

  test(`${shell}: round 5, N8: light grep's own names, set on purpose, never lose a match`, () => {
    assert.ok(OWN_NAMES.length > 10, OWN_NAMES.join(" "));
    const own = join(root, "own-names");
    mkdirSync(own, { recursive: true });
    const startup = { STAFF_LIGHT_GREP_ZDOTDIR: own, STAFF_LIGHT_GREP_BASH_ENV: join(own, "env.sh") };
    const complete = ({ out, err }: Run, how: string) => {
      assert.ok(/needle one\n.*needle two\nexit 0\n$/.test(out) || (out.includes(RELEASE) && out.endsWith("exit 0\n")), `${how}: ${out}${err}`);
      assert.equal(err, "", how);
    };
    const search = "grep -n needle docs/a.md; echo \"exit $?\"";
    for (const declare of ["readonly N=1", "declare -i N=1", "export N=1", "declare -a N; N=(1 2)"]) {
      for (const names of [OWN_NAMES, ...(declare.startsWith("readonly") ? OWN_NAMES.map((name) => [name]) : [])]) {
        const set = names.map((name) => declare.replaceAll("N", name)).join("; ");
        writeFileSync(join(work, "own.sh"), `${set}\n`);
        complete(run(shell, `. ./own.sh; ${search}`), `in a file: ${set}`);
        if (names.length === 1 && names !== OWN_NAMES) continue;
        complete(run(shell, `${set}; ${search}`), `in the command: ${set}`);
        assert.match(run(shell, `${set}; grep -c needle docs/a.md; x=$(grep needle docs/a.md); echo "$x"`).out, /^2\nneedle one\nneedle two\n$/);
        for (const name of [".zshenv", "env.sh"]) writeFileSync(join(own, name), `${set}\n`);
        complete(run(shell, search, { env: startup }), `in a startup file: ${set}`);
      }
    }
  });

  test(`${shell}: round 5, N8: special variables lose no match`, () => {
    writeFileSync(join(work, "nest.sh"), "FUNCNEST=1\n");
    writeFileSync(join(work, "nest-readonly.sh"), "FUNCNEST=1\nreadonly FUNCNEST\n");
    for (const command of [
      "FUNCNEST=1; grep -c needle docs/a.md; echo \"exit $?\"", ". ./nest.sh; grep -c needle docs/a.md; echo \"exit $?\"", "f() { grep -c needle docs/a.md; }; FUNCNEST=1; f; echo \"exit $?\"",
      "IFS=0123456789; x=$(grep -n needle docs/a.md); echo \"$x\"", "IFS=0123456789; grep -c needle docs/a.md; echo \"exit $?\"", "readonly PATH IFS OSTYPE; grep -c needle docs/a.md",
      "FUNCNEST=1; readonly FUNCNEST; grep -c needle docs/a.md", "readonly FUNCNEST; grep -c needle docs/a.md", ". ./nest-readonly.sh; grep -c needle docs/a.md",
    ]) same(command);
    assert.ok(run(shell, "IFS=0123456789; readonly PATH IFS OSTYPE; grep -n needle docs/a.md").out.includes(RELEASE));
    // The depth of the calls is not known then, so it can be another pipe's output.
    const own = join(root, "own-count");
    mkdirSync(own, { recursive: true });
    for (const name of [".zshenv", "env.sh"]) writeFileSync(join(own, name), "count() { grep needle docs/a.md | wc -l; }\n");
    assert.equal(run(shell, "unset FUNCNAME; grep needle code.ts | head -1; count | head -1", {
      env: { STAFF_LIGHT_GREP_ZDOTDIR: own, STAFF_LIGHT_GREP_BASH_ENV: join(own, "env.sh") },
    }).out.trim().split(/\s+/).at(-1), "2");
    // Neither Node nor cat can start.
    const bin = join(root, "only-grep");
    if (!existsSync(bin)) {
      mkdirSync(bin);
      symlinkSync(["/bin/grep", "/usr/bin/grep"].find(existsSync) ?? "", join(bin, "grep"));
    }
    assert.equal(run(shell, "grep -n needle docs/a.md; echo \"exit $?\"", { env: { PATH: bin, STAFF_LIGHT_GREP_NODE: "/usr/bin/false" } }).out, "2:needle one\n3:needle two\nexit 0\n");
  });

  test(`${shell}: other processes that look at their own /dev/fd at the same time change nothing`, async () => {
    // macOS keeps one /dev/fd for all processes, and mixes up the kinds when two look at the same number.
    const look = "const fs = require('fs'); for (;;) for (const n of [0, 1, 0, 1, 8, 9]) try { fs.statSync(`/dev/fd/${n}`); } catch {}";
    const kinds = [join(work, "code.ts"), "/dev/null", join(work, "code.ts"), "/dev/null"].map((path) => openSync(path, "r"));
    const others = kinds.map((kind) => spawn(process.execPath, ["-e", look], { stdio: Array<number>(10).fill(kind) }));
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      writeFileSync(join(work, "list.txt"), "docs/a.md:needle in a saved list\ndocs/a.md:needle again\n");
      for (let round = 0; round < 25; round += 1) {
        assert.ok(run(shell, "if true; then grep needle docs/a.md | head -5; fi").out.includes(RELEASE), `round ${round}`);
        assert.ok(run(shell, "grep needle docs/a.md").out.includes(RELEASE), `round ${round}`);
        assert.equal(run(shell, "exec 9>/dev/null; grep needle docs/a.md").out, "needle one\nneedle two\n", `round ${round}`);
        if (hasRg) assert.equal(run(shell, "cat list.txt | rg needle").out, readFileSync(join(work, "list.txt"), "utf8"), `round ${round}`);
      }
    } finally {
      for (const other of others) other.kill("SIGKILL");
      for (const kind of kinds) closeSync(kind);
      rmSync(join(work, "list.txt"), { force: true });
    }
  });

  test(`${shell}: a broken installation runs the real grep`, () => {
    const normal = run(shell, "grep -n needle docs/a.md", { light: false });
    for (const node of ["/nowhere/node", "/usr/bin/false"]) {
      assert.deepEqual(run(shell, "grep -n needle docs/a.md", { env: { STAFF_LIGHT_GREP_NODE: node } }), normal, node);
    }
    assert.deepEqual(run(shell, "grep -n needle docs/a.md", { env: { STAFF_LIGHT_GREP_DIR: "/nowhere" } }), normal);
  });

  test(`${shell}: shells and scripts started by the command are not touched`, () => {
    writeFileSync(join(work, "script.sh"), "grep -n needle docs/a.md\necho \"${ZDOTDIR-none} ${BASH_ENV-none}\"\n");
    same(`${shell} script.sh`);
    same(`${shell} -c 'grep -n needle docs/a.md'`);
    assert.equal(run(shell, "echo \"${ZDOTDIR-none} ${BASH_ENV-none}\"").out, "none none\n");
  });

  test(`${shell}: a login shell works too, and the user's own startup file still runs`, () => {
    assert.ok(run(shell, "grep -n needle docs/a.md", { flag: "-lc" }).out.includes("When to read"));
    const own = join(root, "own");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, ".zshenv"), "export OWN=yes\n");
    writeFileSync(join(own, "env.sh"), "export OWN=yes\n");
    const env = { ROOT: root, STAFF_LIGHT_GREP_ZDOTDIR: own, STAFF_LIGHT_GREP_BASH_ENV: "$ROOT/own/env.sh" };
    const { out } = run(shell, "echo \"$OWN\"; grep -n needle docs/a.md", { env });
    assert.match(out, /^yes\n[^]*When to read/);
  });

  test(`${shell}: the way Codex starts a command, through a second shell`, () => {
    const { out } = run(shell, `if . '${join(home, "none")}' >/dev/null 2>&1; then :; fi\n\nexec '${shell}' -c 'grep -n needle docs/a.md'`);
    assert.match(out, /When to read/);
  });
}

test("a server left running does not hold the agent's output open", () => {
  const started = Date.now();
  run(SHELLS[0] ?? "/bin/sh", "grep -n needle docs/a.md; sleep 20 >/dev/null 2>&1 &");
  assert.ok(Date.now() - started < 10_000);
});

test("the programs hold no machine path", () => {
  for (const name of ["shell.sh", "bash-env.sh", "zsh/.zshenv", "filter.mjs"]) {
    assert.doesNotMatch(readFileSync(join(programs, name), "utf8"), /\/Users\/|\/home\//);
  }
});

test("round 5, N8: every variable that shell.sh assigns has its prefix", () => {
  const code = SHELL_FILE.replace(/^\s*#.*$/gm, "").replaceAll("\\\n", "");
  const names = [
    ...[...code.matchAll(/\bfor (\w+) in\b/g)].map(([, name = ""]) => name),
    ...[...code.matchAll(/(?:^|[\s;{(])([A-Za-z_]\w*)\+?=/gm)].map(([, name = ""]) => name),
    ...[...code.matchAll(/\blocal ([^;\n]*)/g)].flatMap(([, list = ""]) => (list.split(" 2>")[0] ?? "").split(/\s+/).map((part) => part.split("=")[0] ?? "").filter((name) => /^[A-Za-z_]\w*$/.test(name))),
  ];
  assert.ok(names.length > 60);
  // zsh sets the first ones itself; FUNCNEST is raised for light grep's own functions; env gets the last ones.
  const allowed = ["MATCH", "MBEGIN", "MEND", "match", "mbegin", "mend", "FUNCNEST", "STAFF_LIGHT_GREP_COMMAND", "ELECTRON_RUN_AS_NODE", "NODE_OPTIONS"];
  assert.deepEqual([...new Set(names)].filter((name) => !name.startsWith("__light_grep_") && !allowed.includes(name)), []);
});
