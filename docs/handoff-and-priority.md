# Context handoff and job priority

## Context handoff for long threads

A worker thread resumes the same Claude Code session call after call, and parked jobs add a segment at every wake.
A session that fills its model's context window ends with "Prompt is too long", and the thread is stuck. Relay
therefore watches how full each thread's session is and moves the thread to a new session before that happens.

**What Relay measures.** After every run: the input of the session's last model call (new input + cache writes +
cache reads, from the `usage` of the last top-level assistant message in the stream) against the model's context
window (`modelUsage[<model>].contextWindow` in the run's result for the session's own model, the one its `init`
event names; the largest reported when that model is not listed; otherwise the setting `contextWindow`, default
200 000). Checked live on Claude Code 2.1.32x: a haiku-5-5 run reported per-call usage such as 2 + 3 164 + 26 146 =
29 312 tokens and `contextWindow` 1 000 000, i.e. 3%. It is kept with the session id in the thread record (`threads.json`: `context`)
and, for background jobs, in the job record.

**Proactive handoff.** The threshold is the smaller of `handoffAt × contextWindow` and
`handoffAtTokens` (defaults 70% and 160000 tokens). Relay checks before resuming and, during a Claude
run, on every context reading the stream gives (each model call). Every Claude work run carries a `PostToolUse` hook
(`--settings`; `backends/claude.js` `stopHook`) that does nothing until Relay writes the run's stop file. Relay
writes it once the session is at the threshold; the hook then ends the run after the tool calls in progress have
finished (parallel calls included) and their results are in the session, so a run is never cut inside a tool call.
Live probe (Claude Code 2.1.323): the run ends with a success result whose `terminal_reason` is `hook_stopped`,
and `--resume` continues from the tool results. Relay then asks that session for its handoff note and continues in
a new one. Below the threshold nothing happens: no extra CLI restarts, and background tasks (`run_in_background`)
behave as without Relay. (A `--max-turns 1` run per tool round was tried first and dropped: the CLI waits for
the worker's background tasks before it exits, so a worker that starts a server in the background and tests it in
the next turn would hang.) A stop by the user's own hooks is not taken for Relay's (the hook writes a `.fired`
marker). A fresh session whose first reading is already at the threshold is not stopped again, so a handoff note
that alone fills it cannot start a loop of handoffs. Until a first run's result names the model's window, the
percentage uses `contextWindow`. A completed final report or park ends the segment normally. Settings in the panel and
`settings.json` accept positive whole numbers for the absolute limit.

1. Relay asks the old session for a Markdown note of about 2,000 tokens. A Claude session keeps the job’s normal tools, permissions and flags, so its prompt cache still matches: a live probe (CLI 2.1.332, haiku) wrote 142 cache tokens on this turn, against 24.5k with a narrower tool list. A PreToolUse hook (`--settings`) refuses every tool call before it runs, in any permission mode; the model sees the refusal and writes the note. A Codex note turn is read-only (`plan`, no writable sandbox), since Codex has no such hook. If a tool call ran anyway (not refused), Relay discards the note and builds a fallback.
2. Relay saves the bounded note to `~/.relay/.relay-handoff/<project>/<thread>-<n>.md`. The note indexes files, commands and exit codes, run ids, decisions, open items and transcripts. Relay drops whole narrative sections to fit; the whole note is then kept next to the task file, and the index links to it. An unusually large recovery index is also available in full on disk.
3. The fresh session receives the note, up to 3,000 characters of the original task, and a readable path to the full task and dispatcher background. A wake includes its scheduled check. The project ledger is omitted.

**Reactive handoff.** A call that fails with the context-limit error (`Prompt is too long`, also
`prompt is too long: N tokens > M maximum` and `input is too long for requested model`, the wordings the 2.1.32x CLI
checks for; `Context limit reached`, `exceeds the context window`, …; not provoked live, so the exact result text of a
real overflow is unverified) is handed off the same way and the task is sent again to the new session (once per
call). If the full session cannot write a note, Relay builds one from what it kept: the task, the thread's last
recorded result, its ledger entries, the job's latest report, the files and commands of the failed run and its last
messages.

