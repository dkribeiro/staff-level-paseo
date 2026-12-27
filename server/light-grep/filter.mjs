// Stands after a search in a pipe: `node filter.mjs <tool> <situation> <the search's arguments>`.
// Output that it does not understand passes through byte for byte.
import { searchPlan } from "./arguments.mjs";
import { endsInHead } from "./command.mjs";
import { SHELL_NOTICE, Summary } from "./summary.mjs";

const NEWLINE = 10;
const [tool = "", situation = "", ...args] = process.argv.slice(2);

function planned() {
  try {
    // The shell saw a pipe where the agent's output should be. It is still for the agent if it ends in head.
    if (situation.includes("pipe") && !endsInHead(process.env.STAFF_LIGHT_GREP_COMMAND ?? "")) return null;
    // shell.sh runs the search alone when it reads from its input.
    return searchPlan(tool, args, { cwd: process.cwd(), stdin: false, env: process.env });
  } catch {
    return null;
  }
}

// After it has read a part, the shell must run the search again: see shell.sh.
process.on("uncaughtException", () => process.exit(200));
// `head` closes the pipe when it has enough.
process.stdout.on("error", () => process.exit(0));

const plan = planned();
if (plan) {
  const summary = new Summary(plan, SHELL_NOTICE, (bytes) => process.stdout.write(bytes), {
    // `head` may print one line only, and that must be a result.
    noticeLast: situation.includes("pipe"),
  });
  /** @type {Buffer[]} */
  let partial = [];
  process.stdin.on("data", (/** @type {Buffer} */ chunk) => {
    let start = 0;
    for (let end = chunk.indexOf(NEWLINE); end !== -1; end = chunk.indexOf(NEWLINE, start)) {
      summary.line(Buffer.concat([...partial, chunk.subarray(start, end + 1)]));
      partial = [];
      start = end + 1;
    }
    if (start < chunk.length) partial.push(chunk.subarray(start));
  });
  process.stdin.on("end", () => {
    if (partial.length > 0) summary.line(Buffer.concat(partial));
    summary.end();
  });
} else {
  process.stdin.pipe(process.stdout);
}
