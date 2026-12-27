Staff Level Paseo gives your coding agents the working rules of a staff engineer, records what they do and what it would cost, and guards your usage limits.

## What it does

- **Working rules.** Every agent is told not to work by assumption: each claim needs a source, a test or steps to repeat it, and a claim without one is marked `(no evidence)`. Agents also learn that work is done only after an agent from another vendor, or at least on another model, has reviewed it, in two rounds at most, and that they write a summary when they finish. The reviewer gets the task and the changes and uses more of your limits. This rule cannot be turned off alone.
- **Model choice.** An agent that is created without a model is refused, with a message that asks for one that fits the task. Titles and commit messages that Paseo writes itself are not affected.
- **Skills.** On the first start the skills `work-director`, `orchestrate` and `agent-summary` are copied to `~/.claude/skills` and `~/.agents/skills`, where they are missing.
- **Records.** Models, tokens, API-equivalent cost, duration, tool calls, command lines, skills and subagents are recorded for each agent and shown by provider, model, skill, project and agent. For providers whose session files the plugin cannot read, such as Gemini, Copilot and Cursor, it records turns, tool calls and the model, but no tokens or cost.
- **Light grep.** Optional. Markdown files carry a first line that says when to read them. Agents get a tool that lists those lines, and a plain grep over Markdown answers with first lines only, unless the agent asks for the full text.
- **Weekly review.** On from the moment you choose a helper model, and you can switch it off. Once a week an agent reads the summaries and records, and proposes new or changed tools and skills. Skills and tools without use for more than two weeks are proposed for removal. You accept, reject, or keep an item forever.
- **Usage guard.** At 90% of a usage window of up to 24 hours, agents are told to pause, and they are resumed after the reset. You can change the number. For longer windows, such as a weekly one, the plugin does not pause early: it resumes the agents that the limit stopped. This works for providers whose usage Paseo can read. Agents get tools to read their pace, compact their context and hand off their work. With them, an agent near a limit can continue on another provider without asking you, and its conversation goes to that provider. Turn off "Give agents pacing tools" to stop this.
- **Lite agents.** `/lite` and "New lite agent" start a small agent for quick lookups. With a Claude model it gets none of the project's instructions, skills and connectors; on another provider it is a normal agent. A Claude agent whose title starts with `lite:` runs in bypass mode, so it does not ask for permission, also when another agent created it. Turn off "Always run lite agents in bypass mode" to change this.

- **Guided setup.** An agent can ask you the setup questions in a chat on the plugin's own screen, and saves each answer at once. Everything can also be set in a form.

## Setup

Paseo 0.22.4 or later is required. The scripts of the `work-director` skill need Python 3.9 or later on macOS or Linux; they do not run on Windows. After the first start a notification opens the setup screen. You can choose a provider and a model there and press "Set up with an agent": the agent explains each open question in a chat on that screen, and you answer in your own words. Nothing starts, and no tokens are used, before you press. Or you use the form. Both change the same settings, and you can go from one to the other. The questions are:

- the helper model for the plugin's own agents: the weekly review, the first lines and accepted proposals. Without one, those jobs do not run and use nothing. Choosing one starts the weekly review: the first run is a week after the installation, or within the hour when that week has passed;
- light grep, and the folders whose Markdown files get a first line;
- whether the weekly review stays on;
- the superpowers skills, a separate project. The plugin checks whether you have them and installs them only when you ask. The screen shows the command it runs;
- for each copy of the three skills above that is outdated, changed or not from this plugin: whether to replace it;
- for each saved schedule that starts a new agent without a model: which model to set. The plugin changes only the model.

A question with nothing to decide is not asked. The screen lists what is still open. You can leave one question as it is, or press "Skip the rest". Until every question has an answer or was skipped, a notification reminds you once at each start of the plugin. It also comes while the plugin cannot check whether a question is left, for example because the skills cannot be read; "Skip the rest" ends it then too. After that, something new to decide, such as a new schedule without a model, shows in the form but brings no notification.

If you used this plugin under its old name, `usage-limits`, turn that one off. Until then this plugin leaves your agents alone, except that it still refuses an agent without a model; if it had already started, its records, weekly review and tools server go on. Its data is then copied, and the old data stays.

## What it reads, writes and sends

- It reads the session files that coding agents keep on your machine, also old ones and ones from outside Paseo, to count tokens and tool calls. Its records are in `plugin-data/staff-level-paseo` in Paseo's home folder, normally `~/.paseo`. Secrets in command lines are masked by patterns before they are stored, which can miss a secret. The plugin sends the command lines to no model. A turn's time runs from the prompt to the last reply, so it includes waiting for you and for tools.
- It downloads public model prices. Your records are not sent with that request.
- The rules, tool results and light grep answers become part of what your agents send to their model providers.
- The weekly review also reads your harnesses' MCP settings files and your projects' `_tools` scripts, on your machine only, to find the names of your tools and what is unused. To the provider of your helper model it sends the summaries, reviews and rejected notes it read, the paths of those files, earlier proposals with your answers, the names of your skills and tools, and the names and counts of the tools, programs, skills and subagents your agents used.
- The setup agent gets the setup questions with their state, and its provider receives them with your chat: the folders of your projects and how many of their Markdown files have no first line, the names and folders of the three skills where a copy differs, the names and next runs of schedules without a model, the names of your providers and models, the error texts of checks that failed, and, when an install of the superpowers skills failed, what its command printed. The prompt of a schedule is never sent, logged or stored by the plugin.
- The first-line writer sends the text of Markdown files to that provider too, up to 20,000 characters of each.
- A tools server listens on `127.0.0.1` only, behind a token, for agents that Paseo cannot give tools directly.
- A skill folder that you changed, or that the plugin did not write, is replaced only when you say so. The old one is backed up first.

