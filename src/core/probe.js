'use strict';
// Watch probes for parked jobs (docs/park-wake.md#watch-probes): a cheap, read-only shell command the parked job's
// runner runs every few minutes WITHOUT any model call. When what it reports changes (a watched run starts or ends,
// a state field changes, its exit code changes) the job wakes at once; the worker's park estimate only sets a long
// fallback timer. This module holds everything about the probe except the runner's loop (src/job-runner.js):
//   - which probe a park uses (the worker's `watch:` command, or the project's `watch_probe`), and refusing commands
//     that could write or destroy anything;
//   - running it (plain subprocess in the job's folder, timeout, output cap, macOS sandbox that denies writes to the
//     project and to Relay's home);
//   - reading its output into a state signature and comparing two of them (what changed, and why that wakes);
//   - the park plan: when the job wakes (fallback x3, 55-minute cap for short parks, queue-aware minimum, backoff
//     after wakes without progress);
//   - per-project queue waits observed by probes (queued -> running), for the queue-aware minimum and relay_status.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnShell, killTree, filesOnly } = require('./shell');
const store = require('./store');
const fslock = require('./fslock');

const DEFAULT_INTERVAL_SEC = 600; // a project's watch_probe without interval_sec
const WORKER_INTERVAL_SEC = 300; // a worker's own `watch:` command (the project's interval_sec wins when set)
const MIN_INTERVAL_SEC = 30;
const MAX_INTERVAL_SEC = 3600;
const DEFAULT_TIMEOUT_SEC = 60;
const MAX_TIMEOUT_SEC = 300;
const OUTPUT_CAP = 128 * 1024; // stdout + stderr; more than that kills the probe and counts as a failure
const FAIL_LIMIT = 3; // consecutive command failures, then the project's probe takes over (or the timer alone wakes the job)
// Connection failures (ssh exit 255, "Connection timed out", "banner exchange"...) are not the command's fault: they
// retry with backoff (from 1 min, doubling, at most max(interval, 15 min)) and count as a blind probe only after
// TRANSIENT_LIMIT_MIN minutes of awake time (time the computer slept does not count) and FAIL_LIMIT tries.
const TRANSIENT_LIMIT_MIN = 30;
const RETRY_FIRST_SEC = 60;
const RETRY_CAP_SEC = 900;
// A park whose probe stays blind longer than this goes into Needs action (PROBE_BLIND_ITEM).
const BLIND_FLAG_MIN = 120;
const PROBE_BLIND_ITEM = 'probe blind for over 2 h';
const LOG_KEEP = 50; // probeLog entries kept in the job record
const FALLBACK_FACTOR = 3; // with a probe, the worker's estimate x3 is only the fallback
const MAX_PARK_MIN = 1440;
const CACHE_WINDOW_MIN = 60; // a park at or under this keeps the prompt cache warm only if it wakes before it expires
const CACHE_CAP_MIN = 55;
const BACKOFF_FROM = 2; // consecutive wakes without progress before the fallback grows
const BACKOFF_STEP = 1.5;
const NO_PROGRESS_FLAG = 6;
const NO_PROGRESS_ITEM = `${NO_PROGRESS_FLAG} wakes without progress`;
const NO_IDS_ITEM = 'parked without run ids — probe cannot watch';
// The output readers' version: a reading kept by other readers is never compared with a new one (a promotion that
// reads more states from the same output must not look like a change); the first reading after it is a new baseline.
const PARSER = 2;
const SWITCH_AFTER = 2; // readings of a worker's own command without run states before the project's probe takes over
const QUEUE_KEEP_MS = 7 * 86400e3;
const QUEUE_MIN_SAMPLES = 3;

// Seconds of a probe interval in ms: tests shorten park minutes (RELAY_PARK_MINUTE_MS) and probe seconds
// shrink by the same factor, so a 10-minute interval stays 10 "minutes".
const scale = () => Number(process.env.RELAY_PARK_MINUTE_MS || 60000) / 60000;
const secMs = (sec) => Math.max(10, Math.round(sec * 1000 * scale()));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const clip = (s, n) => { const t = String(s == null ? '' : s); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const shortHash = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 10);