**What is kept and shown.** The thread record (and the job record) keeps `handoffs` (how many) and `sessions`: the
chain of earlier session ids with the account, time, reason (`proactive` / `reactive`), the context size, the note
file and who wrote it (`worker` / `relay`). The report header says `handed off (n)` with a line per handoff;
`relay_poll` shows `handed off (n)` and `context NN%`; `relay_status` shows both per thread. Full poll detail also shows the job’s handoff count, top-level Claude work calls before each handoff, and note sizes in characters. Codex does not report individual model calls.

**Settings** (`~/.relay/settings.json`): `handoffAt` (a share of the window, 0 < x ≤ 1, default 0.7) and
`contextWindow` (tokens assumed when the stream does not report the window, default 200000).

Codex jobs get the reactive handoff (on Codex's context-window error); their stream reports no per-call context size,
so there is no proactive one.

## Sessions across accounts

Claude Code keeps a session under the sign-in folder it runs with (`CLAUDE_CONFIG_DIR`):
`<configDir>/projects/<project folder>/<session>.jsonl` holds the transcript, and `<session>/` holds `subagents/`,
`tool-results/` and so on. `claude --resume <id>` only looks in the resuming account's own `projects` folder, under
the folder named for the cwd. If the transcript is not there it fails with
`No conversation found with session ID: <id>`.

Most accounts' `projects` folder is a symlink to `~/.claude/projects` (`setup.prepareConfigDir`), so they share their
sessions. An account whose `projects` is a real folder of its own does not; typically that is an account which
signed in before Relay linked it. The pick moves threads between accounts more often since fill-first and the
per-worker caps, and that produced failed jobs with "No conversation found":

- most often, a session written through the shared folder was resumed on the account with its own folder;
- more rarely, a session of that account was resumed on a shared account.

Typical cases: a job's session hit the 5-hour limit and failed over mid-run to the account with its own folder, or a
job continued a thread from an account that had become limited.

**Now** (`core/sessions.js`, called by the engine before every run that resumes a session, including a failover
and a wake):

1. **Find the newest copy.** Relay looks in the projects folder of every Claude account it knows and in
   `~/.claude`, checking the cwd's folder first and then every project folder. The copy with the most content wins
   (transcripts are append-only), then the newest.
2. **Copy it to the target account.** The transcript is copied atomically (a temporary file, then rename), along with
   the files of the session folder. It goes under Claude Code's own folder name for the cwd, for both the cwd as given
   and its real path. Claude Code 2.1.32x names the folder like this: every non-alphanumeric becomes `-`, and a name
   longer than 200 characters is cut there and gets `-` plus the base-36 absolute value of its 32-bit string hash of
   the cwd. The copy is verified by size before the run.
3. **Shared folders need no copy.** When the target already has a copy as complete as the best one, nothing is
   copied. The run's text and the ledger say when a session was carried: `[relay] The session moved to <account>…`,
   and `carried` in the record and ledger.
4. **If the copy fails.** When a copy exists but cannot be copied, the run waits for an account that already has it,
   at most `RELAY_SESSION_WAIT_SEC` (20 min). Accounts that are limited for longer are not waited for past that time.
5. **If the session is gone.** The CLI is still tried, because it may know a place Relay does not. If it then says
   "No conversation found", Relay carries the session again and retries once. If there is still no copy anywhere, the
   thread is handed over to a new session (`reason: 'lost'`). Relay builds the note from the thread's reports and
   ledger, and the job carries on instead of failing: `[relay] Session handoff N: the thread's session could not be
   resumed on any account…`.

Isolated jobs' deny rules are Read rules for the worker's own tools. They do not stop Relay copying the session or
Claude Code loading it, and the session the job continues keeps its folder readable.

A `relay_run` / `relay_start` pinned to an account (`account`) now runs there even when its thread last ran
elsewhere. Before, the thread's stored account silently won over the pin.

## Which worker gets a job

The rules: every worker gets one job before any worker gets a second, two before any gets a third;
no worker runs more than **its maximum** at once (3 by default; one account may have its own, up to 6: `maxJobs`
below); and an account whose weekly quota is nearly used up, with its reset still
days away, takes fewer jobs than one with quota to spare that resets soon.

**Weekly pacing** is on by default for Claude and Codex workers. Switch it on or off beside **Takes jobs**
on the account card, or run `relay weekly-pacing <name> on|off`. The panel sends
`POST /api/accounts/weekly-pacing` with `{ "name": "<account>", "on": false }` to turn it off.
Relay saves the boolean `weeklyPacing` in `accounts.json` and treats a missing field as on.
The next scheduling pass applies the change to waiting jobs. Running jobs keep their slots.

With pacing off, a ready worker can use its full maximum even at 95% weekly usage or with no reading.
Provider limits still block the account until reset. Codex workers still share four slots across all accounts.
`relay_status` shows `weekly pacing off`. With pacing on, the card shows the reduced cap whenever it is
below the account's maximum. Relay calculates it at each pick from the latest weekly reading.

    daily spare = (100 − weekly % used) / max(days until the weekly reset, 0.25)

| Daily spare | Cap (jobs at once), for an account whose maximum is `max` |
|---|---|
| 10 %/day or more | `max` (3 by default) |
| 5 to < 10 %/day | `max` − 1, at least 1 (2 by default) |
| < 5 %/day | 1 |
| week at 95% used or more | 0: it takes a job (one) only when every other ready worker of its provider is at its own cap |
| usage unknown (no reading, or no reset time) | 2 |

A cap is never above the account's maximum: its own `maxJobs`, else `jobsPerWorker` in Settings (1, 2 or 3; a higher
value, or the old 0 = "no limit", counts as 3).

