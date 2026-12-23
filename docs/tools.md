# Tools and job options

The tools Relay gives a leader, what each option of a job does, and how jobs behave. You rarely type any of this: ask
in plain words and Claude picks the tool. `relay_help` prints the current parameters of every tool at any time.

## The tools

### Start work

| Tool | What it does |
|---|---|
| `relay_start` | Starts a background job, pipeline or dialogue and returns its first job id at once. The job keeps running if the window closes. |
| `relay_run` | The same options, but waits for the result. For one short job. Gives up with `BUSY` after 30 minutes when every worker is busy. |

### Follow and collect

| Tool | What it does |
|---|---|
| `relay_wait` | Waits for any job (or `mode: "all"`), at most `timeout_sec` (default 300, max 1800). A timeout stops nothing. A job that newly parks also ends the wait, unless `include_parked: false`. |
| `relay_poll` | State, place in line, flags, token usage and results without waiting. With only `cwd`: the project's recent jobs. |
| `relay_cancel` | Stops jobs and frees their folder. The first id of a pipeline or dialogue stops all of it. A parked job is cancelled without waking. |
| `relay_wake` | Wakes parked jobs now for a progress check: `job_ids`, or every job parked on one `account`. |
| `relay_ack` | Records why a flag needs no more action. Append-only; the flag leaves the **Needs action** line but stays visible as resolved. |

