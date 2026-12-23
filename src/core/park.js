'use strict';
// Park / wake: a worker that has launched long-running work (an experiment on a server, a long build) and checked it
// really runs can end its turn with one final line
//     RELAY_PARK: <minutes> | <what to check on wake>
// The job is then "parked": nothing runs, no account is held, and at the given time the same session is resumed with
// a scheduled-check prompt. Optional segments after the check name the runs it watches and a read-only status command
// (a watch probe, core/probe.js) the runner runs without any model call, waking the job as soon as its output changes:
//     RELAY_PARK: <minutes> | <what to check on wake> | runs: <id> <id> | watch: <read-only status command> This module only reads that line and words the prompts; the job runner (src/job-runner.js)
// and core/jobs.js do the parking itself.

const MIN_MINUTES = 5;
const MAX_MINUTES = 1440;
const maxWakes = () => Number(process.env.RELAY_MAX_WAKES || 48); // tests lower it
// How long a parked job waits before trying again when, at wake time, every worker is busy or limited.
const RETRY_MINUTES = 5;
// One "minute" of a park, in ms (tests shorten it so a 5-minute park takes a moment).
const minuteMs = () => Number(process.env.RELAY_PARK_MINUTE_MS || 60000);

// The worker-side protocol, as written into every worker prompt (all providers).
const TIMER_ONLY = 'For a timed wake, end your report with RELAY_PARK: <minutes> | <what to check>. Watch commands are disabled because Windows cannot enforce this job’s file restrictions on a probe.';
const probeGuard = require('./probe').sandboxed()
  ? 'Relay refuses such commands, and runs it in a sandbox where files and databases are read-only'
  : 'Relay filters commands but has no filesystem sandbox for probes';
const INSTRUCTIONS = [
  '- Long-running work (an experiment or training run on a server, a long build or download): you do not have to sit and watch it.',
  '  Once you have launched it AND verified it is actually running, and nothing else useful remains until it finishes, you may park this job:',
  '  first write in your report what you launched, where its logs and results are, and exactly how to check its status;',
  '  then end your reply with this one final line and nothing after it:',
  '  RELAY_PARK: <minutes> | <what to check on wake> | runs: <run ids> | watch: <status command>',
  `  <minutes> is your estimate of the time until the work is done or worth checking (${MIN_MINUTES} to ${MAX_MINUTES}). Relay frees your account meanwhile and resumes this same session at that time with a scheduled check.`,
  '  When you watch runs or jobs, add `runs:` (their ids, space-separated) and `watch:` with ONE cheap, read-only shell command that prints their status (e.g. a scheduler or run-status query; JSON with a state field per run is best). Relay runs it every few minutes WITHOUT waking you and resumes you as soon as a run starts or ends or its output changes; your minutes then only set a long fallback timer. `watch: project` uses this project\'s own status probe (when it has one; `runs:` fills in its run ids). The command must not write, delete, submit or cancel anything (' + probeGuard + '), and must exit 0 whenever it could read the status: a non-zero exit counts as a failed probe. Leave both out when there is nothing to watch.',
  '  Never park while work you could still do is pending, and never park without having verified the launched work is running.',
].join('\n');

// Added to the worker prompt (new jobs and wakes) in a project with a watch_probe (.relay/project.json).
const PROJECT_WATCH = '  This project has its own status probe. When you park to watch runs, end with: RELAY_PARK: <minutes> | <what to check> | runs: <run ids> | watch: project. Give the run ids the project uses (as in its run records), not scheduler job ids. Do not write your own ssh / qstat / grep watch command: Relay runs the project\'s probe for those run ids and reads its per-run states.';