**One account's own maximum (`maxJobs`).** A worker account may run more (or fewer) jobs at once than the others: the
field `maxJobs` on its record in `~/.relay/accounts.json`, a whole number from 1 to 6. Without it (or with anything
else) the account uses `jobsPerWorker`. Set it:

- in the panel: Accounts › the worker's card › "Up to N jobs" (−/+, next to the tier);
- in a terminal: `relay max-jobs <name> <1-6>`, and `relay max-jobs <name> default` to use Settings again;
- through the panel's API: `POST /api/accounts/max-jobs` with `{ "name": "<account>", "maxJobs": 4 }` (`null` clears it).

Only accounts that take jobs have one (the leader only while "Leader takes jobs too" is on); any other value is
refused. The maximum is used everywhere the per-account limit applies: the quota cap above scales from it, a pinned
account (`account`) may run up to it whatever its quota cap, and the spread is unchanged (fewest jobs in total first,
so an account with maximum 4 takes its 4th job only when every other ready worker is at its own cap). `relay_status`
shows `max N at once (its own setting)` or `(Settings)` on every worker line, and `relay list` shows `up to N at
once`.
A reading taken before the weekly reset it names counts as a new week (0% used). Example: an
account at 86% resetting in 4.5 days has 3.1 %/day → cap 1; one at 81% resetting in 1.7 days has 11.2 %/day → cap 3.

**The order.** Among the workers that are ready (not limited, signed in, of the job's provider, not avoided by the
health check) and under their cap, the pick (`engine._pick`, `pickOrder`) takes:

1. the fewest jobs on the account **in total: running + parked**. Running: every live run file of every process (a
   job whose worker has exited and that only runs the project's `post_checks` counts 0). Parked: job records in state
   `parked` on that account. A parked job holds no slot (the cap above counts running jobs only), but it wakes on its
   account and spends that account's quota then, so an account with 1 running and 5 parked jobs gets a new job after
   one with 1 running and none parked;
2. at the same load, the lower tier (each worker's tier, 1 / 2 / 3, set on its card in the panel and stored as `tier`
   in `accounts.json`; 1 = most preferred and the default). With a, b at tier 1 and c at tier 2 the jobs go a, b, c,
   a, b, c: every worker still gets one job before any gets a second;
3. within that, an account whose 5-hour window is at 95% or more goes after the others;
4. the weekly window that resets soonest (unknown reset times after known ones);
5. the least recently used, then registry order.

**Pausing a worker.** Switch off “Takes jobs” (接任务) on its account card, or run
`node src/cli.js takes-jobs <name> off`. Running jobs finish there, including their later sends (a handoff
note, a write phase, a retry), even when every account is paused. New jobs and wakes use another
account of the same provider. If every account is paused, background jobs wait in the worker queue.
Switch the account back on in the panel or with `node src/cli.js takes-jobs <name> on`.
The panel API accepts `POST /api/accounts/takes-jobs` with `{"name":"<account>","on":false}`
and the panel session cookie. Worker accounts accept jobs by default.

**Codex accounts: “Takes code jobs”.** A Codex card has a second switch, “Takes code jobs” (接写代码任务,
`acceptsWriteJobs` on its record, on by default). Off, the account takes no Codex job that may change files (one with
`scope` or `write_paths`); read-only Codex jobs (reviews, audits) still go to it, as long as “Takes jobs” is on. A job
that already runs there keeps it for its later sends. When every Codex account that takes jobs has code jobs switched
off, Codex write jobs wait in the queue: `relay_start` says `Queued: every Codex account has code jobs switched off`,
and `relay_poll` / `relay_status` show the same reason. Set it with `node src/cli.js takes-code-jobs <name> on|off` or
`POST /api/accounts/takes-code-jobs` with `{"name":"<account>","on":false}` (a Claude account is refused).
When every Codex account that takes code jobs is at its usage limit, `relay_start` still queues a Codex write job and
says so with the first reset time (`Queued: every Codex account that takes code jobs is at its usage limit (quota); the
first is back at …`); the job starts then.

**Deadlines.** `relay_start` and `relay_run` take `deadline_min` (minutes from the start, up to 10080) and
`on_deadline`: `"flag"` (default) or `"cancel"`. At the deadline Relay cancels the job (`"cancel"`; a parked job is
cancelled without waking) or only flags it and lets it run (`"flag"`). Either way `deadline passed` goes into the
`Needs action:` line until it is resolved with `relay_ack` (flags `["deadline passed"]`). A job that finishes before its
deadline raises nothing.

**The leader.** The leader account (the one this Claude window is signed in to) never takes jobs, unless the switch
"Leader takes jobs too" (`主账号也接任务`) on its card is on (`takesJobs: true` on its record in `accounts.json`). Then it
is picked like any worker, with its own tier and quota cap, and can be named as `account`. `relay_status` says which.

Before this order the weekly reset came first, so every job went to the account whose week reset soonest (up to its
3 slots) while the others idled.

**Exceptions.** The account a resumed thread runs on is used while it is ready and under its own cap; otherwise the job
goes to the next worker in the order above. A parked job's **wake** keeps its session's account only while that account
is ready, under its cap, and **not 2 or more jobs busier** (running + parked, the waking job itself not counted) than the
least loaded account the wake could use; otherwise the wake goes to the first account in the order above and its
Claude session is copied and verified there. A Codex wake stays on its original account while it takes jobs.
When that account is paused, the wake starts a fresh session on another Codex account using the parked report. An explicit `account` is used while it is ready
and runs fewer jobs than its own maximum (`maxJobs`, else `jobsPerWorker`), whatever its quota cap (the caller chose it); when it is full the job waits
for a slot there (its ticket names that account). An explicit account matches by name first, then email. A background job waits for a matching worker and `relay_run` returns the wait reason. An explicit model rejection names the account and model. Set `account_fallback: true` on the job or step to allow it to try another worker.
Codex workers follow the same rules among the Codex accounts.

`relay_status` shows, per ready worker, its running and parked jobs, its cap and place, e.g. `1 running, 0 parked ·
daily spare 11.2%/day → cap 3 (resets Thu 08:59 AM) · next in line (fewest jobs incl. parked; week resets Thu 08:59
AM)`, `#2 in line (more jobs than others incl. parked; …)`, `usage unknown → cap 2`,
`week 96% used → cap 0 (takes one only when every other worker is full)`, or `full: 1 of 1 jobs`. The panel's account
card shows `Working · 2/3 jobs · 5 parked` (`正在工作 · 2/3 个任务 · 挂起 5`), with the daily spare in its tooltip.

## Job priority

`priority: "high" | "normal" | "low"` on `relay_run` / `relay_start` (default `normal`), kept in the job record and
the run file, shown in `relay_poll`, `relay_status` and on the panel's job card.

Priority only matters when jobs wait for a free worker (Settings › Jobs per worker, every ready worker full). Then:

- A job takes a **ticket** in `~/.relay/pickq/` (its priority, provider, the accounts it accepts and since when it
  waits) once it holds its folder and before its folder snapshot (`engine.enqueue`), so its place counts from then: a
  snapshot of a large folder can take minutes on a busy computer (several woken jobs at once), and a job that started
  later cannot take the free slot meanwhile. The ticket is refreshed every 5 s (`RELAY_TICKET_BEAT_MS`) for as long as
  it exists, and also at every try.
- Every pick runs under the existing cross-process pick lock and first goes through the live tickets of the same
  provider that rank before it: higher priority first, then the one waiting longest. Each of them is given, in turn,
  the slot the normal worker order (above, with each worker's cap) would give it among the accounts it accepts (a
  pinned job: its account), counting the load it adds; the
  pick may only use the slots left after that, and orders them with that load. So a lower-priority or later job never
  takes a slot that a higher-priority or earlier waiting job is entitled to, whichever process happens to try first;
  the entitled job takes it at its next try.
- A ticket is removed when its job gets a worker, stops or fails; one whose process died or that was not refreshed for
  30 s is ignored and removed.
- **Every account limited.** A background job (`relay_start`, a wake, the panel) then waits, with its ticket kept, and
  looks again every 15 s (`RELAY_LIMIT_RECHECK_MS`) at the accounts' limits as Relay knows them then (a usage reading,
  every few minutes, clears a limit that is over early or moves one). It starts on whichever account it may use is
  back first; the time it shows is the earliest real reset and follows it when it moves. It never fails with
  NO_WORKER_AVAILABLE; only `relay_run`, which blocks its window, still reports that after `RELAY_MAX_WAIT` (120 s).
