# Park / wake, pick order, several jobs per worker

## Park / wake (long-running work)

**Worker side.** Every worker prompt (new, follow-up, all providers) carries the protocol (`core/park.js` `INSTRUCTIONS`).
Once a worker has launched long-running work and verified that it runs, with nothing useful left until it finishes,
it may end its reply with this as the very last line:

```
RELAY_PARK: <minutes> | <what to check on wake>
RELAY_PARK: <minutes> | <what to check on wake> | runs: <run ids> | watch: <read-only status command>
```

Before that line, its report must say what it launched, where the logs and results are, and how to check the status.
The optional `runs:` and `watch:` segments turn on a [watch probe](#watch-probes-waking-on-a-change): Relay runs the
status command itself, without the model, and wakes the job as soon as what it reports changes.

**Parsing.** Only the last non-empty line counts (`parseParkLine`).
- Minutes are rounded and clamped to [5, 1440].
- `| runs: a b c` lists the watched run ids (space or comma separated). `| watch: <command>` must come last: everything
  after `watch:` is the command, pipes included. `watch: project` uses the project's `watch_probe`; `watch: none` turns
  it off. An empty `watch:` makes the line malformed.
- A line that starts like `RELAY_PARK` but cannot be read is ignored. The job then ends normally, and its report says the line was ignored.
- A park without a known session id cannot be woken, so that job also ends normally.

**Relay side.** `runWorker` returns `park: { minutes, check, wakeAt }`. The leader-facing text drops the park line
and adds a `PARKED: … woken in N min (time) to check: …` line. The ledger gets one entry per segment, and parked
entries start with `PARKED until …`.

The detached runner (`src/job-runner.js`) loops as follows:

1. On a park, the record becomes `state: parked` with `wakeAt`, `parkCheck`, `parkedAt`, `sessionId` and `account`.
   The wake time comes from the [park plan](#the-park-plan) (`parkMinutes`, `parkAsked`, `parkNote`), not always the
   worker's minutes. The segment's report goes into `history`. The tray app gets a notification with the wake time.
2. Nothing runs and no run file exists, so the job counts as no load on any account.
3. The runner sleeps in 30 s steps against the wall clock, so a Mac that slept or a wake time that already passed
   wakes at once.
4. The sleeping runner does not wake the job itself. At the wake time it hands the job to a fresh runner process,
   which runs the code on disk now, and exits (see [A fresh process for every wake](#a-fresh-process-for-every-wake)).
5. At the wake, `wakes` goes up by one, and `runWorker({ ...request, wake: { sessionId, account, provider, n } })`
   normally resumes the same session with the scheduled-check prompt. A session above 80000 tokens whose last
   model call was more than `wakeFreshAfterMin` minutes ago starts fresh without calling the cold session.
   The default is 60 minutes, configurable as a positive whole number in the panel or `settings.json`.
   Its first prompt includes the original task, previous report and structured summary, park plan, latest
   probe output, wake reason and transcript locations. The wake log records `sessionMode` and `contextTokens`.
   The normal context handoff threshold also applies to warm sessions. The account it ran on is preferred while it is under its
   cap and not 2 or more jobs (running + parked) busier than the least loaded account the wake could use; otherwise the
   normal pick runs at once (it never waits for its own account while that one is limited or full; fewest jobs
   including parked ones first; see [Which worker gets a
   job](handoff-and-priority.md#which-worker-gets-a-job)), with `jobsPerWorker` and BUSY waiting as usual. A Claude session is carried to the account that runs the
   check (see [Sessions across accounts](handoff-and-priority.md#sessions-across-accounts)). Codex sessions cannot
   move, so a Codex wake is limited to its own account.
6. If every worker is busy at a wake, the check waits for a free slot in the queue (wakes go first, below). If every
   worker is limited, it waits for the first account back and starts there (see [Waiting for a worker or a
   folder](#waiting-for-a-worker-or-a-folder)). Only a read-only check that can move to another provider reports the
   limit instead and parks again, for 5 minutes or until the first limit resets, whichever is sooner, unless it moves
   (below). Such a retry does not count as a wake.
7. After 48 wakes (`RELAY_MAX_WAKES`), one more park ends the job as `failed`, with code `too_many_wakes`.

### Watch probes: waking on a change

A park's minutes are a guess. In practice wakes come on time, but the guess costs time both ways: a run that ended is
found only at the next wake (often tens of minutes later, hours for jobs that waited in a cluster queue), and many wakes
that watch runs find nothing new. A watch probe replaces the guess with the event.

**Which probe.** At each park (`jobs.parkedRecord` → `core/probe.js` `resolve`):
- the worker's own `watch: <command>`, with `{run_ids}` / `{run_ids_csv}` filled in when it uses them;
- else the project's [`watch_probe`](project-config.md#watch_probe) (`.relay/project.json`), with the run ids from
  the park line's `runs:` and the worker's relay-summary `run_ids`. A `watch_probe` whose command uses `{run_ids}` is
  only used when there are run ids;
- else none: the timer alone wakes the job, as before.

**Projects with a probe.** When the project has a `watch_probe`, the worker prompt and every wake prompt say plainly
how to park while watching runs: `RELAY_PARK: <minutes> | <check> | runs: <run ids> | watch: project`, with the run
ids the project uses, and no custom ssh / qstat / grep command. If a worker writes its own command anyway and its
first 2 readings hold no run states (only its exit code could wake the job), the runner switches to the project's
probe for the park's run ids (from `runs:`, the relay-summary `run_ids`, or the project's `run_id_pattern` applied to
the report). The record keeps `probeSwitch: { at, from, to, why }`, the park note and `probeLog` say so (`switched to
the project probe`), and the next wake prompt tells the worker. If no run id can be found, the custom command stays
and the job gets the Needs action item below.

**No run ids.** A park with `watch: project` whose project probe needs `{run_ids}` and finds none anywhere is not
probed with an empty list: it parks on the timer, its park note says why, and it shows the Needs action item
`parked without run ids — probe cannot watch` (`relay_ack` resolves it; it leaves when the job parks with ids).

**What may run.** A probe only reads. A command is refused (and the job parks on the timer, saying why in its
`parkNote`) when it holds output redirection (`>`, `>>`; `2>&1` and `>/dev/null` are fine), a command that changes
files (`rm`, `mv`, `cp`, `touch`, `tee`, `sed -i`, ...), a git command that changes the repository, a scheduler
command that submits or cancels (`qsub`, `qdel`, `sbatch`, `scancel`, ...), an HTTP request that sends data, a
package, build or container command, `eval` / `exec` / `source`, or a background `&` (`probe.refusal`). On macOS
the probe also runs under `sandbox-exec` with a profile that denies every write inside the project and inside
Relay's home (the project's `watch_probe.write_paths` excepted), so a command that slips past the patterns still
cannot write there. It runs in the job's folder with `/bin/sh -c`, `RELAY_PROBE=1` and `RELAY_RUN_IDS` set, a timeout
(60 s; a project may set up to 300 s) and an output cap of 128 KB.

**The loop.** While the job sleeps, its runner runs the probe at once (the baseline) and then every interval (the
project's `interval_sec`, default 600 s; a worker's own command 300 s unless the project sets `interval_sec`; at
least 30 s). No model is called. Each run is compared with the previous one:

| Change | Example `why` |
|---|---|
| exit code (see Failures below: a non-zero exit is a failure, not a reading) | `probe exit code 1 → 0` (a `test -f done.flag` probe) |
| a run's state field (JSON `state` / `status` / `phase`, or the project's `state_fields`) | `run r1 started (queued → running)`, `run r1 ended (running → done)` |
| an end field appears (`ended_at`, `finished_at`, `exit_code`, ...) | `run x ended (weird → ended)` |
| a run appears or is no longer listed | `run 123.srv no longer listed (was Q)` |
| PBS `qstat` / `qstat -x` / `qstat -a` tables (a `Job id` header; the last one-letter column) | `run 4242.srv started (queued → running)` (Q/H/W/T/S queued, R/E/B running, F/X ended) |
| PBS `qstat -f` / `qstat -x -f` blocks (`Job Id:`, `job_state`, `Exit_status`) | `run 4242.srv ended (running → done)` (F with Exit_status 0 = done, else failed) |
| `exit_code` file listings (`grep -H . runs/*/exit_code` → `runs/r7/exit_code:0`) | `run r7 appeared (done)` (0 = done, else failed) |
| text output with run ids: the state word on each run's line (`queued`, `running`, `done`, ... and the scheduler codes `Q`, `R`, `PD`, `CD`, `F`) | `run 123.srv started (Q → R)` |
| text output without run ids: how often each state word occurs | `"done" count 1 → 2` |

Timestamps, progress counters and other fields do not count, so a probe that prints `updated_at` does not wake the
job every time. On a change the runner sets `wakeAt` to now with `wakeWhy` and `wakeTrigger: probe` (under the record's
lock, only while it still owns the parked record) and hands the job over at once, so it wakes within one interval of
the change (plus up to one 30 s step). The wake prompt says why it woke and carries the probe's latest output (up to
1.5 KB), so the worker often needs no extra call to see the state.

The wake prompt carries the latest reading as a per-run state table (`- r1: running`, `- r2: done (ended)`) with the
raw output's tail. A check that runs in "default" mode (a read-only job, or a lock-free wake check) may also run the
project's probe for the job's run ids itself, exactly as Relay runs it (an allowed `Bash(<command>)` rule, named in
the prompt), next to the project's `health_checks`.

**Records.** `probe` in the job record holds the command, its source, the interval, status (`active` / `failed`),
`count`, `failures`, the latest result (`last`: time, exit code, states, counts, output tail) and `queuedSince`.
`probeLog` keeps the last 50 runs: `{ at, exit, ms, hash, out (output hash), decision, why?, failed?, kind? }` with
decision `baseline`, `unchanged`, `wake`, `failed`, `connection failed: retry in N min`, `switched to the project probe`
or `gave up: the timer wakes the job`. `probe.lastFail` holds the latest failure (`kind`, `exit`, `line`, `reason`)
until a reading works; `probe.transient` counts connection failures in a row. The runner log has one `probe:` line
per run.

**Failures.** Only a run that exits 0 is a reading. Every other outcome is a failure, whatever the command printed:
a command that fails the same way every time (a status tool that tries to write its ledger inside the read-only
sandbox, a missing script) is not "no change", it is a probe that sees nothing. `probe.failureOf` sorts failures in two
kinds:

| Kind | What counts | What happens |
|---|---|---|
| connection (`transient`) | ssh exit 255; output with `Connection timed out`, `banner exchange`, `kex_exchange_identification`, `Connection refused/reset/closed`, `Could not resolve hostname`, `Network is unreachable`, `No route to host`, ...; a run that timed out | Retried with backoff: 1 min, 2, 4, ... at most max(interval, 15 min). It does not count toward the limit below. Only when it lasts over 30 minutes of awake time (time the Mac slept does not count, from `sleepGaps`) and at least 3 tries is the probe blind. It keeps retrying at the longest backoff, and the first reading that works ends the blind state. |
| command (`command`) | exit 127 / 126, any other non-zero exit (same output or not), a read-only or permission error (`read-only`, `Operation not permitted`, `Permission denied`), the output cap, a refused command | After 3 in a row (`FAIL_LIMIT`) the probe is blind. |

When the probe is blind:
- **A worker's own `watch:` command, in a project with a `watch_probe`:** Relay switches to the project's probe for the
  park's run ids, as it does for a command that reads no run states (below). `probeSwitch.why` names the failure
  (`the watch command failed 3 times in a row (exit 1: sqlite3.OperationalError: attempt to write a readonly database)`),
  and the next wake's `wakeLog` entry keeps `probeSwitch`.
- **Otherwise** (no project probe, or the project's own probe is failing): the wake time goes back to the timer the
  worker's own estimate gives (`probe.timerAt`, or now if that has passed). A command error stops the probe
  (`status: failed`, `stopWhy`). The record gets `probeBlind: { since, kind, reason, cmd, source, parkedAt }`.
  `relay_poll` shows `Probe blind: <reason>` and `relay_status` shows `probe blind: <reason>` for the job. The wake's
  `why` is `timer (the watch probe stopped: …)` or `timer (the watch probe is blind: …)`, and its `wakeLog` entry
  keeps `probeBlind`.
- **Needs action only when it lasts.** A probe blind for over 2 hours puts `probe blind for over 2 h` in Needs action
  (`relay_ack` resolves it). The 2 hours carry over from park to park while the worker keeps parking with the same
  failing command.

Two exit-code changes still wake the job, as they did when exit codes were readings: a command that read exit 0 and
then fails (`probe exit code 0 → 153 (the watch command now fails: …)`, e.g. `qstat` on a job that has left the
queue), and a command that failed before any reading in this park and then exits 0 (`probe exit code 1 → 0`, a
`test -f done.flag` probe). Write watch commands that exit 0 whenever they could read the status.

**Telling the worker.** When a worker's own command failed as a command (not a connection problem), the next wake
prompt says so: "Your watch command (…) failed in the read-only probe sandbox: <the error line>; use `watch: project`
or a read-only command." (only "a read-only command" in a project without a `watch_probe`). The line is the first
output line that names an error, else the last one.

**Projects without a probe.** A project without `.relay/project.json` has no `watch_probe`, so nothing can take over a
blind worker command: the timer wakes the job. Relay never creates that file itself. To add one, see
[project-config.md › Adding a watch probe to a project](project-config.md#adding-a-watch-probe-to-a-project).

**Why every wake happened.** Every `wakeLog` entry has `trigger` (`probe`, `timer`, `manual`) and `why`: the probe's
change, `fallback timer (the watch probe saw no change)`, `timer`, the stopped probe, or `manual progress check`. A
"no free worker" retry keeps the original reason.

### The park plan

`core/probe.js` `planMinutes` turns the worker's minutes into the real wake time, in this order:

1. **Short parks stay under the cache window.** A park of 56 to 60 minutes is cut to 55, so the session's prompt cache
   is still warm at the wake (a wake after more than 60 minutes rewrites nearly the whole context into the cache).
2. **With a probe, the minutes are a fallback.** Over 60 minutes they are multiplied by 3 (`watch_probe.fallback_factor`,
   1 to 10). At 60 minutes or less they stay as they are.
3. **Wakes without progress back off.** From the 2nd wake in a row without progress the time is multiplied by 1.5 per
   wake (×1.5, ×2.25, ×3.4, ...). A wake counts as without progress when it parks again and: a probe watched the whole
   park and saw no change (a fallback-timer wake), or, without a probe, the segment changed no files. A probe-triggered
   wake is progress; a manual check counts neither way. The count is `noProgress` in the record and the history.
4. **At most 24 hours.**

Then, while the job sleeps:

5. **Queued runs wait at least the project's usual queue time.** When the baseline probe sees runs queued, the
   fallback becomes at least the q75 of the queue waits probes observed in this project in the last 7 days (with at
   least 3 of them). A queue wait is the time from the first probe that saw a run queued to the first that saw it
   running or ended (per project, `<home>/projects/<project>/queue-waits.json`, last 500). Once the run starts, the
   probe wakes the job and the worker's next estimate (its run time) applies. `relay_status` and `relay_poll` show
   the stats: *queue waits seen by watch probes in the last 7 days: 12 runs, median 40 min, q75 95 min, longest 3 h*.

**Needs action.** At the 6th wake in a row without progress the job gets the item `6 wakes without progress`: it
heads `relay_poll`, `relay_wait` and `relay_status` like the other items (`relay_ack` resolves it), and the tray shows
a notification. The job keeps sleeping (with the grown timer); the item leaves once a wake makes progress.

The record keeps `parkNote`, one line on the plan (*woken by Thu 15:30 (360 min; the worker asked for 120): fallback
timer 3× the estimate; watching `bin/runs status 'r1' --json` (the project's watch_probe) every 10 min, no model
call.*), also added to the stored report and shown by `relay_poll` as *Park plan*.

### Wake checks that do not wait for the folder

A wake of a park declared with a probe is a status check first. When its job would take a folder or scope lock, it
starts at once, without the lock and with a read-only phase: Claude Code's "default" permission mode with every edit
tool denied (the project's `health_checks` allowed), as for a read-only job. The wake prompt says so. If the worker only
looks and parks again (the common case), it never waited for another job's folder. If it needs to change files, it
ends its reply with the single line `RELAY_NEED_WRITE`; Relay then waits for the folder as any job does and resumes
the same session (`park.WRITE_GRANTED`) with the job's normal permissions. If the folder stays busy for the whole wait
limit, the check ends without write access and its report says so.

**Wakes go first.** In the queue for a free worker, a wake goes before new jobs of the same priority (a higher
priority still wins; `engine.liveTickets` order).

**Another provider when every worker is limited.** At a wake where every worker of the job's provider is at its limit,
a read-only job (`read_only: true`: it changes nothing, so any worker can check) moves to a ready worker of another
provider: a new session there starts from a handoff note Relay builds from the job's reports (`sessions[].reason:
provider`), without the job's model. The job then continues on that provider. Every other job waits for the first
account of its own provider to come back (step 6).

### A fresh process for every wake

A runner is a long-lived Node process: a parked job's runner may sleep for hours, and a promotion
(`scripts/promote-dev.sh`) may change `src/` in the meantime. So every wake runs in a new process that loads the code
on disk at that time:

- **At the wake time** the sleeping runner calls `jobs.handOver`. Under the job record's lock, and only while the record
  is still `parked` and names this runner's pid, it starts a new detached `job-runner.js <id>` (the usual
  `spawnRunner`) and writes the new pid into the record before the lock is released. Then the old runner exits. The new
  runner claims the record (its own pid is already there), finds the wake time passed and wakes the job.
- **When the code changes while it sleeps.** The runner takes a hash of every file under `src/` when it starts
  (`jobs.codeHash`, stored as `runnerCode` in the record) and compares it at every sleep step (30 s). A change counts
  once the new hash is the same again a moment later (`RELAY_CODE_SETTLE_MS`, 1 s), so a promotion that is still
  writing files is not picked up half-way. Then it hands over the same way. The new runner just sleeps on until the
  wake time, and hands over once more then.
- **Who wakes.** A runner wakes a job itself only if it did not sleep for it (a runner started for a job whose wake time
  has passed: after a handover, a revive or a restart) and its code hash still matches the code on disk. The switch
  from `parked` to `queued` happens under the record's lock and only if the record still names this runner, so two
  runners never wake the same job. The record keeps `wokeOnCode` (the hash the wake ran on) and `handovers` (how many
  times a sleeping runner handed over).
- **No gap, no double.** At every moment the record names exactly one runner pid. A reviver (`reviveOne`, below) checks
  that pid under the same lock: during a handover it sees either the old runner or the new one, both alive, and starts
  nothing. If the new runner dies right away, the record names a dead pid, and the next reviver starts another runner.
- **Fallback.** If a new process cannot be started, the sleeping runner keeps the job and wakes it itself, on the code
  it loaded, as before.

Running (not parked) jobs still finish their current segment on the code they started with. When such a job parks, the
same process sleeps, and its next wake runs in a fresh process.

**Durability.** `jobs.reviveParked()` runs on every tool call (`tool-call.js`), at tray-app start, every minute in
the app, and 30 s after the Mac wakes from sleep (Electron's `powerMonitor` `resume`; `server.js`). Under the record's
lock it starts a new runner for a parked job when:
- its runner is gone. The pid must be alive, and on macOS/Linux its command line must be `job-runner.js <id>`, which
  catches a pid reused after a reboot.
- its runner is alive but stuck: the wake is more than 3 minutes overdue (`RELAY_OVERDUE_GRACE_MS`), and in those
  3 minutes the runner was not started, handed over or revived and the computer did not wake. The tray app notices a
  wake from `powerMonitor`, or from a minute tick that came more than 45 s late. Without that guard, a runner whose
  own timer is about to fire would be taken for a stuck one. The stuck runner is killed with SIGKILL. SIGTERM would
  cancel the job.

Each revive is recorded as `revives`, `revivedAt` and `lastRevive: { at, by, why, overdueMs }` (`by`: `tool call`,
`tray`, `tray (system wake)`), and logged in the job's log as `revived by …: …`. A new runner leaves at once if
another live runner owns the record. Parked jobs are never pruned.

### Wake timing, overdue wakes, keeping the Mac awake

- **Every wake is recorded.** It goes into `wakeLog` (and `lastWake`) in the job record, as `{ wake, wakeAt (when it
  was due), wokeAt, lateMs, runner, revived?, retryAt?, trigger, why, probe?, workerAt, waitMs, lockWaitMs, snapshotMs,
  workerWaitMs, lockFree?, needWrite?, writeLockWaitMs?, handoff?, switchedTo?, outcome }`. `waitMs` (woken → a worker
  took it) splits into `lockWaitMs` (the folder or scope lock; 0 for a lock-free check), `snapshotMs` (the git state
  and folder snapshot taken before the start) and `workerWaitMs` (asking for a worker until one took it).
  `writeLockWaitMs` is a lock-free check's wait for the folder after `RELAY_NEED_WRITE`. `handoff` lists the context
  handoffs this wake caused (`[{ reason, n }]`; the session chain's entries carry `wake` too). Every ledger entry of that
  segment carries the same timing as `wake: { n, wakeAt, wokeAt, lateMs, workerAt, waitMs }`. `workerAt` is when a
  worker account took the check: a check that waited for a free worker shows it in `waitMs`. A "no free worker"
  retry keeps the original due time (`wakeDueAt`), so its lateness counts from the time the park asked for.
  `relay_poll` shows `Last scheduled check (n): due …, woken … (on time | Xm late)`. The runner log line reads
  `waking: n … due <ISO>, late N s`.
- **Clock jumps.** The sleeping runner times each 30 s step. A step that took more than 60 s longer than asked
  (`RELAY_CLOCK_JUMP_MS`) means the computer slept (no timer runs then) or the clock moved. It is logged
  (`the computer slept or the clock jumped: N s passed with no timer running`) and kept in `sleepGaps`. The wake time
  is always compared against the wall clock, so after a sleep the job wakes on the runner's next step.
- **Overdue.** A parked job more than 3 minutes past its wake time is listed in the Needs action line as
  `wake overdue by N min`. That line heads `relay_poll`, `relay_wait` and `relay_status`, and no `relay_ack` is
  needed: the item leaves once the job wakes. `relay_status` and `relay_poll` also show `WAKE OVERDUE by …` on the
  job itself.
- **Keeping the Mac awake** (`settings.json`: `preventSleepForWakes`, default `false`; `preventSleepMinutes`, default
  10). With the setting on, a parked job's runner holds `caffeinate -i -s -w <runner pid> -t <until wake + 5 min>` from
  `preventSleepMinutes` before the wake. During the check itself it holds `caffeinate -i -s -w <pid>` until the check
  ends. It is recorded as `keepAwake` in the record and log, and `relay_poll` shows "Keeping the Mac awake…". The panel
  has a switch for it under Settings › Scheduled wakes (macOS), and shows a **WAKE OVERDUE** badge on an overdue parked
  job in its worker's card. `-i`
  stops idle sleep, `-s` stops system sleep on AC power, and `-w` ends it with the runner. **Closing the lid on battery
  still sleeps the Mac.** No process can prevent that, so such a wake runs at the next (dark) wake of the Mac.

**What the logs showed (before watch probes).** In the first days of use almost every logged wake ran within 0.2 s of its due time and
none needed a revive; there were no "no worker at wake" retries and no runner crashes. The one late wake was due while
the lid was closed (clamshell sleep) and ran a few minutes later, at the Mac's first DarkWake (`pmset -g log`).

**Tools.**
- `relay_wait` returns a park once as an event (`parkedAt > parkSeenAt`), by default. Use `include_parked: "first"` to hear only about the initial park of each job, or `false` to wait for completion. A wait accepts up to 1,800 seconds. With an MCP progress token, Relay sends a progress notification every five seconds while waiting.
- A new park defaults to `detail: "brief"` in `relay_wait`, `relay_poll` and `relay_run`. It shows the job id,
  wake time, park plan, probe and available worker summary. Reporting a park marks it as seen.
- With `detail: "full"`, `relay_poll` shows the number of checks, the park plan, the watch probe (command, interval,
  runs so far, latest result, failures), wakes without progress, the project's queue waits, and the latest report.
  The detailed view also shows why the last wake happened.
- `relay_status` lists each parked job with *watched by its probe (N probe runs: 1 queued)* and *K wakes in a row
  without progress*, and the queue waits of the project and of projects with a watched parked job.
- `relay_cancel` cancels a parked job. Without a live runner, it does so directly in the record.
- A `relay_run` whose worker parks returns at once with the park event. The job is then
  adopted as a background job (`jobs.adoptParked`).

## Pick order (`engine.pickOrder`)

These rules apply to accounts that are ready and have a free slot under their own cap
([handoff-and-priority.md](handoff-and-priority.md#which-worker-gets-a-job)). An explicit `account`, or the account
of a resumed session, still wins.

1. The account with the fewest Relay runs right now (a parked job holds no run: it counts 0).
2. At the same load, the lower **tier** (Accounts panel: 1, 2 or 3 per worker; 1 = most preferred, the default). With
   a and b at tier 1 and c at tier 2, jobs go a, b, c, a, b, c.
3. Within that, an account whose 5-hour window is at least 95% used goes last.
4. Next comes the weekly window (`usage.json` → `week.resetsAt`) that resets soonest. A reset time already in the past
   is moved forward in steps of 7 days. Unknown reset times go after known ones.
5. Then the least recently used account, then registry order.

`relay_status` shows the place in line and the reason, for example "next in line (fewest jobs; tier 1 before tier 2;
week resets Thu 09:00)", and each worker's tier at the end of its line. It also shows the running and parked jobs per
worker.

## Manual progress checks ("Check progress", `relay_wake`)

Every worker card in the panel has a **Check progress** button (`检查进度`); the leader window has the tool
`relay_wake` (`job_ids`, or `account` for every job parked on that worker; refused in worker sessions). Both call
`jobs.wakeNow`: under the record's lock, a parked job's `wakeAt` becomes now, its sleeping runner is replaced by a fresh
one (SIGKILL, as for a stuck runner: SIGTERM would cancel the job), and the request is kept as `manualWake` and as an
entry in `manualChecks` (`requested`). The fresh runner then wakes the job through the normal wake path (session
carried to the account that resumes it, the same wake prompt, asking first for one `Progress:` line). The wake's
`wakeLog` entry says `manual: true, kind: "manual check"`, who asked and the time it was scheduled for. When the check
ends, its `manualChecks` entry becomes `done` with the outcome (finished, parked again, failed) and a short report (the
worker's `Progress:` line, else the first plain paragraph); the tray app shows it as a notification, the worker card
lists it (a click opens the full report), and `relay_poll` with `detail: "full"` shows it above the report. A worker with no parked jobs
gets "has no parked jobs".

## Waiting for a worker or a folder

Background jobs (`relay_start`, parked jobs' wakes, jobs started from the panel's dispatch dialog) never give up with
BUSY: they wait for a free worker or their folder as long as it takes and show their place in line (`#2 in line for a
worker`, `#1 in line for its folder`). `settings.json` `backgroundMaxWaitMin` (panel: Settings › Jobs; default 0 = no
limit) bounds that wait. Only `relay_run`, which blocks its window, keeps the 30-minute limit.

With every worker at its usage limit, a background job waits too: it shows when the first account is back (`Waiting
for a worker: every worker is at its usage limit; it starts on the first one back (about …)`), looks again every 15 s
and starts on whichever account is back first. It never fails with NO_WORKER_AVAILABLE; `relay_run` still answers that
after 120 s (`RELAY_MAX_WAIT`).

A health check that could not run because the account was at its usage limit is no health problem: `relay_status`
says "not checked (the account was at its usage limit …)", the panel's card shows no health line for it, and the tray
runs it again within 2 minutes once the account is ready (it is due then, whatever the 6-hour rule says).

## Several jobs per worker

`jobsPerWorker` defaults to 3 for new installs. A settings file saved before the setting existed keeps 1
(`withLegacy`), and saved values are never changed.

Each job is its own session under the same `CLAUDE_CONFIG_DIR`. Run files are per run id.
- Shared files are now copied into worker config folders atomically.
- A usage refresh after a job is skipped when the account was read less than 60 s ago.

The panel's account cards show "Working · N jobs" with the job titles, and the parked jobs as
"Parked · wakes 15:30".

## Priority and context at a wake

- A wake keeps the job's `priority` (it is part of the job's request): when every worker is busy at the scheduled
  check, the woken job queues for a worker by that priority, before older jobs of lower priority.
- A parked job's record keeps how full its session's context was at the end of each segment. If it is at or above
  `handoffAt` (70% by default) when the job wakes, Relay first asks that session for a handoff note and runs the
  scheduled check in a new session that gets the note, the check prompt and the job's original task. See
  [handoff-and-priority.md](handoff-and-priority.md).

