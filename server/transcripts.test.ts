import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { programsIn } from "./spend-programs.ts";
import { completeLines } from "./transcripts.ts";

const workspaceTools = (command: string) => programsIn(command).scripts;
const shellCommands = (command: string) => programsIn(command).programs;

test("attributes executed workspace tools without counting path mentions", () => {
  const cases = [
    {
      command: "_tools/jira view AB-1; ../../../_tools/deploy/deploy status; /home/me/workspace/_tools/check/check docker",
      expected: ["jira", "deploy", "check"],
    },
    {
      command: "cd api && TOKEN=x _tools/api stg-int GET /health\nR=../../..; $R/_tools/auth",
      expected: ["api", "auth"],
    },
    {
      command: "python3 _tools/slack_bot.py --help; source _tools/env.sh; . _tools/.env",
      expected: ["slack_bot.py", "env.sh"],
    },
    {
      command: "rg '_tools/jira' .; sed -n '1,20p' _tools/deploy/deploy; echo _tools/check/check",
      expected: [],
    },
  ];

  for (const row of cases) assert.deepEqual(workspaceTools(row.command), row.expected);
});

test("finds a workspace tool however it is run", () => {
  const runs = [
    "uv run _tools/x.py", "uv run python _tools/x.py", "timeout 60 _tools/x.py", "time _tools/x.py", "python3.12 _tools/x.py", "npx tsx _tools/x.py",
    "bun _tools/x.py", "deno run _tools/x.py", "perl _tools/x.py", "cd _tools && ./x.py", "cd _tools && python3 x.py", "ls | xargs _tools/x.py",
    "if _tools/x.py; then echo; fi", "( _tools/x.py )", "for i in 1 2; do _tools/x.py $i; done", "! _tools/x.py", "node --import tsx _tools/x.py",
    "pnpm exec tsx _tools/x.py", "sudo -u me _tools/x.py", "nice -n 10 _tools/x.py", "X=$(_tools/x.py)", 'echo "$(_tools/x.py)"', "bash -c '_tools/x.py'",
    'bash -lc "cd a && _tools/x.py"', '"$ROOT/_tools/x.py" --a', ".venv/bin/python -u _tools/x.py", "bash <<EOF\n_tools/x.py\nEOF", "bash -e _tools/x.py",
    "(cd _tools && ls); (cd a/_tools; uv run ./x.py)",
  ];
  for (const command of runs) assert.deepEqual(workspaceTools(command), ["x.py"], command);
  const mentions = [
    "cat _tools/x.py", "git add _tools/x.py", 'git commit -m "_tools/x.py now works"', "chmod +x _tools/x.py", "cat > f <<EOF\n_tools/x.py\nEOF",
    "python3 -m pytest _tools/x.py", "python3 -c 'print(1)' _tools/x.py", "pnpm exec eslint _tools/x.py", "ls # _tools/x.py", "make check", "cd _tools && ls",
    "cd _tools && python3 -m http.server", "(cd _tools && ls); ./x.py", "cd _tools && cd .. && ./x.py", "my_tools/x.py", 'echo "a; _tools/x.py"', "xargs cat _tools/x.py",
  ];
  for (const command of mentions) assert.deepEqual(workspaceTools(command), [], command);
});

test("a quoted text is never a program, also with an escaped quote in it", () => {
  assert.deepEqual(shellCommands("mysql -p$'a\\'b; hunter2' -u me"), ["mysql"]);
  assert.deepEqual(shellCommands("echo $'zebra\\'s; zebra six' && deploy-tool # zebra seven"), ["deploy-tool"]);
  assert.deepEqual(shellCommands("X=$(git log | head) ls; # don't; no\nbash -c 'jq .; curl x'"), ["ls", "git", "head", "bash"]);
  assert.deepEqual(shellCommands("'/Applications/A B.app/Contents/MacOS/A B' --x; -E a"), ["A B"]);
  assert.deepEqual(shellCommands("for n in 1 2; do f=$(ls a/${n}_*.png); g+=[$n] sort $f; done; 'a private; text' x"), ["ls", "sort"]);
});

test("finds executed commands inside Bash without parsing quoted or heredoc text", () => {
  const command = `cd /workspace && git status --short 2>&1; rg foo | head -20
echo 'sed -n 1p; docker ps'
curl -s \\
  https://example.com
python3 - <<'PY'
print('jq and curl are data')
PY
TOKEN=x sudo -n docker ps
if jq -e . file.json; then printf ok; fi`;

  assert.deepEqual(shellCommands(command), ["git", "rg", "head", "curl", "python3", "docker", "jq"]);
});

test("reads lines larger than the stream buffer once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "staff-level-paseo-lines-"));
  const path = join(directory, "transcript.jsonl");
  const large = "x".repeat(2 * 1024 * 1024);
  await writeFile(path, `${JSON.stringify({ large })}\n${JSON.stringify({ small: true })}\nincomplete`);
  try {
    const records = [];
    for await (const line of completeLines(path, 0)) records.push(line);
    assert.equal(records.length, 2);
    assert.equal(records[0]?.record?.large, large);
    assert.equal(records[1]?.record?.small, true);
    assert.equal(records[1]?.end, Buffer.byteLength(`${JSON.stringify({ large })}\n${JSON.stringify({ small: true })}\n`));
  } finally {
    await rm(directory, { recursive: true });
  }
});

test("a command line with any number of open parentheses is read", () => {
  assert.deepEqual(shellCommands(`${"(".repeat(50_000)}git status`), ["git"]);
  assert.deepEqual(workspaceTools(`cd _tools && ${"(".repeat(50_000)}./jira view`), ["jira"]);
});