- A job that waits (for a slot, a reset, or the accounts that hold its session) names no account in its run file, so
  neither the pick nor the panel counts it on the account it ran on before. Job views show it as `no worker yet (last
  ran on …)`, never as queued on that account.
- While waiting, the job's progress line says its place: `Waiting for a free worker … #2 in line (priority normal).`
- **A busy pick lock never fails a waiting job.** With many jobs waiting on a busy computer, the lock may be taken
  when a job tries. A job tries for 5 s at a time (`RELAY_PICK_LOCK_TRY_MS`), so its process stays responsive. If the
  lock is still busy, the job refreshes its ticket without the lock (it keeps its place) and tries again after a short
  random pause. Its progress line says so at most once a minute. Only another error in a pick fails the job.
- Only the re-check and the reservation happen under the lock: the registry, the live runs and the tickets. The usage
  readings and the parked jobs per account (from the job records) are read before it.
- A pick that waited for the lock or held it for 2 s or more is kept in the job record as `pickLock`: counts, the
  longest wait and hold, and the last ten such picks. Quick picks leave nothing.
- A parked job keeps its priority when it wakes (it is in the job's request).

The ticket counts only free slots of the job's own provider; a job pinned to one account (or a Codex wake bound to its
account) is counted like any other job of its provider.
