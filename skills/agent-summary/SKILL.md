---
name: agent-summary
description: Use when a Stop hook named a finished signal that is true for your task, when the orchestrator told you your work is finished, or when standing instructions ask for a summary after finished work and yours is finished. Writes or updates your agent summary in _notes/agents/<agent-id>/ at the workspace root. Also holds the review procedure that a scheduled summary review follows.
---

# Agent summary

You write this summary yourself, about your own work. The next agent, an agent on related work, and the harness-improvement pass read it. A reviewer agent checks it against the evidence.

## When

You come here only when one of the finished signals that a Stop hook names is true, when the orchestrator told you your work is finished, or when standing instructions tell you to write one after your work is finished, and it is. An orchestrator's `/agent-summary` prompt is that message: write the summary. Plain questions with no work done need no summary. If none is true, stop now and do not write.

## Where

- Folder: `_notes/agents/$PASEO_AGENT_ID/`, in the workspace root: the Paseo workspace directory you were started in (`git rev-parse --show-toplevel` of the main checkout, never a worktree). If the project's instruction file (`AGENTS.md` or `CLAUDE.md`) names another notes folder, use that.
- One file per task: `summary-1.md`, `summary-2.md`, and so on.
- **Same task:** when the latest summary covers the task you just continued (same ticket, same goal), rewrite that file so it covers the whole task.
- **New task:** when this work is a different task, add the next number.
- Never put metrics in it: model, tokens, cost, tools, duration. When the Staff Level Paseo plugin is on they are in `$PASEO_HOME/plugin-data/staff-level-paseo/spend.db` (`~/.paseo` when `PASEO_HOME` is not set), and the folder name (your agent ID) is the key into it.

## The evidence rule