// manual: the user asked for a progress check now (the panel's "Check progress", or relay_wake), before the
// scheduled time; the report then starts with one "Progress:" line Relay shows in a notification.
// why: what woke it ("run r1 ended (running → done)", "fallback timer"); probeOut: the watch probe's latest output;
// lockFree: the check starts without the folder lock and with read-only permissions (RELAY_NEED_WRITE asks for both).
// watchProject: the project has a watch_probe; probeSwitch: Relay replaced the worker's own watch command with it;
// allowCmds: commands the check may run although it is read-only (the project's probe for its run ids).
// probeFail: why the worker's own watch command failed as a probe (core/probe.js steerLine), so it can fix its watch:.
const wakePrompt = (n, { timerOnly = false, manual = false, why = '', probeOut = '', lockFree = false, scopeHeld = false, watchProject = false, probeSwitch = null, probeFail = '', allowCmds = [] } = {}) => [
  manual
    ? `Progress check requested by the user now (wake ${n} of the job), before the scheduled time. Check the status of what you launched.\nStart your reply with one line "Progress: <one or two sentences: where it stands, what is done, what is left>": Relay shows that line in a notification.`
    : `Scheduled check (wake ${n} of the job). Check the status of what you launched.`,
  ...(scopeHeld ? ['Relay holds the scope lock for this check. You have the original job’s write permissions.'] : []),
  ...(lockFree ? [`This check starts read-only and without the folder lock, so it does not wait for other jobs: file edits are refused for now. If you need to change files (collect results, write the report files), end your reply with the single line ${NEED_WRITE} and nothing after it: Relay then waits for the folder and resumes you with write access.`] : []),
  ...(why && !manual ? [`Woken because: ${why}.`] : []),
  ...(probeSwitch ? [`Relay replaced your watch command (\`${probeSwitch.from}\`) with the project's probe (\`${probeSwitch.to}\`): ${probeSwitch.why}. When you park again, use \`| runs: <run ids> | watch: project\`.`] : []),
  ...(probeFail ? [probeFail] : []),
  ...(probeOut ? [probeOut] : []),
  ...(allowCmds.length ? [`To see live state you may run exactly: ${allowCmds.map((c) => `\`${c}\``).join(', ')} (and the project's health_checks); other commands may be refused in this read-only check.`] : []),
  'If it has finished: collect and verify the results and write the final report (ending with the relay-summary block, as before).',
  'If it will finish within about 15 minutes: stay and monitor until it finishes.',
  timerOnly ? TIMER_ONLY : watchProject
    ? 'Otherwise: report progress and park again with a new RELAY_PARK estimate, ending with `| runs: <run ids> | watch: project` while you still watch runs (no custom ssh / qstat watch command: the project has its own probe).'
    : 'Otherwise: report progress and park again with a new RELAY_PARK estimate (keep the runs: and watch: segments while you still watch runs).',
  timerOnly ? '' : `(Park line format, as the very last line: RELAY_PARK: <minutes> | <what to check on wake> | runs: <run ids> | watch: <read-only status command>; minutes ${MIN_MINUTES} to ${MAX_MINUTES}; runs and watch are optional.)`,
].join('\n');
// The prompt that resumes a lock-free check once Relay holds the folder lock for it.
const WRITE_GRANTED = 'Relay now holds the folder lock for this job, and you have write access. Continue: make the changes you need, then finish with the final report (ending with the relay-summary block) or park again as before.';
// The last line a lock-free wake check ends with when it needs to change files (see wakePrompt).
const NEED_WRITE = 'RELAY_NEED_WRITE';
const needsWrite = (report) => {
  const lines = String(report || '').replace(/(?:^|\n)[ \t]*```relay-(?:summary|task-update)[ \t]*\r?\n[\s\S]*?^\s*```[ \t]*\r?$/gm, '').split('\n').map((l) => l.trim()).filter(Boolean);
  return /^[\s>*_`]*RELAY_NEED_WRITE[\s*_`.]*$/.test(lines[lines.length - 1] || '');
};

// Reads the last non-empty line of a worker's final report.
//   null                                   no park line: the job ends as usual
//   { park: { minutes, asked, check, line } }  a valid park (minutes clamped to [5, 1440]; `asked` = as written)
//   { malformed: line }                    a line that tries to park but cannot be read: ignored, the job ends
const LOOSE = /^[\s>*_`]*RELAY[_ ]PARK\b/i;
const STRICT = /^[\s>*_`]*RELAY_PARK:\s*(\d+(?:\.\d+)?)\s*(?:min(?:utes?)?)?\s*\|\s*(.*?)[\s*_`]*$/;
function parseParkLine(report) {
  const lines = String(report || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1] || '';
  if (!LOOSE.test(last)) return null;
  const m = STRICT.exec(last);
  if (!m) return { malformed: last };
  const asked = Number(m[1]);
  // optional segments: "| runs: <ids>" and "| watch: <command>" (the command is everything after "watch:", pipes too)
  let rest = m[2];
  let watch = null;
  let runs = [];
  const w = /\|\s*watch\s*:\s*/i.exec(rest);
  if (w) { watch = rest.slice(w.index + w[0].length).trim().replace(/^`+|`+$/g, '').trim(); rest = rest.slice(0, w.index); }
  const r = /\|\s*runs?\s*:\s*([^|]*)/i.exec(rest);
  if (r) { runs = r[1].split(/[\s,]+/).map((x) => x.replace(/^`|`$/g, '')).filter(Boolean).slice(0, 50); rest = rest.slice(0, r.index) + rest.slice(r.index + r[0].length); }
  const check = rest.trim().replace(/\|\s*$/, '').trim();
  if (!Number.isFinite(asked) || asked <= 0 || !check) return { malformed: last };
  if (w && !watch) return { malformed: last };
  const minutes = Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, Math.round(asked)));
  return { park: { minutes, asked, check: check.slice(0, 500), line: last, ...(watch ? { watch: watch.slice(0, 2000) } : {}), ...(runs.length ? { runs } : {}) } };
}

// The report without its park line (what the leader reads as "the latest report").
function stripParkLine(report) {
  const lines = String(report || '').replace(/\s+$/, '').split('\n');
  if (lines.length && LOOSE.test(lines[lines.length - 1].trim())) lines.pop();
  return lines.join('\n').replace(/\s+$/, '');
}

const localTime = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

module.exports = { TIMER_ONLY, PROJECT_WATCH, NEED_WRITE, WRITE_GRANTED, needsWrite, parseParkLine, stripParkLine, wakePrompt, INSTRUCTIONS, MIN_MINUTES, MAX_MINUTES, RETRY_MINUTES, maxWakes, minuteMs, localTime };