// ---- refusing commands that could write ----
// A probe only looks. These patterns name commands or shell forms that write, delete, send or start something; the
// whole command line is checked (pipes, `;`, `&&`, `$(...)` included). Redirection to /dev/null and 2>&1 are fine.
const REFUSE = [
  [/\b(rm|rmdir|mv|cp|dd|ln|touch|mkdir|mkfifo|mknod|truncate|shred|install|chmod|chown|chgrp|chflags|xattr|tee)\b/, 'a command that changes files'],
  [/\b(sudo|su|doas|kill|killall|pkill|shutdown|reboot|halt|launchctl|crontab|nohup|disown|setsid|osascript)\b/, 'a command that changes the system or starts processes'],
  [/\b(sed|perl|ruby)\b[^|;&]*\s-[a-zA-Z]*i/, 'in-place editing (sed -i, perl -i)'],
  [/\bgit\s+(push|commit|reset|checkout|switch|clean|rebase|merge|pull|fetch|stash|tag|branch\s+-[dDmM]|rm|mv|add|restore|apply|am|cherry-pick|revert|gc|prune|worktree|submodule|config|update-ref|init|clone)\b/, 'a git command that changes the repository'],
  [/\b(qsub|qdel|qalter|qhold|qrls|qrerun|sbatch|scancel|srun|salloc|bsub|bkill)\b|\bscontrol\s+(update|hold|release|requeue|suspend|resume|cancel|create|delete)\b/, 'a scheduler command that submits or changes jobs'],
  [/\b(curl|wget|http|https)\b[^|;&]*(\s-(X|d|F|T)\b|--data|--upload|--form|--post|-X\s*(POST|PUT|PATCH|DELETE)|--method)/i, 'an HTTP request that sends data'],
  [/\b(npm|npx|pnpm|yarn|pip|pip3|uv|conda|brew|apt|apt-get|gem|cargo|go)\s+(install|uninstall|add|remove|update|upgrade|run|exec|build|publish|get)\b/, 'a package or build command'],
  [/\b(docker|podman|kubectl)\s+(run|rm|rmi|kill|stop|start|exec|create|build|push|pull|apply|delete|restart)\b/, 'a container command that changes something'],
  [/\b(mkfs|diskutil|fdisk|parted|mount|umount|format)\b/, 'a disk command'],
  [/(^|[;&|]\s*)\s*(eval|exec|source|\.)\s/, 'eval / exec / source runs other code'],
  [/(?<![>&])&(?![&>])/, 'a background job (&)'],
];
// '' = fine; else why it is refused.
function refusal(cmd) {
  const c = String(cmd || '').trim();
  if (!c) return 'empty command';
  if (c.length > 2000) return 'longer than 2000 characters';
  if (/[\n\r]/.test(c)) return 'more than one line';
  // redirection: quoted text (a jq filter's ">") and the harmless forms (to /dev/null, 2>&1) do not count
  const bare = c.replace(/'[^']*'/g, "''").replace(/"(?:[^"\\$`]|\\.)*"/g, '""')
    .replace(/(\d*|&)>>?\s*\/dev\/null\b/g, ' ').replace(/\d*>&\d/g, ' ');
  if (/>/.test(bare)) return 'output redirection (>, >>) writes a file';
  for (const [re, why] of REFUSE) if (re.test(c)) return why;
  return '';
}

