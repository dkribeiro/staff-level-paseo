// The bundled work director's call notes reader, run with Notion replaced by stubs.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const BUNDLED = fileURLToPath(new URL("../skills/work-director", import.meta.url));
/** The repository's own copy, which a published package does not have. */
const ORIGINAL = fileURLToPath(new URL("../../../skills/work-director", import.meta.url));
const copies = [BUNDLED, ORIGINAL].filter((folder) => existsSync(folder));

const DRIVER = `
import importlib.util, json, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("sources", sys.argv[1])
sources = importlib.util.module_from_spec(spec); spec.loader.exec_module(sources)
prop = sys.argv[3]
def page(name, day):
    return {"id": name, "url": "https://notes/" + name, "properties": {prop: {"date": {"start": day}}}}
batches = {None: [page("morning", "2026-12-20"), page("noon", "2026-12-21")], "more": [page("afternoon", "2026-12-20T15:00:00Z")]}
def notion(path, body=None, method="POST"):
    assert body["filter"]["property"] == prop and body["sorts"][0]["property"] == prop, body
    cursor = body.get("start_cursor")
    return {"results": batches[cursor], "has_more": cursor is None, "next_cursor": None if cursor else "more"}
sources.notion = notion
sources.blocks = lambda block_id, depth=0: ["notes of " + block_id]
sources.cmd_calls(7, sys.argv[2])
`;

async function calls(t: TestContext, skill: string, settings: Record<string, string>, property: string) {
  const root = await mkdtemp(join(tmpdir(), "calls-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "_notes", "harness", "work-director");
  const out = join(root, "out");
  await mkdir(home, { recursive: true });
  await mkdir(out);
  await writeFile(join(root, "env"), "NOTION_API_TOKEN=x\n");
  await writeFile(join(home, "config.json"), JSON.stringify({ sources: { envFile: "env", notionCallsDataSource: "ds", ...settings } }));
  await promisify(execFile)("python3", ["-I", "-c", DRIVER, join(skill, "sources.py"), out, property], {
    env: { ...process.env, WORK_DIRECTOR_ROOT: root },
  });
  const read = (day: string) => readFile(join(out, `calls-${day}.md`), "utf8");
  return { files: (await readdir(out)).sort(), read };
}

for (const skill of copies) {
  const which = skill === BUNDLED ? "bundled" : "repository";

  test(`${which}: every call note is kept, from every page, two of one day together`, async (t) => {
    const { files, read } = await calls(t, skill, {}, "Date");
    assert.deepEqual(files, ["calls-2026-12-20.md", "calls-2026-12-21.md"]);
    const day = await read("2026-12-20");
    assert.match(day, /Link: https:\/\/notes\/morning[\s\S]*notes of morning[\s\S]*Link: https:\/\/notes\/afternoon[\s\S]*notes of afternoon/);
  });

  test(`${which}: the date property can be named in the config`, async (t) => {
    const { files } = await calls(t, skill, { notionDateProperty: "When" }, "When");
    assert.equal(files.length, 2);
    assert.match(await readFile(join(skill, "SKILL.md"), "utf8"), /sources\.notionDateProperty.*`Date`/);
  });
}