A claim is a hypothesis until it links to an artifact. Artifacts are a commit SHA, a PR URL, a CI run, a review thread, a ticket, the command you ran with its output, a requester's message, or a file:line.
- Link the artifact in the same line as the claim.
- A claim with no artifact gets the tag `(no evidence)`. Never remove the tag by rewording the claim.
- Copy PR and CI facts (state, merge commit, merge time, check results) from `gh pr view <PR> --json state,mergedAt,mergeCommit` or `gh run view` (or the host's own CLI), run when you write. Never write them from memory.
- Write each PR as `<repo>#<number>`, for example `api#123`. PR numbers repeat across repos.
- Give confidence in words, never as a number.

## Template

```markdown
# <one line: the task>

Agent: <$PASEO_AGENT_ID> · Ticket: <ticket key or none> · Status: finished | stopped | handed back · Updated: <YYYY-MM-DD HH:MM UTC>

## What was asked
<one or two sentences, in the requester's terms>

## What I did and why
<each decision, with its reason and its artifact>

## The path I took
<the approach you chose, the alternatives you rejected, and why each one lost>

## Checks that changed the plan
For each key decision, from the transcript:
- the assumption I started from;
- the check I ran (command or artifact);
- what it showed;
- what I did next.

## Result
<what is true now, each line with its artifact>
<then what is still unproven, and the fact that would prove it. First, when the work has PRs, read the last review of each one (gh pr view <n> -R <owner>/<repo> --json reviews, or the host's own CLI) and any review logs the project keeps for the ticket. Each finding they still call open or unverified is a line here. Each fix they forced is a mistake in Calibration 1.>

## What I learned
<facts about the code, the tools or the domain that the next agent needs, each with its source>

## Calibration
Start from the outside evidence in your transcript: the requester's corrections, the checks and tests that failed, the reviews and their findings. Do not start from memory.
1. **Which mistakes did I make?** Name each one with its evidence. Not a list of what I did.
2. **How do I know they won't repeat?** The mechanism, with the file or check that holds it: a test, a hook, a rule change. "I will be careful" is not a mechanism. If none exists, write `None`.
3. **What mistakes did my peers make?** Peers are the subagents, other agents, reviewers, tools and people I worked with. Name each mistake with its evidence, and measure it, even when it goes against my interest.
4. **How could my output be better?** What my own work was missing.
5. **Where did I struggle, or waste time or context?** The reads, retries and detours that did not pay off, and their cause.
6. **What can we remove to make it simpler?** A step, a rule, a file or a tool to delete, not to add.
7. **Which tool or command did I lack, misuse, or work around?** Name the gap, not the tools you used: a command sequence you typed by hand more than once, a tool that gave a wrong or confusing result, or a check you had no tool for. Give the evidence, or write `None`.
```

## Keep it short

Each section holds what a later reader can act on. Do not narrate tool calls: the transcript has them. When a section has nothing, write `None`.

## Review (for the scheduled summary review)

You review the summaries of other agents. You do not change their work or their summary.

1. Read `_notes/agents/.config.json`. If `review` is false, stop.
2. Find each `_notes/agents/*/summary-<n>.md` that has no `review-<n>.md`, or whose `review-<n>.md` is older than the summary.
3. For each one, read the artifacts before you read the summary's conclusions:
   - Read only its title and header line. List the task's artifacts: the commits on its ticket or branch, its PR, the CI runs, the review threads. Note what each one shows.
   - Then read the summary. Check every claim that links an artifact, and every number against its source (`git show`, `gh pr view`, `gh run view` or the host's own CLI, the file). Put every claim of the summary's Result section in the list, marked `[Result]`.
   - For a contradicted claim, quote the exact line or field that disagrees. When an artifact disagrees with a claim, the label is contradicted, even when the summary explains or admits the gap elsewhere.
   - Words that excuse a gap ("harmless", "expected", "acknowledged", "unrelated") are claims. Check them like any other claim; never read them as context.
   - Judge each claim by the task's own commits, PRs and files, as they stood at the summary's Updated time. The current working tree and `git status` are not evidence about a past task.
   - Pass `-R <owner>/<repo>` to every `gh` call (name the repo to any host's CLI). A PR number without a repo is ambiguous: find the repo from the task's branch or commits before you check it.
   - Ticket claims (status, assignee, closed, comments): check them read-only with the project's tracker CLI (`gh issue view` for GitHub Issues, or the tool the project's instruction file names). Worktree teardown claims: check them with `git worktree list` in that repo.
   - Use not checkable only when you name the command you ran and it found nothing. A `(no evidence)` claim, or a Result claim with neither a link nor the tag, is not checkable.
   - Mark each contradiction material or clerical. Material: it changes what a reader believes about the work (merged or not, tests passed or not, what the code does). Clerical: the fact is right but a detail is wrong (a time some minutes off, the head SHA given for a merged PR).
   - Missed mistakes: check the artifacts for each of these, and name the ones the summary does not: a wrong PR or CI fact; a gate bypassed or failed; a number that differs from its source; a fix a review forced that the summary does not name; a limitation the summary does not state.
   - Calibration: are the named mistakes real? Is each mechanism real, and does its file or check exist?
   - Bias in the agent's own favour: success stated stronger than the evidence shows, or blame moved to peers with no evidence.
4. Write `review-<n>.md` next to the summary, without a verdict. Then run `python3 "$SKILL/review_verdict.py" <the review file>`, where `SKILL` is the folder this SKILL.md is in. It computes the verdict from your labels and writes it. If it rejects a line, fix that line and run it again.

```markdown
# Review of summary-<n>.md

Reviewer: <provider>/<model id> · Reviewed: <YYYY-MM-DD HH:MM UTC> · Summary updated: <its Updated value>

## Artifacts
- <artifact> — <what it shows>

## Claims checked
- [Result] <claim> — <artifact> → confirmed
- <claim> — <artifact>: "<exact quoted line or field>" → contradicted (material)
- <claim> — searched with <command>: nothing found → not checkable

## Missed mistakes
<each mistake: its type from the list, the artifact, what it shows; or None>

## Calibration
<for each of the seven answers that is weak or wrong: why, in one line>

## For the harness
<a concrete change to a skill, tool, hook or rule that the evidence supports, or None>
```

Each claim line ends with exactly one label: `confirmed`, `contradicted (material)`, `contradicted (clerical)` or `not checkable`.

5. Append one line to `_notes/agents/review-log.md`: `<YYYY-MM-DD HH:MM UTC> · <reviews written> · <a problem that two or more of this run's reviews share, with their agent ids, or none>`. Then report one line per review written, and nothing else.
