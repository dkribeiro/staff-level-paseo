# Staff Level Paseo

**No evidence, no claim.**

A [Paseo](https://paseo.sh) plugin that gives every coding agent the working method of a careful engineer: make a hypothesis, test it, show the result, then decide. It also records what agents do and helps them through usage limits.

![An agent's answer about a made-up demo project: it names the lines of code and the numbers it got, and marks what it could not check as "(no evidence)"](assets/screenshot-evidence.png)

## Why

- **Agents guess.** They state things that they did not check, and it is hard to see which ones.
- **Nobody checks their work.** An agent says "done", and that is the end of it.
- **Limits stop them halfway.** The work waits until somebody notices.

## What you get

| Feature | What it does |
|---|---|
| Working rules | Every agent is told to follow the scientific method, to prove its claims or mark them `(no evidence)`, to get a review from another vendor or model, and to write a summary at the end. Claude lite agents get only the evidence rule |
| Model choice | An agent that is created without a model is refused, with a message that asks for one that fits the task. You can switch this off |
| Skills | `work-director`, `orchestrate` and `agent-summary`, for leading several agents and keeping track of their work |
| Records | Tokens, API-equivalent cost, duration, tool calls, commands, skills and subagents, by provider, model, skill, project and agent |
| Usage guard | Tells agents to pause at 90% of a usage window of up to 24 hours, and resumes them after the reset. An agent that a limit stopped is resumed too, also after a longer limit such as a weekly one. The early pause needs a provider whose usage Paseo can read |
| Lite agents | `/lite` with the Claude provider starts a small agent for quick lookups, without the project's instructions and skills. It keeps the permission mode that it was started with, unless you turn on **Always run lite agents in bypass mode** in the plugin's Usage settings |
| Light grep (off until you turn it on) | Markdown files in the folders you choose get a first line that says when to read them. In Claude Code, Codex, OpenCode, Pi and Oh My Pi, an agent's `grep` over Markdown then returns only those lines, unless the agent asks for the full text |
| Weekly review (off until you choose a model) | An agent reads the summaries and records, and proposes new, changed or unused skills and tools. You decide on each one |
| Guided setup | An agent asks you the setup questions in a chat, or you fill in a form |

![Token usage in total, by provider and by project, with sample data](assets/screenshot-usage.png)

![A proposal of the weekly review, with the reason, the change and the evidence, with sample data](assets/screenshot-weekly-review.png)

## Install

You need Paseo 0.22.4 or later, with plugins turned on in **Settings → Plugins**. The machine that runs Paseo needs `npm` and access to the npm registry. The scripts of the `work-director` skill also need Python 3.9 or later.

```bash
paseo plugin add github:dkribeiro/staff-level-paseo
```

> [!WARNING]
> Paseo plugins run without a sandbox, with your user's rights. Read the code before you install any plugin, this one included.

### Know this before you install

These are on from the start:

- **Reviews use more of your limits.** Each agent is told to start a reviewer, on another vendor's model if you have one, and to give it the task and the changes. The plugin has no switch for this rule.
- **Schedules without a model stop working.** A saved schedule that starts a new agent without a model fails at its next run. The setup lists these schedules and can set a model. To let agents start without a model again, turn off **Refuse agents without a model** on the setup screen.
- **Agents can move to another provider.** Near a limit, an agent can continue on another provider that you use, and take its conversation with it. A moved agent gets a permission mode of the same kind or a stricter one, and stays where it is when there is none. A **Mode** that you choose for that provider wins. To stop these moves, turn off **Give agents pacing tools** in the plugin's Usage settings. This also works for agents that are already open.
- **Sessions outside Paseo are counted too.** The plugin reads the session files of Claude Code, Codex, OpenCode, Pi and Oh My Pi on the machine, also old ones.

## First start

Press the notification to open the setup. If you miss it, open the Command Center and choose **Set up Staff Level Paseo**. Pick a model and press **Set up with an agent**, or use the form. Both save the same settings. The agent cannot replace a skill or install the superpowers skills by itself: the screen shows you a button for that.

![The setup screen](assets/screenshot-setup.png)

These work at once, without any setup: the working rules, the model choice, the records and the usage guard. The plugin starts no agent of its own until you choose a model for it. That choice also turns on the weekly review, which you can switch off.

To see the records, choose **Open token usage** in the Command Center, or press the icon at the bottom of the sidebar and then **Open full breakdown**.

## What it changes on your machine

- **Skills:** it copies its three skills to `~/.claude/skills` and `~/.agents/skills` where they are missing (Claude's folder is the one in `CLAUDE_CONFIG_DIR`, if you set it). It replaces a copy that you changed only when you press a button for it, and makes a backup first. The first start copies them before you can choose. To undo that, delete the copies that the setup screen shows as installed; the plugin does not copy them again. Keep one that it shows as not from this plugin: that skill is your own. If you also turn off **Copy the plugin's skills** on the setup screen, it asks nothing about them any more.
- **Its own data:** in `plugin-data/staff-level-paseo` in Paseo's home folder, normally `~/.paseo`.
- **Your projects:** agents write their summaries to `_notes/agents/` in the project they work in. The `work-director` skill keeps its files in `_notes/harness/` there.
- **Your Markdown files:** only if you turn light grep on. For the projects that you choose, with the **Write first lines** button or in the setup chat, an agent adds one line at the top of the Markdown files that have none. Agents are also told to start each new Markdown file with such a line, in any project.

To remove it, run `paseo plugin remove staff-level-paseo`. The copied skills, the data folder, the summaries, the added first lines, and any superpowers skills or schedule models that you set through the plugin stay until you change them. Agents that the plugin had paused are not resumed.

## Privacy

- The record database stays on your machine. Secrets in command lines are masked by patterns before they are stored, and a pattern can miss one.
- The rules and tool results that agents receive go to their model providers, like everything else in their context.
- The weekly review, the first lines and the setup chat send what they work on to the provider that you choose for them. For the weekly review, that includes names and counts from the records.
- The plugin downloads a public list of model prices. It sends no records with that request.

[OVERVIEW.md](OVERVIEW.md#what-it-reads-writes-and-sends) lists exactly what is read, stored and sent.

## Good to know

- **Cost is not a bill.** It is what the tokens would cost at API list prices.
- **Some providers give no token data.** For Gemini, Copilot and Cursor, for example, the plugin records turns, tool calls and the model only.
- **Windows is limited.** Light grep does not change searches there, and the scripts of `work-director` do not run.
- **The plugin's own agents are not equally limited everywhere.** With a normal Claude or OpenCode setup they can use only the plugin's tools. On other providers they can do more, and on Pi they can do everything that you can. The setup screen tells you before you choose.

[OVERVIEW.md](OVERVIEW.md#limits) has the full list.

## Development

You need Node 22.6 or later. If the plugin is already installed from GitHub, remove it first.

```bash
git clone https://github.com/dkribeiro/staff-level-paseo.git
cd staff-level-paseo
npm ci
npm test
npm run typecheck
paseo plugin install "$PWD"
```

After a change, run `paseo plugin reload staff-level-paseo`.

The code that runs in the app is in `client/`, the code that runs in Paseo's daemon in `server/`, and what both use in `shared/`. The skills are in `skills/`.

## License

[MIT](LICENSE)