## Limits

- Cost is what the tokens would cost at API list prices. It is not a bill.
- An agent created before the plugin was installed gets the rules, and light grep where it is on, the next time Paseo opens it. It does not get the usage tools, because it can already have them from an older version.
- An agent on a provider that lists no models needs no model choice. When the list cannot be read within 5 seconds, the agent is refused.
- A saved schedule without a model fails at its next run, with the message that asks for a model. The setup screen lists such schedules and can set a model of the same provider. It leaves out schedules that send to an existing agent, and those that are completed.
- First lines are written only in Git repositories, and not in their submodules. Files that Git ignores are left alone. The edit adds one line and changes no other text. On macOS, the file loses its extended attributes, such as Finder tags. In a file without a commit, Git cannot undo it: delete the line yourself.
- With light grep and `set -o pipefail`, a search piped to `head` can end with exit code 0 where it would end with 141.
- With light grep, a script that a command sources can get the bare name instead of the path when it asks where `grep`, `rg` or `git` is.
- `--full` works for searches that start with `grep`, `rg` or `git grep`. Others, such as `xargs grep --full`, fail with an unknown option. So does a search in a command line that first tests the program's path, such as `[ -x "$(command -v rg)" ] && rg --full`.
- With light grep, a search can lose matches or fail in a command that replaces a shell builtin such as `local`, `command` or `shift` with its own function, or that sets a bash `RETURN` trap with `set -T`. The same goes for a file it sources that sets a very low `FUNCNEST`.
- In a shell, light grep needs bash or zsh. Without them, as on a plain Alpine image, a shell search prints everything as usual and `--full` is an unknown option. On Windows no search changes. The tool that lists first lines does not need a shell.
- The plugin gives the setup agent four tools: read the questions, save one answer, skip one, finish. With a Claude or OpenCode model whose provider starts the normal program with no extra arguments, it can use nothing else; elsewhere it can do what is said below for the plugin's own agents. These tools save nothing before you have written in the chat. It asks in plain chat text, without buttons, because Paseo cannot allow a provider's question buttons and refuse everything else at the same time. On Oh My Pi, ACP providers and providers from plugins, a request that the plugin refuses can show in the chat for a moment.
- One setup agent works at a time. It stays when you close the screen or reload the plugin, and it is closed when it has written its summary, when you end the chat or skip the rest, when it fails, or after a day without an answer. When you answer the last question in the form, the agent waits in its chat, where you can ask for the summary or end it. While the plugin is off, an agent that waits stays until the plugin starts again. In the chat, at most 40 models of each provider can be chosen; the form has them all.
- The plugin's own agents, for the weekly review, the first lines and the setup, get only the evidence rule. The plugin adds only their own tools and does not ask them to get a reviewer. What else they can use depends on the provider, as said below.
- Claude Code's own subagents get the evidence rule only: the agent that starts them answers for the review and the summary. Its built-in `web-fetch` subagent does not get it, and on Windows no subagent does. Whether the subagents that other harnesses start inside themselves get the rules was not checked.
- Forked Codex and OpenCode sessions are counted once. Exceptions are Codex sessions from versions that recorded no turn IDs, and forks of a session that was deleted before this plugin first read it but is in the records copied from `usage-limits`. Those copied records can still have the copied part of a forked session twice: in tokens and cost, and for Codex also in tool counts.
- Records copied from `usage-limits` can hold a word from an old command line as a program name, when the session's transcript no longer exists.
- The agents of the weekly review, the first lines and the setup run on every provider that can use Paseo's tools. They read text that other agents and people wrote: summaries, Markdown files, and for the setup the names of schedules, folders and models, and error texts. Such text can contain instructions, so it matters what they can do. With a Claude or OpenCode model whose provider starts the normal program with no extra arguments, they can use only the plugin's own tools. Elsewhere Paseo cannot take the other tools away. There they start in the most careful mode that Paseo or the plugin knows for the provider, and every permission request that is not for the plugin's own tools is refused without asking you. What they can still do without asking:
  - Codex: read any of your files, run commands that change nothing and have no network, run any command that your Codex rules allow, with your full rights and outside the sandbox, and use tools of the MCP servers in your Codex settings that need no approval.
  - Copilot: read files, run commands that only read, and do what you always allow in Copilot.
  - Oh My Pi: read any of your files, open web pages, and do what your Oh My Pi settings allow.
  - Pi: everything you can do. Pi never asks, so there is nothing to refuse.
  - Goose, as an ACP provider: use tools that you always allow in Goose. It starts in the mode that asks before every other tool call.
  - Other ACP providers, and providers from plugins that do not say how much their modes ask: the agent starts in the provider's own default mode, which may not ask at all. It may run commands and change files.
  - Providers with their own command or extra arguments: the plugin cannot tell. The agent may run commands and change files.

  The setup screen says this for the provider you choose, before you save it.
- These agents cannot work while Paseo's tools are off, or on an ACP provider that takes no MCP servers. The setup screen says so. The weekly review then proposes only unused skills and tools.
- An unused skill or tool is proposed for removal only when the plugin can see its use for every provider that ran in the last two weeks and could have used it. The review screen says what was not checked.
- The weekly review reads only `_notes/agents` in your projects, and at most the 200 newest summaries and reviews in a run.
- An agent on a provider that accepts neither added instructions nor MCP servers does not get the rules.
