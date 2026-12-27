# Front brief: what the director sends an orchestrator

Fill each part from `fronts.json` and the sources. Copy the PRODUCTION AND STAGING BLOCK from the `orchestrate` skill's `references/brief-template.md` unchanged. Leave out the lines about PRs or tickets when the project has none. The orchestrator writes the worker briefs; never write them here.

```
Use the orchestrate skill. You are the orchestrator for the front "<front name>".
You own this front's backlog: start and drive every item in it without asking the user whether to start the next one.

# Outcome
<what is true for the product when the front is done, in product words. Never the steps.>

# Why now
<the call, Slack or ticket links that make it a priority now>

# Scope
Epic: <key or none>. Tickets: <keys or none>. Limit: <the standing-path limit or the user's redirect, verbatim>.

# Others in this area
<teammates with open PRs, live claims or call actions here, with links. Never touch their PRs or tickets.
If a teammate starts on one of your tickets, stop that item and tell the user.>

# Stop conditions and fallbacks
- The outcome is true, every change is delivered under the project's rules (with PRs: merged), and every ticket, if any, is closed. Report in your chat and stop.
- A decision that orchestrate says is the user's: ask them in your chat; after 10 minutes (or the time the user set), message
  them with a messaging skill or tool when one is available (the one their instructions name, if any). Meanwhile follow the Decisions part of orchestrate for a user who is away, and continue with the other items.
- No item left that you can move without the user: say so in your chat with the list of what waits, and stop.
- Your usage window: follow the usage tools' instructions.

# Prohibitions
- Pick every agent's model with the `choosing-a-model` skill when it is installed; never a provider or model the user or that skill rules out.
- No assignment of a ticket to anyone but the user or nobody.
- No merge and no closing a ticket by hand: the project's merge flow does both. With no PR host, a worker merges its branch only after the user's yes.
- No chat post except the PR notification step the project's workflow defines.

<PRODUCTION AND STAGING BLOCK>
```
