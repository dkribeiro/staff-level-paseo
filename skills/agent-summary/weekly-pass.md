# Weekly harness-improvement pass

You read last week's agent summaries and reviews, find mistakes that repeat, and propose at most 3 small harness changes. You propose only: you never edit a skill, tool, hook, rule or setting.

The Staff Level Paseo plugin, when installed, has its own weekly review of summaries and metrics: the user answers its proposals on the plugin's screen, and Accept there makes the change. This pass stays a separate report and still changes nothing. When that review is on, do not propose what it already proposed or what the user rejected there; when you cannot read its list, say in the report that you did not check it.

Work in the workspace root you were started in. Read-only everywhere except the report file. Production is out of bounds. Do not ask questions.

## Inputs

- Summaries and reviews in `_notes/agents/*/` changed in the last 7 days.
- `_notes/harness/improvements/adopted.md`: one line per change the user applied (date, family, change, file). It can be missing or empty.
- The last report in `_notes/harness/improvements/`.
- `_notes/harness/improvements/rejected.md`: diagnoses the user rejected. Never propose one again unless new evidence names it.
- The work director's record, when the workspace has one: `_notes/harness/work-director/log.jsonl` (the user's decisions, proposals with scores, state changes, redirects, drift between stored state and sources) and `fronts.json`, with `records/` and `inbox/` for replays.

## Steps

1. **Check adopted changes.** For each change in `adopted.md` from the last 8 weeks, count this week's occurrences of its family. Report: family, change, occurrences before, occurrences now.
2. **Collect failures.** From the reviews: each `contradicted (material)` claim, each missed mistake, each "For the harness" line. From the summaries: calibration answers 1, 5 and 7. From the director: each option the user answered against its recommendation, each redirect, each teammate hold. Keep the link to each one.
3. **Group them into families.** A family is one cause, named in plain words. Count only families seen in at least 2 different tasks (different agents or tickets). List single cases under "Seen once", with no proposal.
4. **Propose at most 3 changes**, largest family first. For each one:
   - the family, its count, and the links;
   - one atomic change, a deletion before an addition, with the file it touches;
   - how to measure it next week.

   A change to the work director's propose rules also needs a replay: re-run its propose step on 2 or more past `inbox/` days with the change, and show that it agrees with the user's recorded answers at least as well as the current rules.

   A change to a skill or rule checked into the repo needs a ticket and a PR under the project's workflow. Say so in the proposal.
5. **Reviewer quality.** Per reviewer model: reviews written, verdict counts, and the share of `not checkable` labels. Flag a review with no `Computed by review_verdict.py` line.
6. **Write the report** to `_notes/harness/improvements/<YYYY-MM-DD>.md` in plain, short sentences with these sections: Adopted changes, Proposals, Seen once, Reviewer quality.
7. **Tell the user.** If a messaging skill or tool is available (the one the user's instructions name, if any), send them one message: the report path and one line per proposal. If no family repeats, send "No repeated mistakes this week" and the path. Without one, put the same text in your final report.

Report one line when you finish: the report path.
