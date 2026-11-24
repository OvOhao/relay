# Codex builds, Claude analyses

Coding work uses a lot of tokens: reading files, writing code, running tests and reading their output. Relay can give
that work to a Codex account (the OpenAI Codex CLI). A Claude worker then only reads a short summary of what happened
and spends its tokens on understanding the results.

1. **Write-capable Codex jobs.** `agent: "codex"` with `scope` and/or `write_paths`. Codex writes the code and runs the
   tests and scripts in its own sandbox.
2. **A follow-up job (`then`).** When the Codex job ends, Relay starts a Claude job by itself. That job gets a compact,
   structured input instead of Codex's transcript.
3. **Token accounting.** Each job records the token usage its provider reported. `relay_poll` shows it per job, and
   `relay_status` shows the last 24 hours by provider. This is how the savings can be measured.

## Which agent for which work

| Codex (`agent: "codex"`) | Claude (default) |
|---|---|
| writing and refactoring code, writing tests | planning, deciding |
| running local unit tests and scripts | analysing results |
| launching server jobs through the project's own commands | research writing, reviews |

Reviews and audits can still go to Codex as read-only jobs (`read_only: true`), unchanged. They give a second opinion
from a different model family.

## How to call it

```json
relay_start {
  "agent": "codex",
  "cwd": "/abs/path/to/project",
  "scope": ["src/parser"],
  "title": "Parser input validation",
  "task": "Add input validation to src/parser/index.js (reject empty and non-string input with a clear error). Write tests in src/parser/test/validation.test.js. Run `npm test` and fix failures until it passes.",
  "then": {
    "agent": "claude",
    "task": "Review the change and the test results. Is the validation complete and correct? List anything wrong or missing, and say whether it can be merged.",
    "effort": "medium"
  }
}
```