// ---- which probe a park uses ----
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const cleanIds = (ids) => [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x == null ? '' : x).trim()).filter((x) => /^[A-Za-z0-9._:@/+-]{1,120}$/.test(x)))].slice(0, 50);
// The project's watch_probe (project.json), checked: { cmd, intervalSec, timeoutSec, fallbackFactor, stateFields, writePaths } or { error }.
function cleanProjectProbe(raw) {
  if (raw == null || raw === '') return { probe: null };
  const p = typeof raw === 'string' ? { cmd: raw } : raw;
  if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.cmd !== 'string' || !p.cmd.trim()) return { error: 'watch_probe needs a "cmd" (a read-only shell command), e.g. { "cmd": "bin/runs status {run_ids} --json", "interval_sec": 600 }.' };
  const why = refusal(p.cmd.replace(/\{run_ids(_csv)?\}/g, 'x'));
  if (why) return { error: `watch_probe.cmd is refused: ${why}. A watch probe only reads.` };
  const num = (v, d, lo, hi, name) => {
    if (v == null || v === '') return { v: d };
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? { v: clamp(n, lo, hi) } : { error: `watch_probe.${name} must be a positive number.` };
  };
  const iv = num(p.interval_sec, DEFAULT_INTERVAL_SEC, MIN_INTERVAL_SEC, MAX_INTERVAL_SEC, 'interval_sec');
  const to = num(p.timeout_sec, DEFAULT_TIMEOUT_SEC, 1, MAX_TIMEOUT_SEC, 'timeout_sec');
  const ff = num(p.fallback_factor, FALLBACK_FACTOR, 1, 10, 'fallback_factor');
  for (const x of [iv, to, ff]) if (x.error) return { error: x.error };
  const fields = p.state_fields == null ? null : Array.isArray(p.state_fields) && p.state_fields.every((f) => typeof f === 'string' && f.trim()) ? p.state_fields.map((f) => f.trim()) : 'bad';
  if (fields === 'bad') return { error: 'watch_probe.state_fields must be a list of field names (strings).' };
  const wp = p.write_paths == null ? [] : Array.isArray(p.write_paths) && p.write_paths.every((w) => typeof w === 'string' && w.trim() && !path.isAbsolute(w) && !w.split(/[\\/]/).includes('..')) ? p.write_paths.map((w) => w.trim()) : 'bad';
  if (wp === 'bad') return { error: 'watch_probe.write_paths must be a list of paths relative to the project root (no "..").' };
  let pat = null;
  if (p.run_id_pattern != null && p.run_id_pattern !== '') {
    if (typeof p.run_id_pattern !== 'string') return { error: 'watch_probe.run_id_pattern must be a regular expression (a string).' };
    try { new RegExp(p.run_id_pattern); } catch (e) { return { error: `watch_probe.run_id_pattern is not a valid regular expression: ${e.message}` }; }
    pat = p.run_id_pattern;
  }
  return { probe: { runIdPattern: pat, cmd: p.cmd.trim(), intervalSec: iv.v, timeoutSec: to.v, fallbackFactor: ff.v, stateFields: fields, writePaths: wp, intervalSet: p.interval_sec != null } };
}
// The probe a park uses, or { off, why } (no probe: the timer alone). park: parseParkLine's park; config: the
// project's config (core/project.js, with watchProbe); summaryRunIds: the worker's relay-summary run_ids.
function resolve({ park, config, summaryRunIds = [], job }, windows = process.platform === 'win32') {
  if (filesOnly(job, windows)) return { off: true, refused: true, why: 'Windows cannot enforce the job’s file restrictions on a watch probe. Using the timer only' };
  const pp = (config && config.watchProbe) || null;
  const runIds = cleanIds([...(park.runs || []), ...summaryRunIds]);
  const fill = (cmd) => cmd.replace(/\{run_ids_csv\}/g, runIds.map(shq).join(',')).replace(/\{run_ids\}/g, runIds.map(shq).join(' '));
  const needsIds = (cmd) => /\{run_ids(_csv)?\}/.test(cmd);
  const fromProject = (why) => {
    if (!pp) return { off: true, why: `${why}, and the project has no watch_probe` };
    if (needsIds(pp.cmd) && !runIds.length) return { off: true, why: 'the project\'s watch_probe needs run ids, and the park named none (`runs:` in the park line, or run_ids in the relay-summary block)' };
    return { probe: { cmd: fill(pp.cmd), source: 'project', runIds, intervalSec: pp.intervalSec, timeoutSec: pp.timeoutSec, fallbackFactor: pp.fallbackFactor, stateFields: pp.stateFields, writePaths: pp.writePaths } };
  };
  const w = park.watch == null ? null : String(park.watch).trim();
  if (w && /^(none|off|no)$/i.test(w)) return { off: true, why: 'the park line said watch: none' };
  if (!w) return pp ? fromProject('the park line has no watch: command') : { off: true, why: 'no watch: command and no project watch_probe' };
  if (/^(project|default)$/i.test(w)) return fromProject('watch: project');
  const why = refusal(w);
  if (why) return { off: true, refused: true, why: `the watch command is refused (${why}): a watch probe only reads` };
  return { probe: { cmd: fill(w), source: 'worker', runIds, intervalSec: pp && pp.intervalSet ? pp.intervalSec : WORKER_INTERVAL_SEC, timeoutSec: DEFAULT_TIMEOUT_SEC, fallbackFactor: pp ? pp.fallbackFactor : FALLBACK_FACTOR, stateFields: pp ? pp.stateFields : null, writePaths: [] } };
}

