# Agent brief: skeleton and blocks

Adapt the skeleton per ticket. Copy the PRODUCTION AND STAGING block and the RUN TO THE END block unchanged, and fill in the SUPERPOWERS block. The ticket, the project rules, the ship pipeline and PR conventions reach the worker through the ticket and the project's instruction file (`AGENTS.md` or `CLAUDE.md`), or the user's ticket skill, when their setup has one; never restate them here.

## Skeleton

```
<the user's ticket workflow command or skill with the ticket key(s), when they have one, or:
"Work on <TICKET(s) or the task> following the workflow in this project's instruction file.">
<with PRs: "Ship all of this in one PR for this repo, never one PR per ticket.">
<with no PR host: "This project has no PRs. Commit on the branch <name>, do not merge it, and end with
the branch, the commits and the check results.">
<when the ticket workflow offers effort options: "Choose your assessed effort option yourself and run it
without asking.", or, only with a reason: "Run the thorough option: <reason>.">

# What the orchestrator already verified (re-verify; hints, not law)
<file:line pointers, traps, earlier findings, evidence. Omit the section when there is nothing.>

# Related work
<merged sibling PRs to copy patterns from; the user's open PRs that may be related or dependencies;
"lands on top of <PR>" when the base is stacked. Omit when there is nothing.>

# References the ticket does not link
<docs, chat threads, vendor doc dumps, credentials.>
Only ask what you cannot find in the ticket, the codebase or these references.

<SUPERPOWERS BLOCK>
<PRODUCTION AND STAGING BLOCK>
<RUN TO THE END BLOCK>
```

## SUPERPOWERS BLOCK

Fill in the level and the reason, and keep the first line, that level's paragraph and the last paragraph. For "light plan" and "light brainstorm", keep the paragraph for both light levels too.

Superpowers level for this work: <none | light plan | light brainstorm | full>, because <reason>. (If you do not have the superpowers skills, skip everything from here to "Production is read-only for you".)

<none:>
Do the work, test it, report. Do not use the superpowers skills, with one exception: `systematic-debugging`, as said below.

<light plan:>
Use `writing-plans` and `executing-plans` in a light form. There is no approval round.

<light brainstorm:>
Use `brainstorming`, `writing-plans` and `executing-plans` in a light form. Read the code first. Then send me one message with all your open questions, two or three ways to build it, and your pick, and wait for my answer. After it, write the design in half a page and go on without another approval. Leave out the builder check.

<both light levels:>
The plan is one short list: for each task the files, what changes and the test that proves it, with no code. Then execute it yourself, in this session, task by task, and tick the tasks off. Leave out these steps of the skills: the worktree, the scripts, the ledger, the final reviewer and the menu for the branch. Keep the design and the plan in a file that you do not commit, and remove it when the work is done, unless this project commits such files.

<full:>
Use `brainstorming`, `writing-plans` and `executing-plans` in full, and wait for my approval where they ask for one. Execute the plan yourself, in this session.

<all levels:>
This level is my instruction, and it wins over the skills' own rules. This project's rules win over both: reviews, tests, branches, worktrees, commits and where files go. I am the human partner that the skills speak of: send your questions and approvals to me. For a bug whose cause you do not know, use `systematic-debugging`. When the work proves harder than this level, say why and propose the next one.

## PRODUCTION AND STAGING BLOCK

Production is read-only for you. You may read it: SELECT queries, logs, dashboards. You never
change it: no production writes, no mutating API call, no release or promote. When a production
data fix-up is needed, write the statement and the query that proves it worked, and send both
to the orchestrator; the user runs them. Local, dev and staging environments are yours: create data,
drive flows, break things, with no approval. To test a UI, use the tool this project's instruction file
names, or one that works with the app's login when it names none.

## RUN TO THE END BLOCK

Run the workflow to the end without stopping: implement, test, then deliver the way this project
does. With PRs, open the PR and answer its reviews and checks, until it is ready to merge under
this project's rules. Without PRs, commit on the branch this brief names, with the checks passing. Do not stop to report
progress, ask whether to continue, or wait for a go-ahead; phase reports are report-and-continue.
Never merge without the human approval this project requires.
Stop only for:
- a decision that the code, the ticket and the references do not settle, or that the project's rules
  or your ticket workflow say a human makes. Look for the answer first. Then send the orchestrator one
  message with all open questions, each with numbered options, the evidence for each and your
  recommendation, and go on with what does not depend on the answer. An ordinary coding choice that is
  easy to change, such as a local name, is yours: choose, and name it in your report;
- an answer or approval that the superpowers level in this brief tells you to wait for;
- a pause or handoff that your usage window calls for.