Results come in short (`detail: "brief"`): the worker's summary, flags, failed checks, tokens and where the full report
is. `detail: "full"` returns the whole report. Finished jobs are kept in full for 30 days, then reduced to a summary
([`jobRetentionDays`](settings.md#jobretentiondays-file-only-default-30)).

### Look around

| Tool | What it does |
|---|---|
| `relay_status` | Accounts, usage, who is next in line and why, running and parked jobs, worker health, tokens of the last 24 hours. |
| `relay_health` | Checks that each Claude worker may run the project's `health_checks` commands and trusts the folder. Returns the exact fix; Relay never changes trust or permissions itself. |
| `relay_ledger` | What workers did in a project. |
| `relay_overview` | Recent threads by project, and open decisions. |
| `relay_task_doc`, `relay_task_note` | Read, or add to, the document of one line of work. |
| `relay_help` | Current parameters of every tool. A conversation opened before an update may show older descriptions, but every parameter listed here works in it. |

### Other leaders and reviews

| Tool | What it does |
|---|---|
| `relay_send_message`, `relay_inbox`, `relay_wait_message` | Messages between leaders. See [Share Relay between leaders](leaders.md). |
| `relay_review_start`, `relay_review_respond`, `relay_review_status` | Review loops. See [External review leaders](review-loops.md). Listed for leaders with the `review` role, or for everyone with `RELAY_ALL_TOOLS=1` in the MCP server's environment. |

A worker session keeps only `relay_status`, `relay_poll`, `relay_wait`, `relay_ledger`, `relay_health` and `relay_help`.
It cannot start, wake, cancel or acknowledge jobs, or send messages.

## Job options

`cwd` and `task` are required (a dialogue brings its own task). A worker cannot see your conversation, so everything it
needs goes into `task` and `context`.

### Who runs it

| Option | Effect |
|---|---|
| `thread` | A name for a line of work. Using it again continues the same worker session. |
| `agent` | `claude` (default) or `codex`. A thread stays with the agent it started on. |
| `account`, `account_fallback` | Run on this account and wait for it. `account_fallback: true` allows another one when it cannot. |
| `model`, `effort` | For this job only. Without them the account's default applies. Claude: `haiku`, `sonnet`, `opus`, `fable` or a full id. Effort: `low` to `max`; `ultra` and `persistent` are Codex only. |
| `priority` | `high`, `normal` (default) or `low`: who gets the next free worker. |
| `title` | The label in the panel. |
| `preset` | A task preset from Settings, for example `security`; `none` for no preset. |

### What it may read and change

| Option | Effect |
|---|---|
| `read_only` | Must not change files. A change is flagged. |
| `scope` | The folders the job will change. A lock, not a rule: jobs with overlapping scopes run one after the other. |
| `write_paths` | The only paths the job may change. A change elsewhere fails the job and lists the files. Nothing is reverted. |
| `hide_paths` | Paths the job may not read. |
| `isolated` | An independent review: no project ledger, no other worker's results, no git history. |
| `sealed` | Isolated and read-only, and local files are limited to `cwd`. No MCP servers, no network for commands. |
| `web` | Sealed jobs only: adds web search (and page fetching for Claude). Search queries leave your computer. |
| `network` | Codex write jobs only: `local` (default, loopback only), `true` or `false`. |
| `output_file`, `overwrite` | Relay saves the final report to this file. |

How each limit is enforced, and where it ends: [Related request parameters](project-config.md#related-request-parameters).
For Codex: [Write-capable Codex jobs](codex-pipeline.md#write-capable-codex-jobs).

### What comes next

| Option | Effect |
|---|---|
| `then` | One follow-up job, started when this one ends. Runs after a failure too, unless `on: "success"`. |
| `steps` | One to six follow-ups in order. A failure stops the chain, unless the next step has `on: "always"`. |
| `dialogue` | Two roles take turns for one to six rounds and stop early once both agree. |
| `deadline_min`, `on_deadline` | After this many minutes (at most 10080), flag the job (default) or `cancel` it. |

A follow-up gets the previous job's report, changed files, commands and check results, not its transcript. Examples:
[Cross-family jobs](pipelines.md).

`force: true` acts on another leader's job or thread. Use it only when the user asked for it.

## Task documents and the overview

Relay keeps one short document (about 6 KB at most) for each thread or one-off job: the goal, constraints and
decisions, current state, an index of files and runs, open questions and a change log. Workers update it through their
reports. The leader adds to it with `relay_task_note` (`decisions`, `open` or `goal`). Start an open question with
`[user]` when only the user can answer it.

`relay_task_doc` reads the document, chosen by `thread` (with `cwd` when two projects use the name) or by `job_id`.
`history: true` shows its archive.

`relay_overview` lists recent threads by project with their open decisions, each with an id. `all: true` includes older
items. `resolve: ["<id>"]` or `resolve_thread` marks decisions as resolved, with an optional `note`. It is the place to
start in a new conversation, or after the old one was compacted. The panel shows the same threads as cards under
**Task overview**. The labels in these documents and in the overview are in Chinese.

## How jobs behave

### Waiting in line

Background jobs wait for a free worker or folder for as long as it takes. A waiting job is a record on disk: it needs
no process and survives a restart. One leader can have 40 jobs waiting
([`maxQueuedPerLeader`](settings.md#maxqueuedperleader-file-only-default-40)). A freed slot goes to the highest priority,
then to the job that has waited longest.

### Which worker gets a job

Jobs are spread out: every worker gets one before any gets a second. At the same load, the lower tier goes first, then
the account whose weekly usage resets soonest. Each account has a maximum of parallel jobs. Weekly pacing (on by
default) lowers it when little of the week's usage is left. All Codex accounts together run at most four jobs. The full
rules: [Which worker gets a job](handoff-and-priority.md#which-worker-gets-a-job).

### Long-running work: park and wake

A worker that started something long, such as a training run on a server, checks that it runs and then *parks* the job.
Its account is free at once. The same session resumes later (after 5 minutes to 24 hours) to check, and either finishes
or parks again. It can leave a read-only status command, which Relay runs every few minutes without a model, so the
job wakes as soon as the run ends. See [Park / wake](park-wake.md).

### Long threads: handoff

When a thread's session reaches 70% of its context window or 160,000 tokens, whichever comes first, the old session
writes a handoff note and the thread continues in a new session that starts from it. The same happens after "Prompt is
too long". See [Context handoff](handoff-and-priority.md#context-handoff-for-long-threads).

### Checks and flags

A project can set rules for every job in [`.relay/project.json`](project-config.md): instructions, protected paths,
commands to run after each job, required scopes, and which skills, plugins and MCP servers Claude workers get. When
something needs a look, the job gets a flag, and `relay_poll`, `relay_wait` and `relay_status` start with a **Needs
action** line.

### Heavy computing on this computer

Relay flags a job (`LOCAL_HEAVY_COMPUTE`) whose processes use more than one core on average for three minutes, and lists
processes a finished job left running. It never stops them. See [`local_compute`](project-config.md#local_compute).