// ---- running it ----
let sandboxExec;
const sandboxPath = () => {
  if (sandboxExec !== undefined) return sandboxExec;
  sandboxExec = process.platform === 'darwin' && process.env.RELAY_PROBE_SANDBOX !== '0' && fs.existsSync('/usr/bin/sandbox-exec') ? '/usr/bin/sandbox-exec' : null;
  return sandboxExec;
};
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const sbq = (p) => JSON.stringify(p); // SBPL strings use the same escapes as JSON for these paths
// The macOS sandbox profile: everything allowed except writing inside the project and Relay's home (the probe's own
// write_paths excepted). Later rules win in SBPL.
function profile({ root, home, writePaths }) {
  const deny = [...new Set([real(root), real(home)])].map((d) => `(subpath ${sbq(d)})`).join(' ');
  const allow = (writePaths || []).map((w) => `(subpath ${sbq(path.join(real(root), w))})`).join(' ');
  return `(version 1)\n(allow default)\n(deny file-write* ${deny})\n${allow ? `(allow file-write* ${allow})\n` : ''}`;
}
// Runs the probe once. Resolves { exit, out, ms, failed } (failed: why it does not count as a reading, else null).
function run(spec, { cwd, root = cwd, signal = null, job } = {}) {
  return new Promise((resolveRun) => {
    // A job parked by an older version may already have a probe.
    const why = filesOnly(job) ? 'watch commands cannot enforce file isolation on Windows' : refusal(spec.cmd);
    if (why) return resolveRun({ exit: null, out: '', ms: 0, failed: `refused: ${why}` });
    const t0 = Date.now();
    const env = { ...process.env, RELAY_PROBE: '1', RELAY_RUN_IDS: (spec.runIds || []).join(' ') };
    delete env.ELECTRON_RUN_AS_NODE;
    const sb = sandboxPath();
    const sandbox = sb && { bin: sb, profile: profile({ root: root || cwd, home: store.home(), writePaths: spec.writePaths }) };
    let child;
    try { child = spawnShell(spec.cmd, { cwd, env, sandbox }); } catch (e) { return resolveRun({ exit: null, out: '', ms: 0, failed: `could not start: ${e.message}` }); }
    let out = '';
    let size = 0;
    let failed = null;
    const stop = (reason) => {
      if (failed) return;
      failed = reason;
      killTree(child, 'SIGKILL');
    };
    const take = (d) => {
      size += d.length;
      if (size > OUTPUT_CAP) return stop(`output over ${OUTPUT_CAP / 1024} KB`);
      out += d;
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    // real seconds (never shortened with test minutes: a loaded machine must not turn a probe into a failure)
    const limitMs = Math.max(100, (spec.timeoutSec || DEFAULT_TIMEOUT_SEC) * 1000);
    const timer = setTimeout(() => stop(`timed out after ${Math.round(limitMs / 100) / 10} s`), limitMs);
    const onAbort = () => stop('cancelled');
    if (signal) signal.addEventListener('abort', onAbort);
    child.on('error', (e) => { if (!failed) failed = `could not start: ${e.message}`; });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      // 126/127: the shell could not run the command (not found, not executable): not a reading of anything
      if (!failed && (code === 126 || code === 127)) failed = `the command could not run (exit ${code}): ${clip(out.trim().split('\n').pop(), 160)}`;
      resolveRun({ exit: failed ? null : code, code, out, ms: Date.now() - t0, failed });
    });
  });
}