`relay_start` returns the Codex job's id. `relay_wait` on that id returns when the follow-up has finished. It shows the
Codex job in short (its summary line, its tokens and the follow-up's id) and the follow-up's full report. The Codex job's
full report stays available through `relay_poll` on its id. You can also wait on both ids, and then each one counts by
itself.

`relay_run` with `then` returns the Codex job's result at once. It starts the follow-up as a background job and gives its
id, which you collect with `relay_wait`.

## Write-capable Codex jobs

A Codex job may change files only when it says what it changes:

- **`scope`** (the folders it changes, relative to cwd): the whole job folder is writable in Codex's sandbox. A scope is a
  lock, not a rule, exactly as for Claude jobs: two jobs whose scopes overlap run one after the other.
- **`write_paths`**: only the folders these paths name are writable in the sandbox. For a path that does not exist yet,
  the nearest existing folder above it is writable, so the worker can create it. Any change outside `write_paths`, also
  one made by a shell command, fails the job with `WRITE_PATHS_VIOLATED`, as for a Claude job.
- Without either: refused, unless `read_only: true` is given (a review).

Every write-capable run gets:

- Codex profile `relay-write` with `sandbox_mode = "workspace-write"`. It has the same read-deny rules as the read-only
  profile: the home folder is unreadable (`~/.ssh`, `~/.codex`, every Claude login and Relay's own folder included),
  and the job folder and the program folders Codex needs are readable. On top of that, the writable folders above get
  `write`.
- The project's protected paths (`protected_paths` in `.relay/project.json`, the literal part of each pattern) set back
  to read-only under those folders, so the sandbox refuses writes there. `append_only` paths stay writable. Relay's
  `PROTECTED PATH CHANGED` check judges them afterwards.
- The network **off**, unless the job passes `network: true`.
- The canary check before the run (`codex sandbox` with exactly this profile, no model call). It must show that Relay's
  canary file, `~/.ssh`, the keychains, `~/.claude`, the account's `CODEX_HOME` and Relay's accounts folder are
  unreadable, and that the job folder is readable.
- A check of the session after the run (the rollout file's `turn_context` for every turn). The profile must be
  `relay-write` (or the read-only `relay-review`, for a read-only part such as a handoff note), the home folder must be
  denied, writable entries and `writable_roots` must lie inside the folders Relay gave, and the network must be off
  unless it was asked for. A session that is wrong at its first turn is stopped at once. Either failure gives
  `guard_violation`.
- Relay's usual checks afterwards, the same as for a Claude job that may write: what changed (git status and the
  folder snapshot), attribution to this job's scope when other jobs ran in the same folder, `write_paths`, protected
  paths and the project's `post_checks`.

The worker is told in its prompt what its sandbox allows. It is also told to end its reply with three headings:
"What changed", "Commands run" (with exit codes) and "Outputs" (where the results, logs and run ids are). Its
`relay-summary` block follows them.

### The network (`network: true`)

The network is off by default. A job can ask for it when it needs downloads, package installs or a server API. The risks
are these:

- With the network on, any code the job runs (its own scripts, tests, package install scripts) can send whatever it can
  read anywhere. That means the job folder. The home folder stays unreadable.
- It can also download and run anything.
- ssh normally does **not** work even with the network on, because `~/.ssh` (keys, config, known_hosts) is inside the
  unreadable home folder. To launch server jobs from a Codex job, use the project's own commands that do not need your
  keys, or have a Claude job (or the follow-up) do the ssh step.

### Commands Settings forbids (`deniedTools`)

Settings' deny rules are Claude Code rules. Codex has no option Relay could pass them through without writing into the
Codex home: Codex's execpolicy `.rules` files live there, and Relay runs Codex with `--ignore-rules`. Relay therefore
checks the commands a Codex job ran **afterwards** against every `Bash(...)` deny rule: `Bash(git push:*)`,
`Bash(rm -rf*)` and `Bash(npm publish)`. It unwraps Codex's `/bin/zsh -lc '...'` and looks at each part of a command
joined by `&&`, `||`, `;` or `|`. A match flags the job `DENIED_COMMAND` (a Needs action item; acknowledge it with
`relay_ack`). This is detection, not prevention: the command has already run. Other rule kinds (`Read(...)`,
`Edit(...)`) have no Codex equivalent. The sandbox already confines what Codex can read and write.

### Account switches

A Codex session lives in one account's `CODEX_HOME`, so a switch to another Codex account (a usage limit, a sign-in
problem) starts the job again from its original prompt. For a write job, the changes made so far stay in the folder. The
prompt tells the worker to continue from them. Relay has one Codex account today: its cap logic (daily spare, then cap)
applies, and write jobs and read-only jobs share it. Fill-first and priorities are unchanged.

## The follow-up job (`then`)

```
then: {
  task          required: what to do with the first job's results
  agent         "claude" (default) or "codex"
  on            "always" (default: also after a failure, so the follow-up can diagnose it) or "success"
  read_only     default true (an analyst), unless scope or write_paths is given
  thread, model, effort, title, priority, account, context, scope, write_paths
}
```

`then` is checked when the first job is started, exactly as if the follow-up were started on its own: a follow-up Relay
would refuse makes `relay_start` fail at once. There is only one level: a follow-up has no `then` of its own.

The follow-up starts when the first job ends with any outcome, including failed checks or a guard violation, with these
exceptions:

- the first job was cancelled;
- the first job was refused before it started;
- the first job did not succeed and `then.on` is `"success"`. The first job's record then says why (`Follow-up: not
  started: ...`).

A parked job's follow-up starts when the job finally ends, not when it parks. `relay_cancel` on a finished job whose
follow-up still runs stops the follow-up.

### What the follow-up gets

Its task, then a section `## Input from the previous job (built by Relay)`:

- the job's id, title, agent, account and outcome (`DONE` or `FAILED (<code>)`), and Relay's flags;
- its final report (head and tail of a long one, so its `relay-summary` block survives; at most 12,000 characters). On a
  failure it gets Relay's text, which says why;
- Relay's notes on the run (the sandbox check, flags);
- the files it changed, as paths with their kind. A write-capable Codex job also gets `git diff --stat` since the commit
  it started from;
- the commands it ran, with exit codes and the last 50 lines of their output: every failing one (up to 15) and the last
  ones, at most 30. Codex reports exit codes. For a Claude first job only the command lines are listed;
- the run ids, key files and checks its `relay-summary` names, and its report file;
- Relay's post-check results (the last 20 lines of a failing one);
- the tokens it used.

The whole input is at most 40,000 characters. Nothing of the transcript is included. The follow-up reads the files it
needs itself, in the same folder.

## Token accounting

- **Claude:** the result event's `usage` from `claude -p --output-format stream-json`: `input_tokens`,
  `cache_creation_input_tokens`, `cache_read_input_tokens`, `output_tokens`, and `total_cost_usd`.
- **Codex:** each `turn.completed` event's `usage` from `codex exec --json`: `input_tokens` (which already include the
  cached ones), `cached_input_tokens`, `output_tokens` and `reasoning_output_tokens`.

A record is `{ input, cached, output, reasoning, costUsd, calls }`. `input` is the whole input (new, cache writes and
cache reads) and `cached` is the part read from the cache, so the two providers compare. A job record keeps `tokens`,
summed over a parked job's segments. `relay_poll` shows `Tokens (as <provider> reported them): ...`. Every worker run
also appends one line to `~/.relay/tokens.jsonl`, `relay_run` included. `relay_status` sums that file into
`Tokens, last 24 h by provider: claude ... · codex ...`. Relay never estimates: a run whose stream reports no usage
adds nothing.
