<div align="center">

<img src="build/icon.png" alt="Relay" width="112">

# Relay

**One Claude Code window. Every Claude account you own.**

Your window plans and talks with you. Your other accounts do the heavy lifting.

[![License: MIT](https://img.shields.io/badge/license-MIT-d97757?style=flat-square&labelColor=1f1e1d)](LICENSE)
[![macOS](https://img.shields.io/badge/macOS-menu%20bar%20app-f6f1e7?style=flat-square&logo=apple&logoColor=f6f1e7&labelColor=1f1e1d)](#install)
[![Windows](https://img.shields.io/badge/Windows-tray%20app-f6f1e7?style=flat-square&logo=windows&logoColor=f6f1e7&labelColor=1f1e1d)](#install)
[![Tests](https://img.shields.io/github/actions/workflow/status/OvOhao/relay/test.yml?style=flat-square&label=tests&labelColor=1f1e1d)](https://github.com/OvOhao/relay/actions/workflows/test.yml)

[Install](#install) · [Use it in a conversation](#use-it-in-a-conversation) · [How it works](#how-it-works) · [Docs](#documentation) · [FAQ](#faq) · [中文](README.zh-CN.md)

</div>

<br>

<table>
<tr>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/overview.png" alt="Overview: the leader account with its weekly and 5-hour usage, two running jobs, one job waiting for an account to reset, and recent jobs" width="100%"><br><sub><b>Overview</b> · this window, live and waiting jobs, recent work</sub></td>
<td width="50%" align="center" valign="top" rowspan="2"><img src="docs/screenshots/accounts.png" alt="Accounts: the leader, three Claude workers and a Codex worker, each with usage bars; one worker has a parked job and is held to one job by weekly pacing, one is at its 5-hour limit with a queued job" width="100%"><br><sub><b>Accounts</b> · weekly and 5-hour usage, and per worker: tier, job limit, weekly pacing and model</sub></td>
</tr>
<tr>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/tasks.png" alt="Task overview: a card per line of work, one waiting for your decision, two running and one parked until a set time" width="100%"><br><sub><b>Task overview</b> · what is running or parked, and what needs your decision</sub></td>
</tr>
</table>

<details>
<summary>Dark mode and settings</summary>
<br>
<table>
<tr>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/overview-dark.png" alt="The Overview tab in dark mode" width="100%"><br><sub><b>Dark mode</b> · follows macOS</sub></td>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/settings.png" alt="Settings: leaders, language, and what Claude may do while taking over" width="100%"><br><sub><b>Settings</b> · leaders, language, permissions</sub></td>
</tr>
</table>
</details>

## Why

A Claude Code window runs on one account, and that account's usage runs out. Relay keeps your window as the **leader**: it talks with you, plans and reviews. Heavy, self-contained jobs go to your other accounts, the **workers**, each running the official Claude Code under its own login and its own usage. OpenAI Codex accounts can be workers too. You keep one conversation; the work spreads across your plans.

## What you can do with it

| | |
|---|---|
| **Hand off a job** | Say `/relay <job>` or "use relay for this". A free worker takes it, and the report comes back to your window. |
| **Run several at once** | Jobs run side by side, also in the same folder. Jobs that name overlapping folders take turns, so they never edit the same files together. |
| **Keep a line of work going** | A named thread resumes the same worker session, even on another account. When the session gets too long, it writes a handoff note and continues in a new one. |
| **Chain jobs** | Let one worker write the code, a second review it and the first fix it. Or let two workers discuss a plan until they agree. |
| **Mix Claude and Codex** | Give coding to a Codex account and keep Claude's usage for planning and analysis, or get a second opinion from another model family. |
| **Get independent reviews** | A reviewer can work without seeing earlier results, or be limited to the files in one folder. |
| **Leave long work alone** | A worker that started a long run parks its job and frees its account. Relay wakes it when there is something to check. |
| **Pick up where you left off** | Relay keeps a short document for each line of work, and an overview with the decisions still open. |
| **See your usage** | Each account's 5-hour and weekly usage and when it resets. |
| **Carry on after a limit** | When your own window hits its limit mid-task, Relay resumes the session on the next ready account in the background. |

## Install

You need [Claude Code](https://claude.com/claude-code) (the desktop app or the `claude` CLI) and Node.js 22 or newer.

```bash
git clone https://github.com/OvOhao/relay.git
cd relay
npm install
npm start
```

The **R** icon appears in the menu bar. Want to look around first, without touching your accounts?

```bash
npm start -- --demo
```

Build a real app (`Relay.app` and a `.dmg` for Apple silicon and Intel, written to `dist/`):

```bash
npm run dist:mac
```

The build is ad-hoc signed, not notarized. One you built yourself opens directly; a copied one needs **System Settings › Privacy & Security › Open Anyway** once, or `xattr -dr com.apple.quarantine /Applications/Relay.app`.

<details>
<summary><b>Windows</b></summary>

`npm start` runs it as a tray app; `npm run dist` builds an installer and a portable exe. The Windows build is tested in CI but has not been tried on a real Windows machine yet.

</details>

## Set up

1. Click the menu-bar icon. **Accounts › Add account** for each Claude account you own; each one signs in once through Claude Code's own login, in a browser profile of its own.
2. **Connect.** Relay backs up `~/.claude/settings.json`, then adds two hooks (`StopFailure`, `SessionStart`), an MCP server `relay` and a skill `~/.claude/skills/relay`.
3. Start a **new** Claude Code session (open ones don't pick the tools up). `claude mcp list` should show `relay ✔ Connected`.

To add a Codex account, see [Codex workers](#codex-workers).

## Use it in a conversation

Just ask, in any new Claude Code session:

```text
/relay write unit tests for src/parser and make npm test pass
```

```text
Which relay accounts are free right now?
```

```text
Continue the auth-refactor thread: also handle expired sessions.
```

```text
Use relay: let Codex add input validation to src/parser, then have Claude review it.
```

```text
Show me the relay overview: what is running, and what do I still have to decide?
```

Claude calls the tools for you. These are the ones you will see most:

| Tool | What it does |
|---|---|
| `relay_start` | Starts a job in the background and returns at once. The job keeps running if you close the window. |
| `relay_run` | Runs one short job and waits for its result. |
| `relay_wait`, `relay_poll` | Collect results, or look at how jobs are doing. One `relay_wait` lasts 5 minutes by default, 30 at most. |
| `relay_cancel`, `relay_wake` | Stop a job, or make a parked one check its progress now. |
| `relay_status` | Accounts, usage, running jobs, and who gets the next one. |
| `relay_overview`, `relay_task_doc` | Your lines of work with their open decisions, and the document of one of them. |

Results come back in short, with the full report one call away. Finished jobs are kept in full for 30 days, then as a summary. All tools and job options: [docs/tools.md](docs/tools.md).

### Chains and dialogues

A job can have one follow-up (`then`) or up to six (`steps`). Each follow-up gets the previous job's report, changed files and check results, not its whole transcript. In a dialogue, two roles take turns for up to six rounds and stop early when they agree. Examples: [docs/pipelines.md](docs/pipelines.md).

### Independent and sealed reviews

- An **isolated** job gets no project ledger and no other worker's results.
- A **sealed** job is also read-only and sees only the files in its folder: no MCP servers, no network for its commands. Web search is off unless the job asks for it. With it on, search queries leave your computer.

Details and limits: [docs/project-config.md](docs/project-config.md#related-request-parameters).

### Long-running work

A worker can start a long build or a training run, check that it really runs, and *park* the job. Its account is free for other work, and the same session resumes later to check. With a status command, Relay notices the end of the run without using a model. Parked jobs survive a restart. See [docs/park-wake.md](docs/park-wake.md).

### Several leaders

Other apps that speak MCP can use the same workers: one leader each for Anthropic, Google and OpenAI. Leaders can send each other messages. A leader can also be **review-only**: it asks for reviews of its documents and gets up to three rounds, each by a fresh Claude reviewer that can only read. Paper reviews run sealed, with web search for public literature. See [docs/leaders.md](docs/leaders.md) and [docs/review-loops.md](docs/review-loops.md).

## The panel

Click the menu-bar icon. The number next to it counts running jobs.

- **Overview** shows this window's account, running and recent jobs, and **Task overview** cards for your lines of work. **Dispatch** starts a job without a conversation.
- **Accounts** has a card for each account with its usage and what it is working on. On the card you set:
  - **Takes jobs**: off pauses the account. For Codex, **Takes code jobs** can be switched off alone. Your own window's account takes jobs only if you turn on **Leader takes jobs too**.
  - **Up to N jobs** at once (1 to 6), the default **model** and **effort**, and the **tier** (at the same load, tier 1 goes first).
  - **Weekly pacing** (on by default): fewer parallel jobs when little of the week's usage is left.
- **Settings** holds what workers may do, leaders, task presets and scheduled wakes. Some settings exist only in the settings file: [docs/settings.md](docs/settings.md).

Jobs are spread out: every worker gets one before any gets a second. If all are busy, jobs wait in line, by priority and then by age, and need no running process meanwhile. One leader can have 40 jobs waiting. The exact rules: [docs/handoff-and-priority.md](docs/handoff-and-priority.md#which-worker-gets-a-job).

## What workers may do

Workers run in the background, so nobody is there to approve a command. **Settings** decides what they may do:

- **Permission mode.** *Edit files* is the default. *Auto* works like your own window: routine commands run, risky ones are refused. *Do everything* and *Read only* are there too.
- **Commands workers may run.** Claude Code permission rules such as `Bash(npm test)`.
- **Commands workers may never run.** For what only you or your own window should do, such as `Bash(git push *)`. Claude workers are refused. For Codex workers, Relay can only flag such a command after it ran.
- **Jobs.** How many jobs a worker runs at once (3 by default), and whether a folder takes only one job at a time (off by default).
- **Task presets.** Background a worker gets for one kind of work, so it reads a legitimate task correctly. The built-in *Security research* preset applies when a job asks for it or mentions one of its keywords. A preset gives context; it lifts no limit.

Relay writes these rules into each Claude worker account's own `settings.json` and keeps them current. Your own `~/.claude/settings.json` is not changed by them.

**Rules for one project** go into `.relay/project.json`: instructions for every worker, paths no job may change, checks to run after each job, commands every worker must be able to run, and which skills, plugins and MCP servers Claude workers load. A job that breaks a rule is flagged under **Needs action**. See [docs/project-config.md](docs/project-config.md).

**Two defaults to know.** Claude workers start without Claude Code's git snapshot, which saves time and tokens; they can still use git. And Relay flags a job that keeps more than one processor core of this computer busy for three minutes. It never stops it.

## Codex workers

An account of the OpenAI Codex CLI can take jobs too. Give it a folder of its own, register it and sign it in, from the Relay folder:

```bash
mkdir -p ~/.relay/codex/<name>
node src/cli.js add-codex <name> ~/.relay/codex/<name> --model <id>
node src/cli.js codex-login <name>
```

You can also sign in with **Sign in again** on the account's card. The models you can use depend on your plan.

- **Reviews** run read-only: Codex can read the job folder and change nothing.
- **Code** needs a stated place to write: `scope` (the job folder is writable, and jobs with overlapping scopes take turns) or `write_paths` (only these folders are writable).
- **Every job runs in Codex's sandbox.** Apart from the job folder, your home folder is unreadable, with your keys and sign-ins. Before each run Relay tests the sandbox without calling a model and refuses the job if it leaks. Afterwards it checks what changed.
- **Network.** A job that writes code can reach only this computer by default, so its tests can start a local server. A job can ask for the internet (`network: true`); its code could then send the files it can read anywhere.
- **ssh is off.** The setting `codexSsh` turns it on for jobs that write code. It gives them **your `~/.ssh` folder, private keys included, and the whole network**. Read [docs/settings.md](docs/settings.md#codexssh-file-only-default-off) first.
- All Codex accounts together run at most four jobs. Relay uses the newest Codex CLI it finds; `codexPath` picks another.

More: [docs/codex-pipeline.md](docs/codex-pipeline.md) and [docs/codex-accounts.md](docs/codex-accounts.md).

## How it works

```mermaid
flowchart LR
  L["Your Claude Code window<br/>(leader)"] -->|"jobs · hooks"| R
  subgraph Mac["Your Mac · 127.0.0.1"]
    R["Relay<br/>threads · project ledger · usage"]
  end
  R --> W1["Worker A<br/>official Claude Code<br/>own login"]
  R --> W2["Worker B<br/>official Claude Code<br/>own login"]
  R --> W3["Worker C<br/>Codex CLI, sandboxed<br/>own login"]
  W1 -->|report| R
  W2 -->|report| R
  W3 -->|report| R
  R -->|report| L
```

- **Leader and workers.** The account of the window you are in is the leader; Relay recognises it from the session. Every other account is a worker.
- **Threads and the ledger.** Workers cannot see your conversation, so the leader writes a self-contained brief. A thread name resumes the same worker session; the project ledger goes into the next worker's prompt.
- **Usage.** A Claude account's numbers come from Claude Code's own `/usage`, a Codex account's from the Codex CLI.
- **Safety net.** A `StopFailure` hook notices a plan limit and Relay continues the session with `--resume` on the next ready account, then tells you.
- **Updates reach open windows.** Every tool call runs Relay's current code, so an update applies to conversations that are already open.

## Privacy and safety

- Never reads, copies or sends your credentials. Sign-in goes only through the official CLIs; on macOS each Claude login stays in the Keychain, managed by Claude Code.
- Local only: the panel, its API and the hooks listen on `127.0.0.1`. Nothing is proxied and the Claude Code binary is not modified.
- Relay's own records (reports, threads, task documents) stay in `~/.relay` and are tidied automatically: [docs/settings.md](docs/settings.md#storage). Review loops also save their reviews in the project, under `.relay-reviews/`.
- **Settings › Remove Relay** takes it all out again and restores your settings; saved sign-ins stay unless you tick the box.
- Use only accounts you own. Each account's limits and terms still apply: the [Consumer Terms](https://www.anthropic.com/legal/consumer-terms), the [Usage Policy](https://www.anthropic.com/legal/aup), your organisation's terms for a Team or Enterprise seat, and OpenAI's terms for a Codex account.

## FAQ

<details>
<summary><b>An account keeps saying "Sign-in needed" right after I sign in</b></summary>

Another tool is deleting its login. On macOS Claude Code keeps one Keychain item per login folder; some multi-account tools (for example the `clauth` plugin) delete every such item they don't recognise whenever a Claude Code session starts. Relay shows a warning when it sees `clauth` enabled. Turn that tool off, then sign in again.

</details>

<details>
<summary><b>Not verified yet</b></summary>

A real plan-limit takeover (tested with simulated limit events and a fake `claude`), Apple notarization, and a real Windows machine.

</details>

## Documentation

| Page | What is in it |
|---|---|
| [Tools and job options](docs/tools.md) | Every tool and option, and how jobs behave |
| [Settings](docs/settings.md) | The settings file, with defaults and security notes |
| [Project config](docs/project-config.md) | `.relay/project.json`: rules for one project |
| [Pipelines and dialogues](docs/pipelines.md) | Examples of chained jobs |
| [Codex builds, Claude analyses](docs/codex-pipeline.md) | Codex jobs that write code, their sandbox, token accounting |
| [Codex accounts](docs/codex-accounts.md) | Sign-in, model and effort |
| [Leaders](docs/leaders.md) · [Review loops](docs/review-loops.md) | Several apps on one Relay; reviews in rounds |
| [Park / wake](docs/park-wake.md) | Long-running work |
| [Handoff and priority](docs/handoff-and-priority.md) | Long threads, and which worker gets a job |
| [Developing Relay](docs/development.md) | Working on Relay while you use it |

What changed: [CHANGELOG.md](CHANGELOG.md).

## Development

```bash
npm test                            # against a fake claude and codex: no usage spent
node src/dev.js --demo              # the panel in a browser
npx electron scripts/make-icon.js   # icons from build/logo.svg and build/mark.svg
npx electron scripts/screenshots.js # the screenshots above, from the demo
```

`src/core` holds accounts, usage, scheduling, workers and their backends (Claude, Codex), background jobs, task documents, reviews, hooks and macOS support; `src/mcp.js` is the MCP server, `src/server.js` the local API, `ui/` the panel and `src/main.js` the Electron shell.

## Credits

Relay includes code by [ZhengGao-30](https://github.com/ZhengGao-30), used under the MIT license. It is an independent project, not made by or affiliated with Anthropic or OpenAI.

[MIT](LICENSE)
