# Settings

Relay keeps its settings in `~/.relay/settings.json` (or in `$RELAY_HOME`, when that is set). The panel's **Settings**
page covers the common ones. The settings below marked *file only* have no control in the panel: edit the file by hand.
It holds one JSON object. Leave a key out to use its default.

Rules for one project live in [`.relay/project.json`](project-config.md).

## Codex

### `codexSsh` (file only, default off)

```json
{ "codexSsh": true }
```

Lets Codex jobs that may change files use `ssh`, for example to start work on a server. Only the value `true` turns it
on. It applies to Codex jobs with `scope` or `write_paths` whose `network` is unset or `true`. Read-only, isolated and
sealed jobs never get it.

**Know what it opens.** Such a job gets:

- **full network access**, not only loopback, and
- **read access to `~/.ssh`**, private keys included.

Any code the job runs (its own scripts, tests, package install scripts) could therefore read your keys and send them
anywhere, or log in to any server those keys open. The job cannot write to `~/.ssh`, and the rest of your home folder
stays unreadable. Leave the setting off unless you trust the code in every folder where you run Codex write jobs. A
key with a passphrase held by an agent, or a separate key with few rights, limits the damage.

To keep one job out while the setting is on, pass `network: "local"` (loopback only) or `network: false`.

### `codexPath` (file only, default unset)

```json
{ "codexPath": "~/tools/codex" }
```

The Codex CLI to run. Unset, Relay looks on `PATH` and in `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`, and
uses the newest version it finds. `~` works. If the file is missing or not executable, Codex jobs fail with an error
that names it. Relay does not fall back to another copy. `relay_health` shows which CLI is in use.

## Claude workers

### `workerGitSnapshot` (file only, default `false`)

Claude Code normally starts by running `git status` and adds the result, with its commit and pull request instructions,
to the prompt. That is slow in a large repository and costs tokens, so Relay turns it off for every Claude process it
starts (`CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1`). Workers can still run git commands. Set `true` to get Claude Code's
normal behaviour back.

A project can decide for itself with [`worker_git_snapshot`](project-config.md#worker_git_snapshot) in
`.relay/project.json`, which wins over this setting. Isolated and sealed jobs never get the snapshot. Codex is not
affected.

## Queue

### `maxQueuedPerLeader` (file only, default 40)

How many background jobs one leader may have waiting. At the limit, a new `relay_start` is refused with a message that
says so. Wakes of parked jobs, and later steps of a pipeline that was already accepted, are never refused.

A queued job is a record on disk. It needs no process of its own while it waits, and it survives a restart.

## Storage

Relay tidies its own folder at most once an hour. It never touches your project files.

### `jobRetentionDays` (file only, default 30)

A finished job older than this is reduced to a short summary, and its log and other side files are deleted. Jobs that
are queued, running or parked, jobs in a chain that is still going, and the job a thread would continue from are kept
whole.

### `taskDocHistoryKeep` (file only, default 3, at least 1)

Each [task document](tools.md#task-documents-and-the-overview) has a history file with the lines that were moved out of
it. Relay keeps this many of the latest updates in it.

To see what the next pass would remove, without removing anything:

```sh
node src/cli.js prune --dry-run
```

`maxQueuedPerLeader`, `jobRetentionDays` and `taskDocHistoryKeep` take positive whole numbers. Any other value in the
file counts as the default.

## Other settings

| Setting | Default | Meaning |
|---|---|---|
| `permissionMode` | `acceptEdits` | What workers may do without asking (panel: Permission mode). |
| `allowedTools`, `deniedTools` | none | Commands workers may run, or may never run, as Claude Code permission rules. |
| `jobsPerWorker` | 3 | Most jobs at once per account, 1 to 3. One account can have [its own maximum](handoff-and-priority.md#which-worker-gets-a-job), 1 to 6. A settings file saved before this setting existed counts as 1. |
| `folderLock` | `false` | One job at a time per folder. |
| `backgroundMaxWaitMin` | 0 | Longest wait of a background job for a worker or folder, in minutes. 0 = no limit. |
| `handoffAt`, `handoffAtTokens` | 0.7, 160000 | File only. A thread moves to a new session at the smaller of the two: this share of the context window, or this many tokens. |
| `contextWindow` | 200000 | File only. Context window assumed when Claude Code does not report one. |
| `wakeFreshAfterMin` | 60 | A wake of a session above 80,000 tokens whose last model call is older than this many minutes starts a fresh session. See [Park / wake](park-wake.md). |
| `preventSleepForWakes`, `preventSleepMinutes` | `false`, 10 | macOS: keep the Mac awake around scheduled wakes, starting this many minutes before. |
| `postChecksMaxSec` | 900 | File only. Time limit for a project's [`post_checks`](project-config.md#post_checks), in seconds. |

Settings of a single account (takes jobs, most jobs at once, tier, model, effort, weekly pacing) are on its card in the
panel and are stored in `~/.relay/accounts.json`.