// ---- probe failures ----
// A probe attempt either reads something (exit 0) or fails. A failure is 'transient' (the connection to a server
// failed: ssh exit 255, timeouts, name resolution; it may work next time) or 'command' (the command itself is broken
// or cannot run here: exit 127, a non-zero exit with an error, a write refused by the read-only probe sandbox).
// Whatever a failing command prints, its output is not a reading: identical errors every run are not "no change".
const READONLY_RE = /read-?only|Operation not permitted|Permission denied|EROFS|EPERM|EACCES/i;
const TRANSIENT_RE = /Connection timed out|Operation timed out|banner exchange|kex_exchange_identification|Connection (refused|reset|closed)|Could not resolve hostname|Name or service not known|nodename nor servname|Temporary failure in name resolution|Network is unreachable|No route to host|Host is down|ssh: connect to host|Undefined error: 0|Broken pipe|Connection to \S+ closed/i;
const ERROR_LINE_RE = /error|denied|not permitted|read-?only|not found|no such|cannot|can't|could not|failed|refused|timed out|invalid|unknown/i;
// The line of a probe's output that says what went wrong: the first one naming an error, else the last line.
function errorLine(out, n = 200) {
  const lines = String(out || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return '';
  return clip(lines.find((l) => ERROR_LINE_RE.test(l) && !/^Traceback\b/.test(l)) || lines[lines.length - 1], n);
}
// null (a reading) or { kind: 'transient'|'command', reason, exit, line, readOnly }.
function failureOf(res) {
  if (!res) return null;
  const out = String(res.out || '');
  const line = errorLine(out);
  if (res.failed) {
    if (res.failed === 'cancelled') return null;
    const kind = /^timed out\b/.test(res.failed) || (!/^refused|^could not start|^output over/.test(res.failed) && TRANSIENT_RE.test(out) && !READONLY_RE.test(out)) ? 'transient' : 'command';
    return { kind, reason: res.failed, exit: res.code == null ? null : res.code, line, readOnly: READONLY_RE.test(out) };
  }
  if (res.exit === 0 || res.exit == null) return null;
  const readOnly = READONLY_RE.test(out);
  const kind = !readOnly && (res.exit === 255 || TRANSIENT_RE.test(out)) ? 'transient' : 'command';
  return { kind, reason: `exit ${res.exit}${line ? `: ${line}` : ''}`, exit: res.exit, line, readOnly };
}
// The wait before the next try after k connection failures in a row (ms): 1 min, 2, 4... at most max(interval, 15 min).
const retryDelayMs = (k, intervalMs) => Math.min(secMs(RETRY_FIRST_SEC) * 2 ** Math.max(0, k - 1), Math.max(intervalMs, secMs(RETRY_CAP_SEC)));
// Time the computer slept (the runner's sleepGaps) after `since`, in ms.
const sleptSince = (gaps, since) => (Array.isArray(gaps) ? gaps : []).reduce((sum, g) => {
  const from = Number(g && g.from) || 0;
  const end = from + (Number(g && g.gapMs) || 0);
  return end > since ? sum + (end - Math.max(from, since)) : sum;
}, 0);
// Is the job's probe blind now (this park), and has it been for longer than BLIND_FLAG_MIN?
const blindNow = (v) => !!(v && v.state === 'parked' && v.probeBlind && v.probeBlind.parkedAt === v.parkedAt);
const blindTooLong = (v, now = Date.now()) => blindNow(v) && now - (Number(v.probeBlind.since) || now) > BLIND_FLAG_MIN * park().minuteMs();
// What the next wake prompt tells a worker whose own watch command failed as a command (not a connection problem).
function steerLine(fail, { cmd = '', sandboxed = !!sandboxPath(), hasProject = false } = {}) {
  if (!fail || fail.kind !== 'command') return '';
  const where = sandboxed ? 'in the read-only probe sandbox' : 'when Relay ran it as a watch probe';
  const what = fail.line || fail.reason || `exit ${fail.exit}`;
  const fix = hasProject ? 'use `watch: project` or a read-only command' : 'use a read-only command';
  return `Your watch command${cmd ? ` (\`${clip(cmd, 160)}\`)` : ''} failed ${where}: ${clip(what, 200)}; ${fix}. A watch command must only read (it may not write files, ledgers or databases) and must exit 0 whenever it could read the status.`;
}

// ---- reading the output ----
// A run's state word, by kind. Field values are matched whole (case-insensitive); the short scheduler codes
// (PBS/Slurm: Q, R, PD, CD...) only as a whole field value or a whole word on a run id's line, in capitals.
const KIND = {};
for (const w of ['queued', 'queue', 'pending', 'waiting', 'held', 'hold', 'submitted', 'scheduled', 'starting', 'requeued', 'deferred']) KIND[w] = 'queued';
for (const w of ['running', 'started', 'active', 'in_progress', 'in-progress', 'executing', 'exiting', 'live', 'training']) KIND[w] = 'running';
for (const w of ['done', 'finished', 'complete', 'completed', 'succeeded', 'success', 'failed', 'failure', 'error', 'errored', 'cancelled', 'canceled', 'killed', 'exited', 'timeout', 'timed_out', 'ended', 'stopped', 'aborted', 'crashed', 'oom', 'preempted', 'lost']) KIND[w] = 'ended';
const CODES = { Q: 'queued', PD: 'queued', H: 'queued', W: 'queued', R: 'running', CG: 'running', CD: 'ended', F: 'ended', CA: 'ended', TO: 'ended', NF: 'ended', OOM: 'ended' };
const kindOf = (v, { codes = true } = {}) => {
  if (v == null) return null;
  const s = String(v).trim();
  if (codes && CODES[s]) return CODES[s];
  return KIND[s.toLowerCase()] || null;
};
const STATE_KEYS = ['state', 'status', 'phase'];
const ID_KEYS = ['run_id', 'runId', 'id', 'job_id', 'jobId', 'name'];
const END_KEYS = ['ended', 'ended_at', 'endedAt', 'finished_at', 'finishedAt', 'end_time', 'completed_at', 'exit_code', 'exitCode', 'returncode'];

function fromJson(data, stateFields) {
  const keys = stateFields && stateFields.length ? stateFields : STATE_KEYS;
  const states = {};
  const ends = {};
  let nodes = 0;
  const walk = (v, at, depth) => {
    if (++nodes > 5000 || depth > 8 || v == null || typeof v !== 'object') return;
    if (Array.isArray(v)) { v.forEach((x, i) => walk(x, `${at}[${i}]`, depth + 1)); return; }
    const idKey = ID_KEYS.find((k) => typeof v[k] === 'string' || typeof v[k] === 'number');
    const me = idKey ? String(v[idKey]) : at || '$';
    const sk = keys.find((k) => typeof v[k] === 'string' || typeof v[k] === 'number' || typeof v[k] === 'boolean');
    if (sk) states[me] = String(v[sk]);
    if (sk || idKey) {
      const ek = END_KEYS.find((k) => Object.prototype.hasOwnProperty.call(v, k));
      if (ek) ends[me] = v[ek] != null && v[ek] !== '' && v[ek] !== false;
    }
    for (const [k, x] of Object.entries(v)) if (x && typeof x === 'object') walk(x, at ? `${at}.${k}` : k, depth + 1);
  };
  walk(data, '', 0);
  return { states, ends };
}
function fromText(text, runIds) {
  const states = {};
  const lines = String(text).split('\n');
  if (runIds && runIds.length) {
    for (const id of runIds) {
      const line = lines.find((l) => l.includes(id));
      if (!line) continue;
      const words = line.replace(id, ' ').split(/[\s,;:|()[\]{}"'=]+/).filter(Boolean);
      const w = words.find((x) => kindOf(x));
      if (w) states[id] = w;
    }
    return { states, ends: {} };
  }
  // no run ids: how many of each state word the output holds (whole words only, no one-letter codes)
  const count = {};
  for (const w of String(text).split(/[^A-Za-z_-]+/)) {
    if (w.length < 4 || !KIND[w.toLowerCase()]) continue;
    count[w.toLowerCase()] = (count[w.toLowerCase()] || 0) + 1;
  }
  for (const [w, n] of Object.entries(count)) states[`#${w}`] = String(n);
  return { states, ends: {} };
}
// ---- scheduler output a custom watch command may print (read without the project's help) ----
// PBS job state letters: Q/H/W/T/S waiting, R/E/B running (E = exiting), F/X finished (Exit_status 0 = done).
const PBS = { Q: 'queued', H: 'held', W: 'waiting', T: 'queued', S: 'held', R: 'running', E: 'exiting', B: 'running' };
const pbsState = (code, exit) => (code === 'F' || code === 'X' ? (exit == null ? 'finished' : exit === 0 ? 'done' : 'failed') : PBS[code] || null);
// `qstat -f` / `qstat -x -f`: "Job Id: <id>" blocks with job_state (and Exit_status once finished).
function fromQstatFull(text) {
  const states = {};
  for (const b of String(text).split(/^\s*Job Id:\s*/m).slice(1)) {
    const id = b.split('\n')[0].trim();
    const st = /^\s*job_state\s*=\s*([A-Z])\b/m.exec(b);
    if (!id || !st) continue;
    const ex = /^\s*Exit_status\s*=\s*(-?\d+)/m.exec(b);
    const v = pbsState(st[1], ex ? Number(ex[1]) : null);
    if (v) states[id] = v;
  }
  return states;
}
// `qstat`, `qstat -x`, `qstat -a`: a table under a "Job id" header; the state is the last one-letter column.
function fromQstatTable(text) {
  const states = {};
  const lines = String(text).split('\n');
  const head = lines.findIndex((l) => /^\s*Job\s+id\b/i.test(l));
  if (head < 0) return states;
  for (const l of lines.slice(head + 1)) {
    if (!l.trim() || /^[-\s]+$/.test(l) || /^\s*Job\s+id\b/i.test(l)) continue;
    const t = l.trim().split(/\s+/);
    if (t.length < 3) continue;
    const code = [...t.slice(1)].reverse().find((x) => /^[QHWTSREBFX]$/.test(x));
    const v = code ? pbsState(code, null) : null;
    if (v) states[t[0]] = v;
  }
  return states;
}
// `grep -H . <run>/exit_code ...` (or `head` of such files): "<path>/<run>/exit_code:<n>": that run ended, 0 = done.
function fromExitCodes(text) {
  const states = {};
  for (const l of String(text).split('\n')) {
    const m = /^(.*?)\/?exit_code(?:\.txt)?\s*:\s*(-?\d+)\s*$/.exec(l.trim());
    if (!m) continue;
    const run = m[1].split('/').filter(Boolean).pop() || m[1] || 'exit_code';
    states[run] = Number(m[2]) === 0 ? 'done' : 'failed';
  }
  return states;
}

// A probe result as a signature: { exit, states: { key: value }, ends: { key: bool }, counts, hash, outHash }.
function signature(res, { runIds = [], stateFields = null } = {}) {
  const text = String(res.out || '').trim();
  let parsed = null;
  if (/^[[{]/.test(text)) { try { parsed = fromJson(JSON.parse(text), stateFields); } catch { parsed = null; } }
  if (!parsed) {
    const sched = { ...fromQstatTable(text), ...fromQstatFull(text), ...fromExitCodes(text) };
    if (Object.keys(sched).length) parsed = { states: { ...(runIds.length ? fromText(text, runIds).states : {}), ...sched }, ends: {} };
  }
  if (!parsed) parsed = fromText(text, runIds);
  const counts = { queued: 0, running: 0, ended: 0, other: 0 };
  for (const [k, v] of Object.entries(parsed.states)) {
    if (k.startsWith('#')) { const kind = KIND[k.slice(1)]; if (kind) counts[kind] += Number(v) || 0; continue; }
    const kind = parsed.ends[k] ? 'ended' : kindOf(v) || 'other';
    counts[kind] += 1;
  }
  const core = { exit: res.exit, states: parsed.states, ends: parsed.ends };
  return { ...core, counts, hash: shortHash(JSON.stringify(core)), outHash: shortHash(text) };
}
const kindAt = (sig, k) => (sig.ends && sig.ends[k] ? 'ended' : kindOf(sig.states[k]) || null);
const label = (k) => (k.startsWith('#') ? `"${k.slice(1)}" count` : /^[$[]|\[/.test(k) ? `field ${k}` : `run ${k}`);
// What changed between two signatures: { changed, why, started: [keys], ended: [keys], transitions: [{ key, from, to }] }.
function compare(prev, next) {
  const transitions = [];
  const why = [];
  if (prev.exit !== next.exit) why.push(`probe exit code ${prev.exit} → ${next.exit}`);
  for (const k of [...new Set([...Object.keys(prev.states), ...Object.keys(next.states), ...Object.keys(prev.ends || {}), ...Object.keys(next.ends || {})])]) {
    const a = prev.states[k];
    const b = next.states[k];
    const ea = !!(prev.ends && prev.ends[k]);
    const eb = !!(next.ends && next.ends[k]);
    if (a === b && ea === eb) continue;
    transitions.push({ key: k, from: a == null ? null : a, to: b == null ? null : b, fromKind: kindAt(prev, k), toKind: kindAt(next, k) });
  }
  const started = transitions.filter((t) => t.toKind === 'running' && t.fromKind !== 'running').map((t) => t.key);
  const ended = transitions.filter((t) => t.toKind === 'ended' && t.fromKind !== 'ended').map((t) => t.key);
  for (const t of transitions.slice(0, 6)) {
    if (t.key.startsWith('#')) { why.push(`${label(t.key)} ${t.from || 0} → ${t.to || 0}`); continue; }
    if (t.to == null) why.push(`${label(t.key)} no longer listed (was ${t.from})`);
    else if (t.from == null && t.fromKind == null) why.push(`${label(t.key)} appeared (${t.to})`);
    else if (t.toKind === 'ended' && t.fromKind !== 'ended') why.push(`${label(t.key)} ended (${t.from || '?'} → ${t.to || 'ended'})`);
    else if (t.toKind === 'running' && t.fromKind !== 'running') why.push(`${label(t.key)} started (${t.from || '?'} → ${t.to})`);
    else why.push(`${label(t.key)} ${t.from} → ${t.to}`);
  }
  if (transitions.length > 6) why.push(`and ${transitions.length - 6} more`);
  return { changed: why.length > 0, why: why.join('; '), started, ended, transitions };
}

// ---- queue waits per project (observed by probes: first seen queued -> first seen running or ended) ----
const queueFile = (cwd) => path.join(require('./memory').projectDir(cwd), 'queue-waits.json');
function recordQueueWaits(cwd, samples, now = Date.now()) {
  if (!samples.length) return;
  const f = queueFile(cwd);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fslock.withFileLock(f, () => {
    const cur = fslock.readJson(f, { waits: [] });
    const list = (Array.isArray(cur && cur.waits) ? cur.waits : []).filter((w) => now - (w.at || 0) < QUEUE_KEEP_MS);
    fslock.writeJson(f, { waits: [...list, ...samples.map((s) => ({ at: now, waitMs: Math.max(0, Math.round(s.waitMs)), run: clip(s.run, 120), job: s.job || null }))].slice(-500) });
  });
}
const quantile = (xs, q) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * q;
  const lo = Math.floor(i);
  return s[lo] + (s[Math.min(s.length - 1, lo + 1)] - s[lo]) * (i - lo);
};
// { n, medianMin, q75Min, maxMin } over the last 7 days, or { n: 0 }.
function queueStats(cwd, now = Date.now()) {
  let data;
  try { data = fslock.readJson(queueFile(cwd), { waits: [] }); } catch { data = { waits: [] }; }
  const ms = (Array.isArray(data && data.waits) ? data.waits : []).filter((w) => now - (w.at || 0) < QUEUE_KEEP_MS).map((w) => Number(w.waitMs) || 0);
  if (!ms.length) return { n: 0 };
  const m = (x) => Math.round(x / park().minuteMs());
  return { n: ms.length, medianMin: m(quantile(ms, 0.5)), q75Min: m(quantile(ms, 0.75)), maxMin: m(Math.max(...ms)) };
}
const queueLine = (s) => (s && s.n ? `queue waits seen by watch probes in the last 7 days: ${s.n} run${s.n === 1 ? '' : 's'}, median ${s.medianMin} min, q75 ${s.q75Min} min, longest ${s.maxMin} min${s.n < QUEUE_MIN_SAMPLES ? ` (fewer than ${QUEUE_MIN_SAMPLES}: not used for park lengths yet)` : ''}` : '');

// ---- the park plan ----
const park = () => require('./park');
// How long a park really sleeps. declared: the worker's minutes (clamped); probe: a probe watches (its fallback
// factor); noProgress: consecutive wakes without progress before this park. Returns { minutes, notes: [..] }.
function planMinutes({ declared, probe = null, noProgress = 0 }) {
  const notes = [];
  let m = declared;
  if (declared <= CACHE_WINDOW_MIN && declared > CACHE_CAP_MIN) { m = CACHE_CAP_MIN; notes.push(`capped at ${CACHE_CAP_MIN} min so the prompt cache stays warm`); }
  if (probe && declared > CACHE_WINDOW_MIN) {
    const f = probe.fallbackFactor || FALLBACK_FACTOR;
    m = Math.round(declared * f);
    notes.push(`fallback timer ${f}× the estimate`);
  }
  if (noProgress >= BACKOFF_FROM) {
    const f = BACKOFF_STEP ** (noProgress - BACKOFF_FROM + 1);
    m = Math.round(m * f);
    notes.push(`${noProgress} wakes in a row without progress: ×${f.toFixed(2).replace(/\.?0+$/, '')}`);
  }
  if (m > MAX_PARK_MIN) { m = MAX_PARK_MIN; notes.push(`at most ${MAX_PARK_MIN / 60} h`); }
  return { minutes: Math.max(park().MIN_MINUTES, m), notes };
}
// Did the park that just ended (its wake, then this segment) make progress? cur: the record as the wake left it
// (lastWake.why, probe); out: the segment's result. Returns true (progress), false (none) or null (a manual check:
// counts neither way).
function madeProgress(cur, out) {
  const w = cur.lastWake || {};
  if (w.manual) return null;
  if (w.trigger === 'probe') return true;
  const pr = cur.probe;
  if (pr && pr.status === 'active' && pr.last) return false; // a probe watched the whole park and saw no change
  return ((out && out.files) || []).length > 0;
}

// Did a reading find any run states (a probe that never does can only wake on its exit code)?
const hasRunStates = (sig) => !!sig && ((sig.counts.queued || 0) + (sig.counts.running || 0) + (sig.counts.ended || 0)) > 0;
// Run ids a project's pattern finds in a worker's report (watch_probe.run_id_pattern), at most 50.
function idsFromText(text, pattern) {
  if (!pattern) return [];
  let re;
  try { re = new RegExp(pattern, 'g'); } catch { return []; }
  return cleanIds([...String(text || '').matchAll(re)].map((m) => m[1] || m[0]));
}
// The project probe for a park whose own watch command reads no run states: { probe } or { off, why }.
function projectFallback({ config, runIds = [], report = '', summaryRunIds = [] }) {
  const pp = config && config.watchProbe;
  if (!pp) return { off: true, why: 'the project has no watch_probe' };
  const ids = cleanIds([...runIds, ...summaryRunIds, ...idsFromText(report, pp.runIdPattern)]);
  return resolve({ park: { watch: 'project', runs: ids }, config, summaryRunIds: [] });
}

// The latest probe reading as a per-run state table for the wake prompt (and the raw output's tail below it).
function stateTable(last, { rows = 30, rawChars = 600 } = {}) {
  if (!last) return '';
  const st = (last.sig && last.sig.states) || {};
  const ends = (last.sig && last.sig.ends) || {};
  const keys = Object.keys(st).filter((k) => k !== '$');
  const when = new Date(last.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const out = [`Run states read by the watch probe at ${when} (exit ${last.exit}):`];
  if (!keys.length) out.push('(no run states in its output)');
  for (const k of keys.slice(0, rows)) {
    const kind = ends[k] ? 'ended' : kindOf(st[k]) || '?';
    out.push(k.startsWith('#') ? `- "${k.slice(1)}" appears ${st[k]}×` : `- ${k}: ${st[k]}${kind !== st[k] ? ` (${kind})` : ''}`);
  }
  if (keys.length > rows) out.push(`- … ${keys.length - rows} more`);
  const raw = String(last.out || '').trim();
  if (raw) out.push('', 'Raw output (tail):', '```', raw.slice(-rawChars), '```');
  return out.join('\n');
}

module.exports = {
  stateTable, NO_IDS_ITEM, SWITCH_AFTER, PARSER,
  hasRunStates, idsFromText, projectFallback, fromQstatFull, fromQstatTable, fromExitCodes,
  refusal, cleanProjectProbe, resolve, run, signature, compare, profile, planMinutes, madeProgress,
  failureOf, errorLine, retryDelayMs, sleptSince, blindNow, blindTooLong, steerLine, sandboxed: () => !!sandboxPath(),
  TRANSIENT_LIMIT_MIN, BLIND_FLAG_MIN, PROBE_BLIND_ITEM,
  recordQueueWaits, queueStats, queueLine, kindOf, secMs,
  DEFAULT_INTERVAL_SEC, WORKER_INTERVAL_SEC, MIN_INTERVAL_SEC, FAIL_LIMIT, LOG_KEEP, FALLBACK_FACTOR, CACHE_WINDOW_MIN, CACHE_CAP_MIN,
  BACKOFF_FROM, BACKOFF_STEP, NO_PROGRESS_FLAG, NO_PROGRESS_ITEM, QUEUE_MIN_SAMPLES, OUTPUT_CAP, MAX_PARK_MIN,
};
