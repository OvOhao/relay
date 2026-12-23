'use strict';
const leaders = require('./leaders');

// Background jobs wait on disk with no pid. The scheduler starts a detached process
// (src/job-runner.js) only after finding a slot for the job.
// Each job is one record, ~/.relay/jobs/<id>.json, written atomically: the request (no secrets: only what the leader
// passed), its state, timestamps and, once it finishes, the report exactly as relay_run would have returned it.
// The runner reuses runWorker as it is: folder and scope locks, BUSY waiting, failover, the Codex checks, the ledger and
// thread records all behave exactly as in relay_run. While it runs, its live status is the run file runWorker writes
// for the panel (found by the runner's pid). A cancel is a file "<id>.cancel" the runner watches for (works on every
// system, unlike a signal on Windows). Older finished jobs keep a summary (core/retention.js).
// Parked jobs (the worker ended with RELAY_PARK, see core/park.js): state "parked" with wakeAt; nothing runs and no
// account is held. The runner sleeps until wakeAt, then hands the job to a fresh runner process (handOver), which
// resumes the same session on the code on disk now; it also hands over as soon as the code on disk changes while it
// sleeps. If the runner is gone (a restart, a crash), the tray app and every relay tool call start a new one
// (reviveParked): one runner per job, checked by pid and command line under the record's lock.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const store = require('./store');
const fslock = require('./fslock');
const paths = require('./paths');
const { windowsRunner } = require('./shell');
const memory = require('./memory');
const park = require('./park');

const RUNNER = path.join(__dirname, '..', 'job-runner.js');
const FINISHED = new Set(['done', 'failed', 'cancelled']);
const WAIT_DEFAULT_SEC = 300;
const WAIT_MAX_SEC = 1800;
const LIST_LIMIT = 10;

const dir = () => path.join(store.home(), 'jobs');
const validId = (id) => /^[a-z0-9-]{4,40}$/.test(String(id || ''));
const jobFile = (id) => path.join(dir(), `${id}.json`);
const cancelFile = (id) => path.join(dir(), `${id}.cancel`);
const logFile = (id) => path.join(dir(), `${id}.log`);

// A boolean option as older clients send it: true / false, or the strings "true" / "false" (any case, spaces
// around). Any other value keeps its old meaning (truthy / falsy).
function booleanOption(value) {
  if (typeof value === 'string' && /^\s*(true|false)\s*$/i.test(value)) return value.trim().toLowerCase() === 'true';
  return !!value;
}

// deadline_min / on_deadline (relay_start, relay_run): { deadlineMin (null = none), onDeadline } or { error }. At the
// deadline Relay cancels the job ("cancel") or only flags it ("flag", the default); either way "deadline passed" goes
// into the Needs-action line.
const DEADLINE_MAX_MIN = 7 * 24 * 60;
const DEADLINE_ITEM = 'deadline passed';
function cleanDeadline(min, on) {
  const hasMin = min != null && min !== '';
  const o = on == null || on === '' ? '' : String(on).trim().toLowerCase();
  if (!hasMin) return o ? { error: 'on_deadline needs deadline_min (minutes from the start).' } : { deadlineMin: null, onDeadline: '' };
  const n = Number(min);
  if (!Number.isFinite(n) || n <= 0 || n > DEADLINE_MAX_MIN) return { error: `deadline_min must be a number of minutes above 0 and at most ${DEADLINE_MAX_MIN} (7 days) (got: ${String(min).slice(0, 40)}).` };
  if (o && !['cancel', 'flag'].includes(o)) return { error: `on_deadline must be "cancel" or "flag" (the default) (got: ${String(on).slice(0, 40)}).` };
  return { deadlineMin: n, onDeadline: o || 'flag' };
}
// Has job record `v` passed its deadline? (cancelled or flagged at it, still running past it, or finished after it)
function deadlinePassed(v, now = Date.now()) {
  if (!v || !v.deadlineAt) return false;
  if (v.deadlineCancelled || v.deadlinePassedAt) return true;
  return FINISHED.has(v.state) ? Number(v.finishedAt || 0) >= v.deadlineAt : now >= v.deadlineAt;
}

// A job's network as its request asked for it ('' when it did not ask).
function networkLabel(v) {
  const n = require('./workers').cleanNetwork(v);
  return n === true ? 'network on' : n === 'local' ? 'network loopback only' : n === 'off' ? 'network off' : '';
}

// The worker request from a tool call's arguments: one place, so relay_run and relay_start read them the same way.
function workerRequest(args = {}) {
  // Older clients send `then` as a JSON string: an object in it is used; anything else (invalid JSON, an array, a
  // primitive) is kept as it was, so cleanThen refuses it with its usual message.
  let then = args.then;
  if (typeof then === 'string') {
    try {
      const parsed = JSON.parse(then);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) then = parsed;
    } catch { /* cleanThen reports the invalid value */ }
  }
  const thread = String(args.thread || '').trim();
  const prior = thread && typeof args.cwd === 'string' ? memory.getThread(args.cwd, thread) : null;
  const sealed = booleanOption(args.sealed);
  if (args.web != null) {
    if (!sealed) throw Error('web is only available with sealed: true.');
    if (typeof args.web !== 'boolean' && !(typeof args.web === 'string' && /^\s*(true|false)\s*$/i.test(args.web))) throw Error('web must be a boolean.');
  }
  return {
    force: args.force === true, task: args.task, cwd: args.cwd, context: args.context, thread, readOnly: sealed || booleanOption(args.read_only), model: String(args.model || '').trim() || prior?.pinnedModel || '',
    effort: typeof args.effort === 'string' ? args.effort.trim() : args.effort ?? '',
    ...(args.account_fallback === true ? { accountFallback: true } : {}),
    title: args.title ? String(args.title) : '', account: String(args.account || '').trim() || prior?.pinnedAccount || '', scope: args.scope ?? null,
    preset: args.preset ? String(args.preset).trim() : '',
    agent: args.agent ? String(args.agent).trim() : '',
    // path rules (checked by runWorker): an isolated review, paths it may not read, the only paths it may write, and
    // a file Relay saves its report to
    ...(sealed ? { sealed: true } : {}), ...(booleanOption(args.web) ? { web: true } : {}),
    isolated: sealed || booleanOption(args.isolated), hidePaths: args.hide_paths ?? null, writePaths: args.write_paths ?? null,
    outputFile: args.output_file == null ? '' : args.output_file, overwrite: booleanOption(args.overwrite),
    // who gets a freed worker slot first when jobs wait for one: high, normal (default), low
    priority: args.priority == null ? '' : String(args.priority).trim(),
    // a write-capable Codex job's network (loopback only unless asked for: true / "on", "local", false / "off"; checked
    // by runWorker), and the follow-up job started when it ends (core/followup.js)
    ...(args.network != null && args.network !== '' ? { network: typeof args.network === 'string' && /^\s*(true|false)\s*$/i.test(args.network) ? booleanOption(args.network) : args.network } : {}),
    ...(then != null ? { then } : {}),
    // a deadline (minutes from the start) and what Relay does at it (checked by runWorker: cleanDeadline)
    ...(args.deadline_min != null && args.deadline_min !== '' ? { deadlineMin: args.deadline_min } : {}),
    ...(args.on_deadline != null && args.on_deadline !== '' ? { onDeadline: String(args.on_deadline).trim().toLowerCase() } : {}),
  };
}

// What one worker segment adds to its job record (core/workers.js returns it as out.meta). Flags and breaches add up
// over a parked job's segments: a breach in an early segment stays reported. `flagAt` keeps, per needs-action item,
// when a segment last raised it: an acknowledgement (relay_ack) covers an item only if it is newer than that, so the
// same flag raised again by a later segment or wake needs action again.
function withMeta(cur, out, now = Date.now()) {
  const m = (out && out.meta) || {};
  const raised = segmentItems(m, out && out.code);
  if (!Object.keys(m).length && !raised.length && !out?.text) return cur;
  return {
    ...cur, ...m,
    // A wake that failed before the worker wrote anything must show this failure, not its last park summary.
    ...(out?.text ? { relaySummary: m.relaySummary, summaryNote: m.summaryNote,
      reportPreview: !m.relaySummary && out.report ? out.report.slice(0, 1500) : undefined } : {}),
    // token usage adds up over a parked job's segments (core/tokens.js)
    ...(cur.tokens || m.tokens ? { tokens: require('./tokens').add(cur.tokens || null, m.tokens || null) } : {}),
    flags: [...new Set([...(cur.flags || []), ...(m.flags || [])])],
    ...(cur.breach || m.breach ? { breach: [...(cur.breach || []), ...(m.breach || [])].slice(0, 100) } : {}),
    ...(raised.length || cur.flagAt ? { flagAt: { ...(cur.flagAt || {}), ...Object.fromEntries(raised.map((k) => [k, now])) } } : {}),
  };
}
// The needs-action items one segment raises (see needsAction).
const AUTH_ENV_ITEM = 'job cannot log in although accounts are signed in — check its environment (isolated/sandbox/HOME/env)';
function segmentItems(m, code) {
  const out = [...(m.flags || [])];
  if (code === 'job_auth_env') out.push(AUTH_ENV_ITEM);
  if (['guard_violation', 'too_many_wakes'].includes(code) && !out.includes(code)) out.push(code);
  if (Number(m.concurrentProtected) > 0) out.push(`${m.concurrentProtected} in protected paths`);
  return out;
}
// relay_run's rule for which answers are errors (BUSY or "no worker" are answers the leader acts on, not errors).
const isErrorResult = (out) => !out.ok && !['no_workers', 'workers_limited', 'busy', 'cancelled'].includes(out.code);

function read(id) {
  if (!validId(id)) return null;
  try { return fslock.readJson(jobFile(id), null); } catch { return null; }
}
function writeRecord(job) {
  fs.mkdirSync(dir(), { recursive: true });
  job.pinnedAccount ??= job.request?.account || null;
  job.pinnedModel ??= job.request?.model || null;
  job.ownerLeader ||= job.request?.ownerLeader || leaders.owner(job);
  fslock.writeJson(jobFile(job.id), job);
}
function write(job, previous) {
  writeRecord(job);
  if (job.request?.task && job.cwd && job.state !== previous?.state) {
    const freshReport = job.report !== previous?.report || job.finishedAt !== previous?.finishedAt || job.parkedAt !== previous?.parkedAt;
    require('./task-doc').event(job, job.state, freshReport ? job.report : '', freshReport ? job.relaySummary : null, job.lastLine || job.code);
  }
}
// Read-modify-write under a file lock: the runner and a cancel (or a poll noticing a dead runner) may both write.
function update(id, change) {
  const f = jobFile(id);
  return fslock.withFileLock(f, () => {
    const cur = read(id);
    if (!cur) return null;
    const next = change(cur);
    if (next) write(next, cur);
    return next || cur;
  });
}
function list() {
  let names = [];
  try { names = fs.readdirSync(dir()).filter((n) => n.endsWith('.json')); } catch { return []; }
  return names.map((n) => read(n.slice(0, -5))).filter(Boolean);
}

// ---- cheap reads for the tray app and for every tool call ----
// A job record can be megabytes (its report, the checks section, the commands it ran), and there are hundreds of
// them: parsing all of them takes seconds. The tray app reads them every few seconds and every tool call looks for
// parked jobs, so both go through the two readers below instead of list().
//
// Records are only ever written by an atomic rename (fslock.writeJson), so a change shows in the file's mtime and
// size, and in the folder's mtime. Windows can reuse timestamps across several atomic replacements.
// There, stat records on each scan and compare the file id too. Unchanged records still cost no parses.

// The fields the tray app uses; the heavy ones (report, checks, commands, history, violations, the request) are left out.
const LIGHT_KEYS = ['id', 'provider', 'ownerLeader', 'state', 'account', 'title', 'project', 'cwd', 'createdAt', 'finishedAt', 'parkedAt', 'wakeAt', 'wakes', 'pid',
  'manualChecks', 'acks', 'flags', 'flagAt', 'code', 'concurrentProtected', 'noProgress', 'noRunIds', 'probeBlind', 'localCompute', 'deadlineAt', 'deadlineCancelled', 'deadlinePassedAt'];
function lightOf(rec) {
  const o = {};
  for (const k of LIGHT_KEYS) if (rec[k] !== undefined) o[k] = rec[k];
  // Before a run file exists the card can still show an explicit queue target.
  const pin = rec.pinnedAccount || rec.request?.account;
  if (rec.state === 'queued' && pin && !rec.request?.accountFallback) o.pinnedAccount = pin;
  return o;
}
const LIGHT_RESCAN_MS = 60 * 1000; // stat every file at least this often, whatever the folder's mtime says
const lightCache = { dir: '', dirMtime: -1, at: 0, files: new Map() };

// Every job record, cut down to LIGHT_KEYS. The objects are shared between calls: read them, never change them.
// Unchanged folder (same mtime, checked within the last minute): one stat. Otherwise a stat per record and a parse
// of each record that changed since the last call.
function listLight({ now = Date.now() } = {}) {
  const d = dir();
  if (lightCache.dir !== d) Object.assign(lightCache, { dir: d, dirMtime: -1, at: 0, files: new Map() });
  let dirMtime;
  try { dirMtime = fs.statSync(d).mtimeMs; } catch { lightCache.files.clear(); return []; }
  if (process.platform === 'win32' || dirMtime !== lightCache.dirMtime || now - lightCache.at >= LIGHT_RESCAN_MS) {
    let names = [];
    try { names = fs.readdirSync(d).filter((n) => n.endsWith('.json')); } catch { names = []; }
    const seen = new Set();
    for (const n of names) {
      const id = n.slice(0, -5);
      if (!validId(id)) continue;
      seen.add(id);
      let st;
      try { st = fs.statSync(path.join(d, n)); } catch { continue; }
      const had = lightCache.files.get(id);
      if (had && had.ino === st.ino && had.mtimeMs === st.mtimeMs && had.size === st.size) continue;
      const rec = read(id);
      if (rec) lightCache.files.set(id, { ino: st.ino, mtimeMs: st.mtimeMs, size: st.size, rec: lightOf(rec) });
    }
    for (const id of lightCache.files.keys()) if (!seen.has(id)) lightCache.files.delete(id);
    lightCache.dirMtime = dirMtime;
    lightCache.at = now;
  }
  return [...lightCache.files.values()].map((e) => e.rec);
}

// The state of a record from the first bytes of its file: written by writeJson (two-space indent), a top-level key
// is the only one at exactly two spaces, and `state` is among the first keys. null: not found there (parse instead).
const HEAD_BYTES = 4096;
function peekState(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
    const m = /^ {2}"state": "([a-z ]+)"/m.exec(buf.toString('utf8', 0, n));
    return m ? m[1] : null;
  } catch { return null; } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* closed */ } }
  }
}

// The state of every record (id, state, file mtime), from 4 KB of each file: a fresh process (every tool call) does
// not parse hundreds of records to find the few it needs. A long-lived process (a job runner waiting for a worker,
// the tray app) keeps the result: while the folder's mtime is unchanged (every record write is a rename, which
// changes it) the scan is one stat, at least once a minute every file is checked again, and a parked record is
// parsed once per change of its file.
const stateCache = { dir: '', dirMtime: -1, at: 0, files: new Map(), list: [] };
function scanStates({ now = Date.now() } = {}) {
  const d = dir();
  if (stateCache.dir !== d) Object.assign(stateCache, { dir: d, dirMtime: -1, at: 0, files: new Map(), list: [] });
  let dirMtime;
  try { dirMtime = fs.statSync(d).mtimeMs; } catch { stateCache.files.clear(); stateCache.list = []; return []; }
  if (process.platform !== 'win32' && dirMtime === stateCache.dirMtime && now - stateCache.at < LIGHT_RESCAN_MS) return stateCache.list;
  let names = [];
  try { names = fs.readdirSync(d).filter((n) => n.endsWith('.json')); } catch { names = []; }
  const out = [];
  const seen = new Set();
  for (const n of names) {
    const id = n.slice(0, -5);
    if (!validId(id)) continue;
    seen.add(id);
    const f = path.join(d, n);
    let st;
    try { st = fs.statSync(f); } catch { continue; }
    let had = stateCache.files.get(id);
    if (!had || had.ino !== st.ino || had.mtimeMs !== st.mtimeMs || had.size !== st.size) {
      let state = peekState(f);
      if (state === null) { const rec = read(id); state = rec ? String(rec.state || '') : null; }
      if (state === null) continue;
      had = { id, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size, state, rec: null };
      stateCache.files.set(id, had);
    }
    out.push(had);
  }
  for (const id of stateCache.files.keys()) if (!seen.has(id)) stateCache.files.delete(id);
  Object.assign(stateCache, { dirMtime, at: now, list: out });
  return out;
}
const readAll = (entries, keep) => entries.map((e) => read(e.id)).filter((r) => r && keep(r));
// Open records in one state, parsed again only when their file changed.
function listState(state) {
  const out = [];
  for (const e of scanStates()) {
    if (e.state !== state) continue;
    if (!e.rec) e.rec = read(e.id);
    if (e.rec && e.rec.state === state) out.push({ ...e.rec });
  }
  return out;
}
const listParked = () => listState('parked');
const listQueued = () => listState('queued');
// In full: every job not finished, and the finished ones whose record changed in the last `finishedWithinMs` (a job's
// record is written when it finishes, so this holds every job that finished in that time).
const listRecent = ({ finishedWithinMs = 86400e3, now = Date.now() } = {}) => readAll(
  scanStates().filter((e) => !FINISHED.has(e.state) || now - e.mtimeMs <= finishedWithinMs),
  (r) => !FINISHED.has(r.state) || now - (r.finishedAt || 0) <= finishedWithinMs,
);

function newId() {
  for (;;) {
    const id = `${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    if (!fs.existsSync(jobFile(id))) return id;
  }
}

// The tray and the short-lived tool processes share one hourly pass. Only the detached
// maintenance process (or an explicit maintenance call) does any scanning.
const prune = (now, options) => require('./retention').prune(now, options);
function schedulePrune() {
  try { require('./retention').schedule(); } catch { /* best effort */ }
}

// A job whose runner process is gone without writing a result failed; say so once, in the record.
function settleIfOrphaned(job) {
  if (!job || FINISHED.has(job.state)) return job;
  if (job.state === 'parked') { reviveOne(job, process.env, { by: 'job view' }); return read(job.id) || job; } // nothing is lost: start a new runner
  if (!job.pid) return settleQueued(job);
  if (fslock.alive(job.pid)) return job;
  // The scheduler can safely retry a launch that died before the child claimed it.
  if (job.dispatchAccount && !job.runnerStartedAt) return job;
  if (Date.now() - (job.createdAt || 0) < 3000) return job; // just spawned
  const cancelled = fs.existsSync(cancelFile(job.id));
  return update(job.id, (cur) => (cur.state !== job.state || cur.pid !== job.pid ? null : {
    ...cur, state: cancelled ? 'cancelled' : 'failed', code: cancelled ? 'cancelled' : 'runner_died', isError: !cancelled, finishedAt: Date.now(),
    report: cancelled ? 'Cancelled.' : `Relay error: the job's background process ended without a result (log: ${logFile(cur.id)}).`,
  })) || job;
}

// No runner watches a pending job's cancel file or deadline. Recheck ownership
// under the same lock as dispatch, so a concurrent start takes over both duties.
function settleQueued(job, now = Date.now()) {
  if (job.state !== 'queued' || job.pid) return job;
  const due = j => j.deadlineAt && now >= j.deadlineAt && !j.deadlinePassedAt;
  const timedOut = j => j.queueUntil && now >= j.queueUntil;
  if (!due(job) && !timedOut(job) && !fs.existsSync(cancelFile(job.id))) return job;
  let ended = false;
  const result = update(job.id, cur => {
    if (cur.state !== 'queued' || cur.pid) return null;
    const deadline = due(cur) && cur.onDeadline === 'cancel';
    const cancelled = deadline || fs.existsSync(cancelFile(cur.id));
    if (!cancelled && !timedOut(cur)) return due(cur) ? { ...cur, deadlinePassedAt: now } : null;
    ended = true;
    return { ...cur, state: cancelled ? 'cancelled' : 'failed', code: cancelled ? 'cancelled' : 'busy',
      isError: !cancelled, finishedAt: now, ...(deadline ? { deadlineCancelled: now } : {}),
      report: deadline ? '[relay] DEADLINE PASSED: Relay cancelled this job while queued.'
        : cancelled ? 'Cancelled while queued.' : 'BUSY: the background wait limit expired before a worker could start.' };
  });
  if (ended) notifyFinished(result).catch(() => {});
  return result || job;
}

// The job's state right now, with its live run file (status, account, model, last line) while it runs. The one source
// of a job's state for every view (relay_poll, relay_wait, relay_status): the record's own state stays "queued" until
// the job finishes or parks; only the run file says whether its worker runs, waits or runs the post checks.
// `runs` (memory.listRuns()) may be passed in when viewing many jobs at once.
function view(job, runs = null) {
  job = settleIfOrphaned(job);
  const v = { ...job };
  if (FINISHED.has(job.state) || job.state === 'parked') return v;
  const run = (runs || memory.listRuns()).find(r => job.pid ? r.pid === job.pid : !r.pid && r.jobId === job.id);
  // Until a worker takes it, a job is on no account: the record's account is where its session ran last (a parked
  // job's wake), not where it waits. It is shown as lastAccount.
  const noWorker = () => { if (v.account) v.lastAccount = v.account; v.account = null; };
  if (!run || run.deferred) { v.state = 'queued'; noWorker(); return v; }
  if (run.account) v.account = run.account;
  if (run.model) v.model = run.model;
  if (run.effort != null) v.effort = run.effort;
  if (run.lastLine) v.lastLine = run.lastLine;
  v.state = run.status !== 'waiting' ? 'running' : /^Waiting for another worker changing/.test(run.lastLine || '') ? 'waiting for folder' : 'waiting for worker';
  // the worker has exited and Relay runs the project's post checks: no worker slot is held meanwhile
  if (run.phase === 'checks') { v.state = 'running checks'; if (run.ranOn) v.account = run.ranOn; }
  else if (v.state !== 'running') noWorker();
  if (v.state === 'waiting for worker' && run.waitReason) v.waitReason = run.waitReason;
  if (run.waitingUntil) v.waitingUntil = run.waitingUntil;
  if (run.queuePos && v.state === 'waiting for worker') v.queuePos = run.queuePos;
  if (run.folderPos && v.state === 'waiting for folder') v.queuePos = run.folderPos;
  return v;
}

const dur = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 3600 ? `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m` : s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${s}s`;
};
const priorityOf = (j) => (j && (j.priority || (j.request && j.request.priority))) || 'normal';
const accountLabel = (name) => {
  if (!name) return '';
  const a = store.get(name);
  return a ? a.email || a.name : name;
};

// The report as relay_poll / relay_wait show it: the worker's own text in full, Relay's checks section shortened to
// about 8 KB (a project with many checks can add hundreds of KB; the full section stays in the job record).
function reportView(v) {
  if (!v.report) return '(no report)';
  return require('./project').capChecks(v.report, v.checks, { fullPath: jobFile(v.id) });
}

// What in a job needs the leader's action: its flags (CHECKS_FAILED, CHECKS_INCOMPLETE, ISOLATION BREACH, PROTECTED
// PATH CHANGED, WRITE_PATHS_VIOLATED, OUTPUT_NOT_SAVED, too_many_wakes, LOCAL_HEAVY_COMPUTE), a Codex guard_violation,
// processes left running after the job ended (LOCAL_ORPHANS), changes by
// others in protected paths during the job ("K in protected paths", K > 0), and a parked job's "6 wakes without
// progress". flagItems: all of them; needsAction: those
// not acknowledged with relay_ack (an ack older than the segment that last raised the item does not count).
function flagItems(v) {
  if (!v) return [];
  const out = [...(v.flags || [])];
  if (v.code === 'job_auth_env') out.push(AUTH_ENV_ITEM);
  for (const code of ['guard_violation', 'too_many_wakes']) if (v.code === code && !out.includes(code)) out.push(code);
  if (Number(v.concurrentProtected) > 0) out.push(`${v.concurrentProtected} in protected paths`);
  // a parked job whose last wakes found nothing new (core/probe.js): it keeps sleeping, with a longer timer
  if (!FINISHED.has(v.state) && Number(v.noProgress) >= require('./probe').NO_PROGRESS_FLAG) out.push(require('./probe').NO_PROGRESS_ITEM);
  // a park that asked for the project's probe but named no run ids: nothing is watched
  if (v.state === 'parked' && v.noRunIds) out.push(require('./probe').NO_IDS_ITEM);
  // a park whose watch probe has been blind (failing, no project probe to take over) for over 2 h
  if (require('./probe').blindTooLong(v)) out.push(require('./probe').PROBE_BLIND_ITEM);
  // processes the job left running on this computer after it ended (core/localcompute.js; LOCAL_HEAVY_COMPUTE itself
  // is one of its flags)
  if (require('./localcompute').orphansOpen(v)) out.push(require('./localcompute').ORPHANS);
  // deadline_min: the job was cancelled at its deadline, or ran (or still runs) past it
  if (deadlinePassed(v)) out.push(DEADLINE_ITEM);
  return out;
}
// The acknowledgement that resolves `item` in job `v` (the newest one), or null.
function ackOf(v, item) {
  const since = Number((v && v.flagAt && v.flagAt[item]) || 0);
  const acks = (v && Array.isArray(v.acks) ? v.acks : []).filter((a) => Array.isArray(a.flags) && a.flags.includes(item) && Number(a.at || 0) >= since);
  return acks.length ? acks[acks.length - 1] : null;
}
const needsAction = (v) => flagItems(v).filter((item) => !ackOf(v, item));
// The job's items with their state, for the views: [{ item, ack }] (ack null = still needs action).
const flagStates = (v) => flagItems(v).map((item) => ({ item, ack: ackOf(v, item) }));
// "CHECKS_FAILED, OUTPUT_NOT_SAVED (resolved: false positive ...)": every item, the acknowledged ones marked.
function flagsLabel(v, { reasonChars = 80 } = {}) {
  return flagStates(v).map(({ item, ack }) => (ack ? `${item} (resolved${reasonChars ? `: ${clipText(ack.resolution, reasonChars)}` : ''})` : item)).join(', ');
}
const clipText = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
// One line listing them for every job in `views` that has any ('' when none): put at the top of poll/wait/status.
// A parked job whose wake is overdue (see isOverdue) is listed too: "wake overdue by N min" (no relay_ack: it leaves
// the line once it wakes).
function needsActionLine(views, now = Date.now(), caller = leaders.resolve()) {
  let others = 0;
  const seen = new Set();
  const parts = (views || []).filter(Boolean).filter((v) => !seen.has(v.id) && seen.add(v.id))
    .map((v) => ({ v, what: [...needsAction(v), ...(isOverdue(v, now) ? [`wake overdue by ${Math.round(overdueMs(v, now) / 60000)} min`] : [])] })).filter((x) => x.what.length)
    .filter(({ v, what }) => { if (leaders.owner(v) === caller) return true; others += what.length; return false; })
    .map(({ v, what }) => `${v.id}${v.title ? ` "${String(v.title).slice(0, 40)}"` : ''}: ${what.join(', ')}`);
  if (others) parts.push(others + ' item(s) belonging to other leaders');
  return parts.length ? `Needs action: ${parts.join('; ')}. (Resolved one? relay_ack records it.)` : '';
}

// The follow-up of a job (then): its id and state, or why it was not started, or that it will start.
function followUpLines(v) {
  const r = v.request || {};
  if (v.dialogueResult) return [JSON.stringify(v.dialogueResult, null, 2)];
  if (v.followUp && v.followUp.id) {
    const c = read(v.followUp.id);
    const cv = c ? view(c) : null;
    return [`Follow-up: job ${v.followUp.id} (agent ${v.followUp.agent || 'claude'}) ${cv ? cv.state : 'unknown'}${cv && cv.title ? ` "${cv.title}"` : ''}, started with this job's results. relay_wait on this job's id returns when the follow-up finishes too.`];
  }
  if (v.followUp && v.followUp.skipped) return [`Follow-up: not started: ${v.followUp.skipped}.`];
  if (r.then && !FINISHED.has(v.state)) return [`Then: a ${r.then.agent || 'claude'} job starts with this job's results when it ends${r.then.on === 'success' ? ' (only if it succeeds)' : ' (also if it fails)'}.`];
  return [];
}

// Older callers can pass a JSON-encoded string as the argument value.
const fullDetail = (detail) => typeof detail === 'string' && /^\s*(?:full|"full")\s*$/i.test(detail);

function briefChecks(checks) {
  if (!checks?.length) return [];
  const lines = [];
  let passed = 0;
  let skipped = 0;
  for (const c of checks) {
    const incomplete = c.incomplete || c.capped || c.notRun;
    if (incomplete || (!c.ok && !c.skipped)) {
      const reason = incomplete ? c.skipped || 'time cap' : c.timedOut ? 'timed out' : `exit ${c.code ?? '?'}`;
      lines.push(`${incomplete ? 'INCOMPLETE' : 'FAILED'}: ${clipText(c.name, 150)}${c.file ? ` (${clipText(c.file, 200)})` : ''}: ${clipText(reason, 200)}`);
    } else if (c.skipped) skipped++;
    else passed++;
  }
  return [`Post-checks: ${passed} passed, ${skipped} skipped.`, ...lines];
}

const flagReasons = {
  CHECKS_FAILED: 'A project post-check failed.',
  CHECKS_INCOMPLETE: 'Some project post-checks could not finish.',
  'PROTECTED PATH CHANGED': 'A protected path changed.',
  WRITE_PATHS_VIOLATED: 'Files changed outside the allowed paths.',
  READ_ONLY_VIOLATED: 'The read-only job changed files.',
  DENIED_COMMAND: 'The worker attempted a denied command.',
  'ISOLATION BREACH': 'The worker accessed a hidden path.',
  too_many_wakes: 'The job reached its scheduled wake limit.',
  guard_violation: 'The worker failed its sandbox guard.',
  LOCAL_HEAVY_COMPUTE: 'Local processes exceeded the compute limit.',
  LOCAL_ORPHANS: 'Worker processes remained after the job ended.',
};

function pinLabels(v) {
  const account = v.pinnedAccount || v.request?.account;
  const model = v.pinnedModel || v.request?.model;
  return [account && `pinnedAccount ${account}`, model && `pinnedModel ${model}`].filter(Boolean);
}

function briefResult(v, elapsed, parkedEvent) {
  const project = require('./project');
  const summary = v.relaySummary || (!v.summaryNote && project.parseSummary(v.report).summary);
  const header = [`## Job ${v.id}`, `${v.state.toUpperCase()}${v.state !== 'done' && v.code && v.code !== v.state && v.code !== 'parked' ? ` (${v.code})` : ''}`, flagsLabel(v), 'owner ' + leaders.owner(v), v.title && `"${v.title}"`,
    ...pinLabels(v), v.account && `account ${accountLabel(v.account)}`, (v.model || v.request?.model) && `model ${v.model || v.request.model}`,
    v.effort && `effort ${v.effort}`, `${parkedEvent ? 'elapsed' : 'took'} ${elapsed}`].filter(Boolean).join(' · ');
  const lines = [header];
  if (parkedEvent) {
    lines.push(`Parked until ${park.localTime(v.wakeAt)}`, `Park plan: ${clipText([v.parkCheck, v.parkNote].filter(Boolean).join(' · '), 400)}`,
      v.probe ? clipText(probeLine(v.probe), 480) : 'Watch probe: none.');
  }
  if (summary) lines.push(project.summaryLine(summary).replace(/\s+/g, ' '));
  else if (!parkedEvent) lines.push((v.reportPreview || v.report || '(no report)').slice(0, 1500));
  if (parkedEvent) return lines.join('\n');
  const localReasons = require('./localcompute').describeLines(v);
  for (const item of needsAction(v)) {
    const local = localReasons.find((line) => line.startsWith(item + ':'));
    let reason = flagReasons[item] || 'See the job record.';
    if (local) reason = local.slice(item.length + 1);
    else if (item === 'OUTPUT_NOT_SAVED') reason = v.outputError || 'Relay could not save the requested report.';
    else if (item.endsWith('in protected paths')) reason = 'Concurrent changes touched protected paths.';
    else if (item === 'CHECKS_INCOMPLETE' && v.checksNote) reason = v.checksNote;
    else if (item === 'PROTECTED PATH CHANGED' || item === 'WRITE_PATHS_VIOLATED') {
      const paths = (v.violations || []).filter((x) => Boolean(x.protected) === (item === 'PROTECTED PATH CHANGED'));
      if (paths.length) reason += ' ' + paths.slice(0, 3).map((x) => x.path).join(', ');
    }
    lines.push(`${item}: ${clipText(reason, 240)}`);
  }
  lines.push(...briefChecks(v.checks));
  if (v.tokens) lines.push(`Tokens (as ${v.provider || v.request?.agent || 'claude'} reported them): ${require('./tokens').fmt(v.tokens)}.`);
  if (v.pruned) return [...lines, ...followUpLines(v), 'Full report expired.'].join('\n');
  lines.push(...followUpLines(v), `Full report: ${jobFile(v.id)}`, `relay_poll {job_ids:["${v.id}"], detail:"full"} for the full report`);
  return lines.join('\n');
}

// The tools select brief by default. Internal callers keep their existing detailed view.
function describe(v, { withReport = true, detail = 'full', parkedEvent = newPark(v) } = {}) {
  const r = v.request || {};
  const elapsed = dur((v.finishedAt || Date.now()) - (v.createdAt || Date.now()));
  if (v.pruned || (!fullDetail(detail) && (FINISHED.has(v.state) || parkedEvent))) return briefResult(v, elapsed, parkedEvent);
  const bits = [
    'owner ' + leaders.owner(v), ...pinLabels(v),
    v.account ? `account ${accountLabel(v.account)}` : v.lastAccount ? `no worker yet (last ran on ${accountLabel(v.lastAccount)})` : '',
    r.sealed ? (r.web ? 'sealed with web' : 'sealed') : r.isolated ? 'isolated' : '',
    Array.isArray(v.writePaths) && v.writePaths.length ? `write only ${v.writePaths.join(', ')}` : '',
    v.outputFile ? `report → ${v.outputFile}` : '',
    `agent ${v.provider || r.agent || 'claude'}`,
    v.model || r.model ? `model ${v.model || r.model}` : '',
    v.effort || r.effort ? `effort ${v.effort || r.effort}` : '',
    `priority ${priorityOf(v)}${v.queuePos ? ` (#${v.queuePos} in line for ${v.state === 'waiting for folder' ? 'its folder' : 'a worker'})` : ''}`,
    v.via === 'panel' ? 'dispatched from the panel' : '',
    v.deadlineAt ? `deadline ${park.localTime(v.deadlineAt)} (${v.deadlineCancelled ? 'cancelled at it' : v.onDeadline === 'cancel' ? 'cancel' : 'flag'})` : '',
    !FINISHED.has(v.state) && v.notStarted && !v.pid ? `not started yet (${v.notStarted.why}); trying again at ${park.localTime(v.notStarted.nextAt)}` : '',
    !FINISHED.has(v.state) && v.state === 'queued' && !v.notStarted && v.queuedReason ? `queued: ${v.queuedReason}` : '',
    v.parentId ? `follow-up of job ${v.parentId}` : '',
    networkLabel(r.network),
    r.thread ? `thread "${r.thread}"` : 'one-off (no thread)',
    v.handoffs ? `handed off (${v.handoffs})` : '',
    v.context && v.context.tokens ? `context ${Math.round((100 * v.context.tokens) / (v.context.window || 200000))}%` : '',
    r.readOnly ? 'read-only' : '',
    `${FINISHED.has(v.state) ? 'took' : 'elapsed'} ${elapsed}`,
  ].filter(Boolean).join(' · ');
  const states = flagStates(v);
  const flags = (v.flags || []).length ? ` · ${v.flags.map((f) => (ackOf(v, f) ? `${f} (resolved)` : f)).join(' · ')}` : '';
  const lines = [`## Job ${v.id} · ${v.state.toUpperCase()}${flags}${v.title ? ` · "${v.title}"` : ''}`, bits];
  for (const { item, ack } of states) if (ack) lines.push(`${item}: resolved: ${clipText(ack.resolution, 500)} (relay_ack by ${ack.by || '?'}, ${park.localTime(ack.at)})`);
  if (fullDetail(detail) && v.handoffMetrics?.intervals?.length) { // only a job that handed off
    const { intervals } = v.handoffMetrics;
    lines.push(`Job handoffs: ${intervals.length}${intervals.map((h, i) => ` · #${i + 1}: ${h.calls ?? 'unknown'} work calls, ${h.noteChars} note chars`).join('')}`);
  }
  if (v.healthWarning) lines.push(v.healthWarning);
  lines.push(...require('./localcompute').describeLines(v));
  // The worker's structured summary, compact, before anything else (the full report follows unchanged).
  if ((FINISHED.has(v.state) || v.state === 'parked') && (v.relaySummary || v.summaryNote)) lines.push(require('./project').summaryLine(v.relaySummary, v.summaryNote));
  // the provider's own token count, and the follow-up job (then) after the summary
  if (v.tokens) lines.push(`Tokens (as ${v.provider || r.agent || 'claude'} reported them): ${require('./tokens').fmt(v.tokens)}.`);
  lines.push(...followUpLines(v));
  const mc = lastManual(v);
  if (mc) lines.push(manualLine(mc));
  if (v.lastWake && v.lastWake.wokeAt && v.lastWake.manual) lines.push(`Last check (${v.lastWake.wake}): a manual progress check${v.lastWake.by ? ` asked for by ${v.lastWake.by}` : ''}, woken ${park.localTime(v.lastWake.wokeAt)}${v.lastWake.scheduledAt ? ` (its scheduled wake was ${park.localTime(v.lastWake.scheduledAt)})` : ''}.`);
  else if (v.lastWake && v.lastWake.wokeAt) lines.push(`Last scheduled check (${v.lastWake.wake}): due ${park.localTime(v.lastWake.wakeAt)}, woken ${park.localTime(v.lastWake.wokeAt)} (${v.lastWake.lateMs > 60000 ? `${dur(v.lastWake.lateMs)} late` : 'on time'})${v.lastWake.revived ? ', by a revived runner' : ''}.`);
  if (v.state === 'parked' && isOverdue(v)) lines.push(`WAKE OVERDUE by ${dur(overdueMs(v))}: Relay starts a new runner for it at the next tray check or Relay call${v.lastRevive ? ` (last revive ${park.localTime(v.lastRevive.at)}${v.lastRevive.by ? ` by ${v.lastRevive.by}` : ''}: ${v.lastRevive.why})` : ''}.`);
  if (v.keepAwake && v.keepAwake.pid) lines.push(`Keeping the Mac awake for this job's wake (caffeinate pid ${v.keepAwake.pid}, ${v.keepAwake.phase || ''}; Settings › preventSleepForWakes).`);
  if (v.state === 'parked') {
    lines.push(`${v.wakeAt < Date.now() ? 'Parked, wake was due' : 'Parked until'} ${park.localTime(v.wakeAt)} (${v.wakeAt < Date.now() ? `${dur(Date.now() - v.wakeAt)} ago` : `in ${dur(v.wakeAt - Date.now())}`}); scheduled checks so far: ${v.wakes || 0} of at most ${park.maxWakes()}. On wake it checks: ${v.parkCheck || '?'}`);
    lines.push(...watchLines(v, fullDetail(detail)));
    if (fullDetail(detail)) lines.push('No worker is held while it is parked. relay_wait returns again when it finishes or parks again; relay_cancel stops it.');
    if (withReport && fullDetail(detail)) lines.push('', 'Latest report:', reportView(v));
    return lines.join('\n');
  }
  if (v.lastWake && v.lastWake.why) lines.push(`Last wake ${v.lastWake.wake}: ${v.lastWake.why}.`);
  if (!FINISHED.has(v.state) && v.wakes) lines.push(`Scheduled check ${v.wakes} in progress (the job parked before; its earlier reports are kept in the job record).`);
  if (!FINISHED.has(v.state) && v.lastLine) lines.push(`Last progress: ${v.lastLine}`);
  if (FINISHED.has(v.state) && v.wakes) lines.push(`Finished after ${v.wakes} scheduled check${v.wakes > 1 ? 's' : ''}.`);
  if (FINISHED.has(v.state) && withReport) lines.push('', reportView(v));
  if (FINISHED.has(v.state) && !withReport) lines.push(`Its full report: relay_poll (job_ids: ["${v.id}"], detail: "full"). The follow-up got a compact version of it.`);
  return lines.join('\n');
}

function probeLine(p) {
  const last = p.last;
  const state = p.status === 'active' ? 'watching' : `stopped (${p.stopWhy || p.status}); the timer wakes it`;
  return `Watch probe (${state}): \`${String(p.cmd).slice(0, 200)}\`, every ${dur(p.intervalMs)}; ${p.count || 0} run${p.count === 1 ? '' : 's'} so far${last ? `, last ${park.localTime(last.at)}: exit ${last.exit}${last.counts ? `, ${['queued', 'running', 'ended'].filter((k) => last.counts[k]).map((k) => `${last.counts[k]} ${k}`).join(', ') || 'no run states read'}` : ''}${p.failures ? `, ${p.failures} failure${p.failures === 1 ? '' : 's'} in a row` : ''}` : ''}.`;
}

// A parked job's watch probe and park plan, for relay_poll (and the queue waits its project's probes saw).
function watchLines(v, showQueue = true) {
  const out = [];
  const p = v.probe;
  if (v.parkNote) out.push(`Park plan: ${v.parkNote}`);
  if (p) {
    const last = p.last;
    out.push(probeLine(p));
    // a non-zero exit is a reading, not a failure: its last output line shows whether the probe itself is broken
    const tail = last && last.exit !== 0 ? String(last.out || '').trim().split('\n').pop() : '';
    if (tail) out.push(`Probe output (exit ${last.exit}), last line: ${clipText(tail, 200)}`);
    if (p.lastFail && (p.failures || p.transient)) out.push(`Last probe failure (${p.lastFail.kind === 'transient' ? 'connection' : 'command'}): ${clipText(p.lastFail.reason || p.lastFailure, 200)}${p.transient ? `; ${p.transient} connection failure${p.transient === 1 ? '' : 's'} in a row, retrying with backoff` : ''}`);
    else if (p.lastFailure && p.failures) out.push(`Last probe failure: ${clipText(p.lastFailure, 200)}`);
  }
  if (require('./probe').blindNow(v)) out.push(`Probe blind: ${clipText(v.probeBlind.reason, 200)} (since ${park.localTime(v.probeBlind.since)}); the timer wakes it at ${park.localTime(v.wakeAt)}.${v.probeBlind.source === 'worker' ? ' No project watch_probe took over (docs/project-config.md, watch_probe).' : ''}`);
  if (v.probeSwitch) out.push(`Watch command replaced: ${v.probeSwitch.why}; now watching with the project's probe \`${clipText(v.probeSwitch.to, 200)}\`.`);
  if (Number(v.noProgress) > 0) out.push(`Wakes in a row without progress: ${v.noProgress}${Number(v.noProgress) >= require('./probe').BACKOFF_FROM ? ' (the timer grows 1.5× per wake from the 2nd)' : ''}.`);
  if (!showQueue) return out;
  try {
    const qs = require('./probe').queueStats(v.cwd);
    if (qs.n) out.push(`Project ${require('./probe').queueLine(qs)}.`);
  } catch { /* no stats */ }
  return out;
}

// The detached runner for one job: its own log file, no stdin from the caller, so it outlives whoever started it.
function spawnRunner(id, env = process.env) {
  fs.mkdirSync(dir(), { recursive: true });
  let fd = null;
  try {
    fd = fs.openSync(logFile(id), 'a');
    // From the tray app (Electron) the same binary runs the runner as plain Node.
    const runEnv = process.versions.electron ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env;
    const child = spawn(process.execPath, [RUNNER, id], { detached: true, stdio: ['ignore', fd, fd], env: runEnv, windowsHide: true, cwd: dir() });
    child.on('error', err => logLine(id, 'runner launch failed: ' + err.message));
    child.unref();
    return child;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* the child has its own copy */ } }
  }
}

// Is this job's runner still there? The pid alone could have been reused after a restart: on macOS / Linux its
// command line must also be this job's runner.
function runnerAlive(job) {
  if (!job || !job.pid || !fslock.alive(job.pid)) return false;
  if (process.platform === 'win32') return true;
  try {
    const cmd = execFileSync('ps', ['-p', String(job.pid), '-o', 'command='], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
    return cmd.includes('job-runner') && cmd.includes(job.id);
  } catch (e) {
    return e.status !== 1; // ps exits 1 when there is no such process; any other trouble: assume it is alive
  }
}

// How long past its wake time a parked job may still be parked before Relay calls it overdue: its runner checks the
// wall clock every 30 s, and after the computer wakes from sleep a pending timer fires at once.
const overdueGraceMs = () => Number(process.env.RELAY_OVERDUE_GRACE_MS || 3 * 60000);
// ms a parked job is past its wake time (0 when it is not parked or not due yet).
const overdueMs = (j, now = Date.now()) => (j && j.state === 'parked' && Number(j.wakeAt) ? Math.max(0, now - Number(j.wakeAt)) : 0);
const isOverdue = (j, now = Date.now()) => overdueMs(j, now) > overdueGraceMs();
// One line in the job's log file (the runner's own lines look the same), for what others did to the job.
function logLine(id, msg) {
  try { fs.appendFileSync(logFile(id), `[relay-job ${id}] ${new Date().toISOString()} ${msg}\n`); } catch { /* only a note */ }
}

// A parked job gets a new runner (under the record's lock: two callers never start two runners) when
//   - it has none, or its runner is gone (a restart, a crash); or
//   - its runner is alive but the wake is overdue (more than overdueGraceMs past wakeAt) and nothing just happened that
//     explains it: that runner was not started, handed over or revived within the grace time, and the computer did not
//     just wake (resumedAt, from the tray app's clock-jump check: the runner's own timer fires within a moment then).
//     Such a runner is stuck: it is killed with SIGKILL (SIGTERM would cancel the job) and replaced.
// by: who revives ('tray', 'tray (system wake)', 'tool call'), kept in the record and the job's log.
function reviveOne(job, env = process.env, { by = '', resumedAt = 0 } = {}) {
  let started = false;
  let why = '';
  try {
    update(job.id, (cur) => {
      if (cur.state !== 'parked') return null;
      const now = Date.now();
      const late = overdueMs(cur, now);
      if (runnerAlive(cur)) {
        const fresh = Math.max(Number(cur.runnerStartedAt) || 0, Number(cur.handedOverAt) || 0, Number(cur.revivedAt) || 0, Number(resumedAt) || 0);
        if (!(late > overdueGraceMs() && now - fresh > overdueGraceMs())) return null;
        const ours = !paths.windows || windowsRunner(cur.pid, cur.id);
        if (ours) { try { process.kill(cur.pid, 'SIGKILL'); } catch { /* gone meanwhile */ } }
        why = ours ? `its runner (pid ${cur.pid}) was alive but had not woken it ${Math.round(late / 60000)} min after the wake time; killed and replaced`
          : `the overdue runner's identity could not be confirmed. Started a replacement without killing pid ${cur.pid}`;
      } else {
        why = cur.pid ? `its runner (pid ${cur.pid}) was gone` : 'it had no runner';
      }
      const child = spawnRunner(cur.id, env);
      started = true;
      return { ...cur, pid: child.pid, revivedAt: now, revives: (cur.revives || 0) + 1, lastRevive: { at: now, by: by || null, why, overdueMs: late } };
    });
  } catch { /* the next call tries again */ }
  if (started) logLine(job.id, `revived${by ? ` by ${by}` : ''}: ${why}`);
  return started;
}
function reviveParked(env = process.env, opts = {}) {
  let n = 0;
  for (const j of listParked()) if (reviveOne(j, env, opts)) n++;
  return n;
}

// A fingerprint of the code on disk: every file under src/ (names and contents). A parked runner takes it when it
// starts and compares it while it sleeps; a promotion changes it.
const SRC_DIR = path.join(__dirname, '..');
function codeHash(root = SRC_DIR) {
  const h = crypto.createHash('sha1');
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!e.isFile()) continue;
      h.update(`${path.relative(root, p)}\0`);
      try { h.update(fs.readFileSync(p)); } catch { h.update('(unreadable)'); }
      h.update('\0');
    }
  };
  walk(root);
  return h.digest('hex').slice(0, 16);
}

// A parked job's runner hands the job to a fresh runner process, which loads the code on disk now (job-runner.js
// sleeps in one process but every wake runs in a new one). Under the record's lock and only while `fromPid` still owns
// the parked job: the new pid is in the record before the lock is released, so a reviver (reviveOne) sees a live
// runner and starts none, and a new runner that dies leaves a dead pid that the next reviver replaces. The old runner
// must leave once this returns a child. Returns { child, job }: child null = not handed over (job = the record now).
// Throws when the new process cannot be started (the record is then unchanged and the caller still owns the job).
function handOver(id, fromPid = process.pid, env = process.env) {
  let child = null;
  const job = update(id, (cur) => {
    if (cur.state !== 'parked' || cur.pid !== fromPid) return null;
    child = spawnRunner(cur.id, env);
    return { ...cur, pid: child.pid, handovers: (cur.handovers || 0) + 1, handedOverAt: Date.now() };
  });
  return { child, job };
}

// How a park really sleeps (core/probe.js): the watch probe it uses, the fallback timer, the 55-minute cache cap, the
// backoff after wakes without progress. cur: the record before this segment's result; merged: with its meta.
function planPark(cur, merged, out, now = Date.now()) {
  const probeMod = require('./probe');
  // wakes in a row without progress: only a segment that was a wake counts (manual checks count neither way)
  const wasWake = (cur.wakes || 0) > 0 && cur.lastWake && cur.lastWake.wake === cur.wakes;
  const progress = wasWake ? probeMod.madeProgress(cur, out) : true;
  const noProgress = progress === null ? Number(cur.noProgress) || 0 : progress ? 0 : (Number(cur.noProgress) || 0) + 1;
  let config = null;
  let configNote = '';
  try { const pc = require('./project').loadConfig(merged.cwd || cur.cwd); if (pc.error) configNote = pc.error; else config = pc.config; } catch (e) { configNote = e.message; }
  // run ids: the park line's runs:, the relay-summary run_ids, and what the project's run_id_pattern finds in the report
  const pattern = config && config.watchProbe ? config.watchProbe.runIdPattern : null;
  const ids = [...(merged.relaySummary && Array.isArray(merged.relaySummary.run_ids) ? merged.relaySummary.run_ids : []), ...probeMod.idsFromText(out.text, pattern)];
  const r = probeMod.resolve({ park: out.park, config, summaryRunIds: ids, job: merged });
  // watch: project without any run id: nothing to probe; said in the note and as a Needs action item
  const noRunIds = !!(r.off && /needs run ids/.test(r.why || '') && out.park.watch && /^(project|default)$/i.test(String(out.park.watch).trim()));
  const spec = r.probe || null;
  const plan = probeMod.planMinutes({ declared: out.park.minutes, probe: spec, noProgress });
  const timer = probeMod.planMinutes({ declared: out.park.minutes, probe: null, noProgress }); // if the probe gives up
  const wakeAt = now + plan.minutes * park.minuteMs();
  const probe = spec ? {
    ...spec, status: 'active', since: now, intervalMs: probeMod.secMs(spec.intervalSec), timeoutMs: spec.timeoutSec * 1000,
    timerAt: now + timer.minutes * park.minuteMs(), last: null, first: null, failures: 0, count: 0, queuedSince: {},
  } : null;
  const notes = [...plan.notes];
  if (spec) notes.push(`watching with \`${spec.cmd.length > 120 ? `${spec.cmd.slice(0, 119)}…` : spec.cmd}\` (${spec.source === 'project' ? 'the project\'s watch_probe' : 'the worker\'s watch: command'}) every ${Math.round(spec.intervalSec / 60 * 10) / 10} min, no model call`);
  else if (r.refused) notes.push(`not watching: ${r.why}`);
  else if (out.park.watch || out.park.runs) notes.push(`not watching: ${r.why}`);
  if (configNote && (out.park.watch || out.park.runs)) notes.push(`project config not usable: ${configNote.slice(0, 200)}`);
  if (noProgress >= probeMod.NO_PROGRESS_FLAG) notes.push(`${noProgress} wakes in a row without progress: needs action`);
  const note = `woken by ${park.localTime(wakeAt)} (${plan.minutes} min; the worker asked for ${out.park.minutes})${notes.length ? `: ${notes.join('; ')}` : ''}.`;
  return { wakeAt, minutes: plan.minutes, probe, noProgress, note, noRunIds, raised: noProgress >= probeMod.NO_PROGRESS_FLAG && (Number(cur.noProgress) || 0) < probeMod.NO_PROGRESS_FLAG };
}

// The job record after a segment that ended with a valid RELAY_PARK line.
function parkedRecord(cur, out) {
  const now = Date.now();
  const merged = withMeta(cur, out);
  const plan = planPark(cur, merged, out, now);
  const item = require('./probe').NO_PROGRESS_ITEM;
  const report = `${out.text}\n\n[relay] Park: ${plan.note}`;
  return {
    ...merged, state: 'parked', wakeAt: plan.wakeAt, wakeDueAt: null, parkCheck: out.park.check, parkMinutes: plan.minutes, parkAsked: out.park.minutes, parkedAt: now,
    sessionId: out.sessionId || cur.sessionId || null, account: out.accountName || cur.account || null, model: out.model || cur.model || null,
    provider: out.provider || cur.provider, report, code: 'parked', lastLine: '',
    files: [...new Set([...(cur.files || []), ...(out.files || [])])],
    probe: plan.probe, wakeWhy: null, wakeTrigger: null, noProgress: plan.noProgress, parkNote: plan.note, noRunIds: plan.noRunIds, probeSwitch: null,
    ...(plan.raised || plan.noRunIds ? { flagAt: { ...(merged.flagAt || {}), ...(plan.raised ? { [item]: now } : {}), ...(plan.noRunIds ? { [require('./probe').NO_IDS_ITEM]: now } : {}) } } : {}),
    history: [...(cur.history || []), { at: now, state: 'parked', wake: cur.wakes || 0, account: out.accountName || null, wakeAt: plan.wakeAt, minutes: plan.minutes, asked: out.park.minutes, ...(plan.probe ? { probe: plan.probe.cmd } : {}), noProgress: plan.noProgress, report }],
  };
}

// relay_run whose worker parked: the job carries on as a background job (a detached runner sleeps until wakeAt).
function adoptParked(req, out, { env = process.env, detail = 'full' } = {}) {
  const id = req.jobId || newId();
  const cwd = path.resolve(req.cwd);
  const base = {
    id, state: 'queued', request: req, cwd, project: path.basename(cwd), title: req.title ? String(req.title).replace(/\s+/g, ' ').trim().slice(0, 60) : require('./workers').deriveTitle(req.task),
    provider: out.provider || 'claude', priority: (out.meta && out.meta.priority) || 'normal', createdAt: Date.now(), pid: null, log: logFile(id), wakes: 0, fromRun: true,
    ...(out.meta && out.meta.deadlineAt ? { deadlineAt: out.meta.deadlineAt, onDeadline: out.meta.onDeadline || 'flag' } : {}),
  };
  const job = { ...parkedRecord(base, out), parkSeenAt: Date.now() + 1 }; // the leader reads this park right now
  out = { ...out, park: { ...out.park, wakeAt: job.wakeAt } };
  write(job);
  let note = '';
  try {
    const child = spawnRunner(id, env);
    update(id, (cur) => ({ ...cur, pid: child.pid }));
  } catch (e) {
    note = ` (its runner could not be started now: ${e.message}; the next Relay call starts it)`;
  }
  notifyFinished(job).catch(() => {});
  return {
    id,
    text: !fullDetail(detail) ? [needsActionLine([job]), describe(job, { detail, parkedEvent: true }), note.trim()].filter(Boolean).join('\n') : `${out.text}\n\n[relay] Park: ${job.parkNote}\nPARKED until ${park.localTime(out.park.wakeAt)}, job id ${id}; collect with relay_poll/relay_wait (job_ids: ["${id}"])${note}. ` +
      'It continues as a background job: at that time the worker resumes this session by itself, and the results also land in the project ledger (relay_ledger) and relay_status.',
  };
}

// ---- manual progress checks (the panel's "Check progress" button on a worker card, and relay_wake) ----
// A parked job is woken NOW, through the normal wake path: its wake time becomes now, and a fresh runner (the code on
// disk now) takes the job (a sleeping runner is replaced: killed with SIGKILL, as reviveOne does for a stuck one;
// SIGTERM would cancel the job). That runner wakes it like a scheduled check (session carried to the account that
// resumes it, wake prompt; a manual check's prompt asks for a short progress line first), marks the wake "manual" in
// wakeLog and keeps the check in the record (manualChecks: requested -> running -> done, with its short report).
// When it ends the tray app shows a system notification with that short report.
const MANUAL_KEEP = 20;
const lastManual = (v) => (v && Array.isArray(v.manualChecks) && v.manualChecks.length ? v.manualChecks[v.manualChecks.length - 1] : null);
function manualLine(mc) {
  const who = mc.by ? ` by ${mc.by}` : '';
  if (mc.state === 'done') return `Manual progress check (wake ${mc.wake || '?'}, asked for${who} ${park.localTime(mc.at)}, ${mc.outcome || 'done'} ${park.localTime(mc.finishedAt || mc.at)}): ${mc.short || '(no report)'}`;
  if (mc.state === 'running') return `Manual progress check (wake ${mc.wake || '?'}, asked for${who} ${park.localTime(mc.at)}): running now.`;
  if (mc.state === 'waiting') return `Manual progress check (asked for${who} ${park.localTime(mc.at)}): ${mc.note || 'waiting for a worker'}.`;
  return `Manual progress check asked for${who} ${park.localTime(mc.at)}: starting.`;
}
// The short report of a check: the worker's "Progress:" line if it wrote one, else the first plain paragraph of its
// report (no headings, no relay-summary block, no park line), at most `n` characters.
function shortReport(text, n = 220) {
  const body = park.stripParkLine(String(text || '').replace(/```[ \t]*relay-summary[\s\S]*?```/g, ''));
  const lines = body.split('\n').map((l) => l.trim());
  const prog = lines.find((l) => /^\**\s*(progress|进度)\s*\**\s*[:：]/i.test(l));
  const pick = prog ? prog.replace(/^\**\s*(progress|进度)\s*\**\s*[:：]\s*\**\s*/i, '')
    : (body.split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && !/^(#|\[relay\]|```|\|)/.test(p)) || '');
  return clipText(pick.replace(/[*_`#>]/g, ''), n);
}
// Wakes the given parked jobs now. by: who asked ("the panel", the leader's e-mail). Returns [{ id, ok, why }].
function wakeNow(ids, { by = '', env = process.env } = {}) {
  const out = [];
  for (const id of [...new Set((ids || []).map(String))]) {
    let res = null;
    try {
      update(id, (cur) => {
        if (cur.state !== 'parked') { res = { id, ok: false, why: FINISHED.has(cur.state) ? `already ${cur.state}` : 'not parked: it is running or being checked right now' }; return null; }
        const now = Date.now();
        let replaced = '';
        if (runnerAlive(cur) && (!paths.windows || windowsRunner(cur.pid, cur.id))) {
          try { process.kill(cur.pid, 'SIGKILL'); replaced = ` (its sleeping runner, pid ${cur.pid}, replaced)`; } catch { /* gone meanwhile */ }
        }
        const child = spawnRunner(cur.id, env);
        const entry = { at: now, by: by || null, account: cur.account || null, scheduledAt: cur.wakeAt || null, state: 'requested' };
        res = { id, ok: true, title: cur.title || '', account: cur.account || null, scheduledAt: cur.wakeAt || null, why: `woken now${replaced}` };
        return {
          ...cur, wakeAt: now, wakeDueAt: null, pid: child.pid, handedOverAt: now, handovers: (cur.handovers || 0) + 1,
          manualWake: { at: now, by: by || null, scheduledAt: cur.wakeAt || null },
          manualChecks: [...(Array.isArray(cur.manualChecks) ? cur.manualChecks : []), entry].slice(-MANUAL_KEEP),
        };
      });
    } catch (e) {
      res = { id, ok: false, why: `could not wake it: ${(e && e.message) || e}` };
    }
    if (!res) res = read(id) ? { id, ok: false, why: 'not parked' } : { id, ok: false, why: 'no such job' };
    if (res.ok) logLine(id, `manual progress check${by ? ` asked for by ${by}` : ''}: woken now (scheduled for ${res.scheduledAt ? new Date(res.scheduledAt).toISOString() : '?'})`);
    out.push(res);
  }
  return out;
}
// The parked jobs that last ran on an account (name or e-mail): what "Check progress" on its card wakes.
function parkedOn(account) {
  const want = String(account || '').trim().toLowerCase();
  const acct = store.load().find((a) => a.name.toLowerCase() === want || (a.email || '').toLowerCase() === want) || null;
  return { acct, jobs: acct ? listParked().filter((j) => j.account === acct.name).sort((a, b) => (a.wakeAt || 0) - (b.wakeAt || 0)) : [] };
}

// ---- relay_wake ----
// The leader window wakes parked jobs now for a progress check (by job ids, or every parked job of one worker).
// Worker sessions (Relay's own runs, RELAY_TAKEOVER set) are refused.
function wake({ job_ids: ids, account, force } = {}, { env = process.env } = {}) {
  if (env.RELAY_TAKEOVER) return { text: 'relay_wake refused: this is a Relay worker session. Only the leader window can wake parked jobs.', isError: true };
  const hasIds = Array.isArray(ids) && ids.length;
  if (!hasIds && !account) return { text: 'relay_wake needs job_ids (parked jobs) or account (a worker\'s e-mail or name: wakes every job parked on it).', isError: true };
  let target = hasIds ? ids.map(String) : [];
  let head = '';
  if (!hasIds) {
    const { acct, jobs: parked } = parkedOn(account);
    if (!acct) return { text: `No Relay account "${account}" (relay_status lists them).`, isError: true };
    if (!parked.length) return { text: `${acct.email || acct.name} has no parked jobs: nothing to wake.`, woken: [] };
    target = parked.filter(j => force === true || leaders.owner(j) === leaders.resolve(env)).map((j) => j.id);
    head = `${acct.email || acct.name}: ${parked.length} parked job${parked.length > 1 ? 's' : ''}.`;
  }
  const denied = checkOwners(target, env, force, 'relay_wake');
  if (denied) return denied;
  if (!target.length) return { text: 'No parked jobs owned by ' + leaders.resolve(env), woken: [] };
  const res = wakeNow(target, { by: callerIdentity(env), env });
  const ok = res.filter((r) => r.ok);
  const lines = [
    ...(head ? [head] : []),
    ...res.map((r) => (r.ok ? `Job ${r.id}${r.title ? ` "${r.title}"` : ''}: woken now for a progress check (its scheduled wake was ${r.scheduledAt ? park.localTime(r.scheduledAt) : '?'}).` : `Job ${r.id}: not woken: ${r.why}.`)),
  ];
  if (ok.length) lines.push('', `Each check resumes the job's own session now (a fresh runner, the session carried to the worker that takes it) and reports its progress; the tray app shows a notification with the short report when it ends. Collect the reports with relay_wait (job_ids: ${JSON.stringify(ok.map((r) => r.id))}) or relay_poll: a check that parks again or finishes counts as an event.`);
  return { text: lines.join('\n'), woken: ok.map((r) => r.id), isError: !ok.length && hasIds };
}

async function workflowRequest(args, ownerLeader) {
  const plan = require('./workflows').compile(args);
  if (plan.dialogue) plan.args.web = args.web;
  if (booleanOption(args.sealed)) {
    if (args.read_only != null && !booleanOption(args.read_only)) throw Error('A sealed job is read-only. Omit read_only or set it to true.');
    // Dialogue compilation replaces the outer request with its first participant.
    // Keep the boundary for both participants, including later turns.
    if (plan.dialogue) {
      if ([plan.args, plan.args.then].some(p => !p.read_only || p.scope?.length || p.write_paths?.length))
        throw Error('A sealed dialogue requires read-only participants without scope or write_paths.');
      Object.assign(plan.args, { sealed: true, hide_paths: args.hide_paths, scope: args.scope, write_paths: args.write_paths, network: args.network });
    }
  }
  const req = { ...workerRequest(plan.args), ownerLeader };
  if (plan.remaining) {
    req.remaining = plan.remaining;
    req.originalGoal = args.dialogue?.task || args.task;
    req.dialogue = plan.dialogue;
    const fu = require('./followup');
    let parent = fu.childRequest(req.then, { cwd: req.cwd, parent: req });
    for (const step of plan.remaining) {
      const checked = await fu.checkThen(step, { ...parent, ownerLeader, force: req.force });
      if (checked.error) throw Error(checked.error);
      parent = fu.childRequest(checked.then, { cwd: req.cwd, parent });
    }
  }
  return req;
}

// ---- relay_start ----
// Validate as for relay_run, then atomically check the leader limit and join the durable queue.
async function start(args, { env = process.env, via = '', reviewRound, ownerLeader = leaders.resolve(env) } = {}) {
  const { runWorker } = require('./workers');
  let req;
  try { req = await workflowRequest(args, ownerLeader); }
  catch (e) { return { text: e.message, isError: true }; }
  if (reviewRound) req.reviewRound = reviewRound;
  const check = await runWorker({ ...req, validateOnly: true });
  if (!check.ok) return { text: check.text, isError: isErrorResult(check) };
  const id = reviewRound?.job || newId();
  const title = check.title || '';
  const createdAt = Date.now();
  const dl = cleanDeadline(req.deadlineMin, req.onDeadline);
  const deadlineAt = dl.deadlineMin ? createdAt + Math.round(dl.deadlineMin * 60000) : null;
  const job = {
    id, state: 'queued', fresh: true, request: req, queueScopes: check.scopes, cwd: path.resolve(req.cwd), project: path.basename(path.resolve(req.cwd)), title,
    provider: check.provider, priority: check.priority || 'normal', createdAt, pid: null, log: logFile(id),
    ...(check.healthWarning ? { healthWarning: check.healthWarning } : {}), ...(via ? { via } : {}),
    ...(check.queuedReason ? { queuedReason: check.queuedReason } : {}),
    ...(deadlineAt ? { deadlineAt, onDeadline: dl.onDeadline } : {}),
  };
  const scheduler = require('./scheduler');
  try {
    scheduler.admit(ownerLeader, settings => {
      if (req.thread) memory.claimThread(req.cwd, req.thread, ownerLeader, req.force, true, { ...req, provider: check.provider });
      const wait = store.backgroundWaitSec(settings);
      if (Number.isFinite(wait)) job.queueUntil = createdAt + wait * 1000;
      writeRecord(job);
    });
  } catch (e) { return { text: e.message, isError: true }; }
  // Updating the leader overview can read many old jobs. Keep it outside
  // admission and never overwrite a runner's newer progress with "queued".
  try {
    update(id, cur => {
      if (cur.state === 'queued' && !cur.pid) require('./task-doc').event(cur, 'queued');
      return null;
    });
  } catch { /* the record is already durable */ }
  schedulePrune();
  scheduler.kick({ env, own: id });
  const current = clearFresh(id);
  if (current?.code === 'spawn_failed') return { text: current.report, isError: true };
  return {
    text: [
      `Started job ${id}${title ? ` ("${title}")` : ''}: state queued, ${req.thread ? `thread "${req.thread}"` : 'one-off (no thread)'}, agent ${check.provider}, priority ${job.priority}${networkLabel(req.network) ? `, ${networkLabel(req.network)}` : ''}.`,
      ...(check.healthWarning ? [check.healthWarning] : []),
      ...(check.queuedReason ? [`Queued: ${check.queuedReason}.`] : []),
      ...(deadlineAt ? [`Deadline: ${park.localTime(deadlineAt)} (deadline_min ${dl.deadlineMin}): Relay then ${dl.onDeadline === 'cancel' ? 'cancels the job' : 'flags the job (it keeps running)'} and puts "${DEADLINE_ITEM}" in the Needs-action line.`] : []),
      ...(req.then ? [`Then: when it ends${req.then.on === 'success' ? ' successfully' : ' (done or failed)'}, Relay starts a ${req.then.agent || 'claude'} job with its results (report, changed files, commands with exit codes, checks). relay_wait on ${id} returns once that follow-up finishes, with the follow-up result and this job in short.`] : []),
      'It runs in the background, also if this window closes. Collect it with relay_wait (job_ids: ["' + id + '"]) or check it with relay_poll; stop it with relay_cancel.',
    ].join('\n'),
    job: { id, thread: req.thread, state: 'queued' },
  };
}

// ---- follow-up jobs (then; core/followup.js) ----
// After a job ends: writes the follow-up's record (not started yet) and returns { id, agent, on }, or { skipped: why }.
// `rec`: the job's record with this segment merged (withMeta); `out`: what runWorker returned.
function prepareFollowUp({ parentId = '', req, rec = {}, out, title = '', provider = '', account = '' }) {
  const fu = require('./followup');
  if (parentId && fs.existsSync(cancelFile(parentId))) return { skipped: 'cancellation requested' };
  const c = fu.cleanThen(req.then);
  if (c.error) return { skipped: c.error };
  const go = fu.shouldRun(c.then, out);
  if (!go.run) return { skipped: go.why };
  const turn = req.dialogue && require('./workflows').recordTurn(req.dialogue, out);
  if (turn?.stop) return { skipped: 'both participants agree' };
  const input = turn ? ['Running summary:', turn.next.summary, 'Latest message:', turn.input].join('\n') : fu.buildInput({ id: parentId, title, provider, account: accountLabel(account), out, rec });
  const parent = { agent: provider || req.agent, accountFallback: req.accountFallback,
    account: rec.pinnedAccount ?? req.account, model: rec.pinnedModel ?? req.model };
  const childReq = fu.childRequest(c.then, { parent, cwd: req.cwd, parentTitle: title, input, priority: req.priority || '' });
  // steps (core/workflows.js): every step gets the pipeline's goal, clipped; a plain `then` keeps its own task only
  if (req.originalGoal) {
    const goal = String(req.originalGoal);
    childReq.originalGoal = goal.length > 4000 ? `${goal.slice(0, 3999)}…` : goal;
    if (!turn) childReq.task = 'Original goal: ' + childReq.originalGoal + '\n\n' + childReq.task;
  }
  if (turn) {
    childReq.dialogue = turn.next;
    if (req.sealed) Object.assign(childReq, { sealed: true, web: req.web, isolated: true, readOnly: true, hidePaths: req.hidePaths });
  }
  if (req.remaining?.length) {
    childReq.then = req.remaining[0];
    childReq.remaining = req.remaining.slice(1);
  }
  childReq.ownerLeader = req.ownerLeader || leaders.legacy();
  childReq.docThread = childReq.thread || req.thread || req.docThread || parentId || req.jobId || '';
  childReq.force = req.force === true;
  if (childReq.thread) memory.claimThread(req.cwd, childReq.thread, childReq.ownerLeader, childReq.force, true, { ...childReq, provider: c.then.agent });
  const id = newId();
  const cwd = path.resolve(req.cwd);
  const createdAt = Date.now();
  const wait = store.backgroundWaitSec();
  write({
    id, state: 'queued', fresh: true, request: childReq, cwd, project: path.basename(cwd), title: childReq.title, provider: c.then.agent, priority: childReq.priority || 'normal',
    createdAt, ...(Number.isFinite(wait) ? { queueUntil: createdAt + wait * 1000 } : {}),
    pid: null, log: logFile(id), via: 'follow-up', ...(parentId ? { parentId } : {}), inputChars: input.length,
  });
  return { id, agent: c.then.agent, on: c.then.on };
}
// After its submitter's own scheduling pass, any pass may launch the job.
function clearFresh(id) {
  try { return update(id, cur => { if (!cur.fresh) return null; const { fresh, ...rest } = cur; return rest; }) || read(id); }
  catch { return read(id); }
}
// Already accepted as part of the chain. Use the same slot and priority rules as a new job.
function launchFollowUp(id, env = process.env) {
  require('./scheduler').kick({ env, own: id });
  const job = clearFresh(id);
  return job?.code === 'spawn_failed' ? { ok: false, error: job.report } : { ok: true };
}
// relay_run with then: the job ran in the call itself; its follow-up starts as a background job. The line to append.
function followUpAfterRun(req, out, { env = process.env, parentId = '' } = {}) {
  if (!req || req.then == null) return '';
  const title = req.title ? String(req.title).replace(/\s+/g, ' ').trim().slice(0, 60) : require('./workers').deriveTitle(req.task);
  let r;
  try { r = prepareFollowUp({ parentId, req, rec: withMeta({}, out), out, title, provider: out.provider || req.agent || 'claude', account: out.accountName || '' }); } catch (e) { r = { skipped: `Relay error: ${e.message}` }; }
  if (parentId) update(parentId, (cur) => ({ ...cur, followUp: r }));
  if (!r.id) return `[relay] Follow-up (then): not started: ${r.skipped}.`;
  const l = launchFollowUp(r.id, env);
  return l.ok ? `[relay] Follow-up (then): job ${r.id} (agent ${r.agent}) started with this job's results. Collect it with relay_wait (job_ids: ["${r.id}"]).`
    : `[relay] Follow-up (then): job ${r.id} could not be started: ${l.error}.`;
}

// Synchronous runs have no runner record. Keep the report before returning a brief view
// so its poll hint works in a later tool-call process.
function finishedRun(req, out, createdAt, startFollowUp, detail = 'brief') {
  const job = {
    id: req.jobId || newId(),
    state: out.ok ? 'done' : out.code === 'cancelled' ? 'cancelled' : 'failed',
    ...withMeta({}, out), files: out.files, sessionId: out.sessionId, request: req, cwd: req.cwd, project: path.basename(req.cwd), title: clipText(req.title, 60) || require('./workers').deriveTitle(req.task),
    code: out.code, account: out.accountName, model: out.model, provider: out.provider || req.agent,
    report: out.text, createdAt, finishedAt: Date.now(), fromRun: true,
  };
  try { write(job); } catch (error) {
    const followUp = startFollowUp ? followUpAfterRun(req, out) : '';
    return [`[relay] Could not save the job record: ${error.message}`, out.text, followUp].filter(Boolean).join('\n');
  }
  const followUp = startFollowUp ? followUpAfterRun(req, out, { parentId: job.id }) : '';
  if (fullDetail(detail)) return [out.text, followUp].filter(Boolean).join('\n\n');
  return [needsActionLine([job]), describe(job, { detail: 'brief' }), followUp].filter(Boolean).join('\n');
}

// ---- relay_poll ----
function poll({ job_ids: ids, cwd, detail = 'brief' } = {}) {
  schedulePrune();
  let jobs;
  if (Array.isArray(ids) && ids.length) {
    jobs = ids.map((id) => ({ id: String(id), job: read(String(id)) }));
  } else {
    if (!cwd || !path.isAbsolute(cwd)) return { text: 'Give job_ids, or cwd (an absolute project folder) to list that project\'s recent jobs.', isError: true };
    const here = path.resolve(cwd);
    jobs = listLight().filter((j) => j.cwd && paths.same(j.cwd, here)).sort((a, b) => b.createdAt - a.createdAt).slice(0, LIST_LIMIT).map((j) => ({ id: j.id, job: read(j.id) })).filter((x) => x.job);
    if (!jobs.length) return { text: `No background jobs in ${here}.` };
  }
  const runs = memory.listRuns();
  const views = jobs.map(({ id, job }) => ({ id, v: job ? view(job, runs) : null }));
  markParksSeen(views.map((x) => x.v).filter(Boolean));
  const blocks = views.map(({ id, v }) => (v ? describe(v, { detail }) : `## Job ${id} · UNKNOWN: no such job.`));
  const na = needsActionLine(views.map((x) => x.v));
  return { text: [...(na ? [na, ''] : []), blocks.join('\n\n')].join('\n'), isError: jobs.every(({ job }) => !job) };
}

// ---- relay_wait ----
const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const done = () => { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); };
  const t = setTimeout(done, ms);
  signal?.addEventListener('abort', done);
});
// A park the leader has not been told about yet (each park is reported once, by relay_wait or relay_poll).
const newPark = (v) => v.state === 'parked' && (v.parkedAt || 0) > (v.parkSeenAt || 0);
function markParksSeen(views) {
  for (const v of views) {
    if (process.env.RELAY_TAKEOVER || !newPark(v) || leaders.owner(v) !== leaders.resolve()) continue;
    try { update(v.id, (cur) => (cur.state === 'parked' && cur.parkedAt === v.parkedAt ? { ...cur, parkSeenAt: Date.now() } : null)); } catch { /* reported again next time */ }
  }
}
async function wait({ job_ids: ids, timeout_sec: timeoutSec, mode, detail = 'brief', include_parked: includeParked = true } = {}, { onProgress = () => {}, signal = null, pollMs = 500 } = {}) {
  if (!Array.isArray(ids) || !ids.length) return { text: 'relay_wait needs job_ids (from relay_start).', isError: true };
  ids = [...new Set(ids.map(String))];
  const all = mode === 'all';
  const sec = Math.min(WAIT_MAX_SEC, Math.max(1, Number(timeoutSec) > 0 ? Number(timeoutSec) : WAIT_DEFAULT_SEC));
  const deadline = Date.now() + sec * 1000;
  let lastReport = 0;
  let views;
  // A finished job with a follow-up (then) counts as finished once its follow-up has (the follow-up's own id may be
  // waited on as well: then each counts by itself).
  let kids = new Map();
  const intermediate = new Map();
  const ended = (v) => FINISHED.has(v.state) || v.state === 'unknown';
  const eligiblePark = (v) => includeParked !== false && newPark(v) && (includeParked !== 'first' || !v.wakes);
  const doneOf = (v) => ended(v) && (!kids.has(v.id) || ended(kids.get(v.id)));
  for (;;) {
    const runs = memory.listRuns();
    views = ids.map((id) => { const j = read(id); return j ? view(j, runs) : { id, state: 'unknown' }; });
    kids = new Map();
    for (const v of views) {
      let current = v;
      const middle = [];
      while (FINISHED.has(current.state) && current.followUp?.id && middle.length < 12) {
        if (current !== v) middle.push(current);
        const id = current.followUp.id;
        const j = read(id);
        current = j ? view(j, runs) : { id, state: 'unknown' };
        kids.set(v.id, current);
      }
      intermediate.set(v.id, middle);
    }
    const finished = views.filter(doneOf);
    const parkEvent = views.some(eligiblePark) || [...kids.values()].some(eligiblePark);
    const settled = views.every((v) => {
      const current = kids.get(v.id) || v;
      return doneOf(v) || (current.state === 'parked' && (includeParked !== 'first' || !current.wakes));
    });
    const ready = all ? finished.length === views.length || (parkEvent && settled) : finished.length > 0 || parkEvent;
    if (ready || Date.now() >= deadline || signal?.aborted) break;
    if (Date.now() - lastReport >= 5000) {
      lastReport = Date.now();
      onProgress(views.map((v) => (kids.has(v.id) ? `${v.id} ${v.state}, follow-up ${kids.get(v.id).id} ${kids.get(v.id).state}` : `${v.id} ${v.state}${v.lastLine ? `: ${String(v.lastLine).slice(0, 80)}` : ''}`)).join(' | '));
    }
    await sleep(pollMs, signal);
  }
  const done = views.filter((v) => FINISHED.has(v.state) && doneOf(v));
  const kidParked = [...kids.entries()].filter(([, k]) => eligiblePark(k)).map(([pid]) => pid);
  const parkedNew = views.filter((v) => eligiblePark(v) || kidParked.includes(v.id));
  const open = views.filter((v) => !done.includes(v) && v.state !== 'unknown' && !parkedNew.includes(v));
  const unknown = views.filter((v) => v.state === 'unknown');
  const n = views.length;
  const parkNote = parkedNew.length && !fullDetail(detail) ? ` ${parkedNew.length} parked.` : parkedNew.length ? ` ${parkedNew.length} parked (long-running work launched; no worker is held until it wakes at ${parkedNew.map((v) => park.localTime(v.wakeAt)).join(', ')}).` : '';
  const head = signal?.aborted ? 'Wait cancelled; the jobs keep running.'
    : parkedNew.length && !fullDetail(detail) ? `${done.length} of ${n} finished.${parkNote}`
    : done.length === n ? `All ${n} job${n > 1 ? 's' : ''} finished.`
      : (done.length || parkedNew.length) && (!all || done.length + views.filter((v) => v.state === 'parked').length === n)
        ? `${done.length} of ${n} job${n > 1 ? 's' : ''} finished.${parkNote} Call relay_wait again for the others${parkedNew.length ? ' (a parked job returns when it finishes or parks again)' : ''}.`
        : `Timed out after ${sec} s: ${done.length} of ${n} finished. The jobs keep running; call relay_wait again.`;
  markParksSeen([...parkedNew, ...[...kids.values()].filter(eligiblePark)]);
  // A job with a finished follow-up: the job in short (its summary line and the follow-up's id), the follow-up in full.
  const withKid = (v) => {
    const last = kids.get(v.id);
    if (!last || last.state === 'unknown') return describe(v, { detail });
    return [
      describe(v, { detail, withReport: false }),
      ...intermediate.get(v.id).map(j => `Job ${j.id} · ${j.provider} · ${j.state} · ${j.title}`),
      describe(last, { detail, withReport: ended(last) || newPark(last) }),
    ].join('\n\n');
  };
  const blocks = [
    ...done.map(withKid),
    ...parkedNew.map(withKid),
    ...open.map((v) => describe(v, { detail, parkedEvent: false, withReport: false })),
    ...unknown.map((v) => `## Job ${v.id} · UNKNOWN: no such job.`),
  ];
  const na = needsActionLine([...done, ...parkedNew, ...open, ...kids.values()]);
  return { text: [...(na ? [na] : []), head, '', blocks.join('\n\n')].join('\n'), isError: unknown.length === views.length };
}

// ---- relay_ack ----
// The leader records that it looked into a job's flags and resolved them (e.g. a false positive): append-only, in the
// job record (`acks`) and the project ledger. Acknowledged items leave the "Needs action" line and the panel's warning
// badge, but stay visible, marked resolved, in relay_poll / relay_wait, the job detail and relay_status. An ack covers
// what was raised before it: the same flag raised again by a later segment or wake needs action again.
// Worker sessions (Relay's own runs, RELAY_TAKEOVER set) cannot acknowledge anything.
const ACK_REASON_MAX = 1000;
// Touched by every ack, so the tray app's panel refreshes its warning badges without reading every ledger each time.
const ackStampFile = () => path.join(dir(), '.acked');
const ackStamp = () => { try { return fs.statSync(ackStampFile()).mtimeMs; } catch { return 0; } };
const normItem = (s) => String(s || '').toLowerCase().replace(/[\s_-]+/g, ' ').trim();
// Which of the job's items a requested flag name means: the exact item (case, "_" and spaces ignored), or for the
// "K in protected paths" item also "in protected paths" / "concurrent_protected".
function matchItems(items, want) {
  const w = normItem(want);
  return items.filter((it) => normItem(it) === w || (/ in protected paths$/.test(it) && ['in protected paths', 'concurrent protected', 'concurrentprotected'].includes(w)));
}
function callerIdentity(env = process.env) {
  const real = (v) => (v && !String(v).includes('${') ? String(v).trim() : '');
  if (env.RELAY_LEADER) return leaders.resolve(env);
  const email = real(env.CLAUDE_CODE_USER_EMAIL);
  if (email) return email;
  try { const seen = store.getLeaderSeen(); if (seen && seen.email) return `${seen.email} (last window seen by Relay)`; } catch { /* none */ }
  return 'the leader window (account unknown)';
}
function checkOwners(ids, env, force, action) {
  try {
    const caller = leaders.resolve(env);
    for (const id of ids) {
      const job = read(id);
      if (job) leaders.authorize(job, caller, force, action + ' ' + id);
    }
  } catch (e) { return { text: e.message, isError: true }; }
}
function ack({ job_ids: ids, resolution, flags, force } = {}, { env = process.env, now = Date.now() } = {}) {
  if (env.RELAY_TAKEOVER) return { text: 'relay_ack refused: this is a Relay worker session. Only the leader window can acknowledge flags; report what you found instead.', isError: true };
  if (!Array.isArray(ids) || !ids.length) return { text: 'relay_ack needs job_ids (the flagged jobs).', isError: true };
  const reason = String(resolution == null ? '' : resolution).replace(/\s+/g, ' ').trim();
  if (!reason) return { text: 'relay_ack needs a resolution: what you found and why no action is needed, e.g. "false positive: concurrent changes by other jobs, see job k3x9p2q1-4f7a".', isError: true };
  if (flags != null && !Array.isArray(flags)) return { text: 'flags must be a list of flag names, e.g. ["CHECKS_FAILED"].', isError: true };
  const want = (flags || []).map((f) => String(f).trim()).filter(Boolean);
  const denied = checkOwners(ids, env, force, 'relay_ack');
  if (denied) return denied;
  const by = callerIdentity(env);
  const entry = { at: now, by, resolution: reason.slice(0, ACK_REASON_MAX) };
  const out = [];
  let failed = 0;
  const unique = [...new Set(ids.map(String))];
  for (const id of unique) {
    const job = read(id);
    if (!job) { out.push(`Job ${id}: no such job.`); failed++; continue; }
    let done = null;
    let problem = '';
    update(id, (cur) => {
      const items = flagItems(cur);
      let target;
      if (want.length) {
        const unknown = want.filter((w) => !matchItems(items, w).length);
        if (unknown.length) { problem = `no flag ${unknown.map((u) => `"${u}"`).join(', ')} on this job (its flags: ${items.join(', ') || 'none'})`; return null; }
        target = [...new Set(want.flatMap((w) => matchItems(items, w)))];
      } else {
        target = needsAction(cur);
        if (!target.length) { problem = items.length ? `nothing open to acknowledge (already resolved: ${flagsLabel(cur, { reasonChars: 60 })}); name them in flags to record a new resolution` : 'it has no flags'; return null; }
      }
      done = { ...cur, acks: [...(Array.isArray(cur.acks) ? cur.acks : []), { ...entry, flags: target }] };
      return done;
    });
    if (!done) { out.push(`Job ${id}: not acknowledged: ${problem}.`); failed++; continue; }
    try { fs.writeFileSync(ackStampFile(), String(now)); } catch { /* the panel catches up at its next change */ }
    const target = done.acks[done.acks.length - 1].flags;
    try {
      memory.appendLedger(done.cwd, {
        kind: 'ack', jobId: id, thread: (done.request && done.request.thread) || '', account: by, title: `Flags resolved on job ${id}${done.title ? ` "${done.title}"` : ''}`,
        summary: `RESOLVED ${target.join(', ')}: ${entry.resolution}`, ackFlags: target, ok: true,
      });
    } catch (e) { out.push(`(job ${id}: the ledger entry could not be written: ${e.message})`); }
    const open = needsAction(done);
    out.push(`Job ${id}${done.title ? ` "${done.title}"` : ''}: resolved ${target.join(', ')} (by ${by}).${open.length ? ` Still needs action: ${open.join(', ')}.` : ' Nothing left to act on.'}`);
  }
  out.push('', 'Resolved flags leave the "Needs action" line and the panel\'s warning badge; relay_poll and relay_status still show them, marked resolved. The same flag raised again by a later segment or wake needs action again.');
  return { text: out.join('\n'), isError: failed === unique.length };
}

// ---- relay_cancel ----
async function cancel({ job_ids: ids, force } = {}, { env = process.env, timeoutMs = 20000, pollMs = 250 } = {}) {
  if (!Array.isArray(ids) || !ids.length) return { text: 'relay_cancel needs job_ids.', isError: true };
  const out = [];
  if (env.RELAY_TAKEOVER) return { text: 'Only leaders can cancel jobs.', isError: true };
  const denied = checkOwners(ids, env, force, 'relay_cancel');
  if (denied) return denied;
  const todo = [...new Set(ids.map(String))];
  for (let k = 0; k < todo.length; k++) {
    const id = todo[k];
    const job = read(id);
    if (!job) { out.push(`Job ${id}: no such job.`); continue; }
    // a finished job whose follow-up (then) still runs: the follow-up is stopped instead
    const kid = FINISHED.has(job.state) && job.followUp && job.followUp.id ? read(job.followUp.id) : null;
    if (kid && !todo.includes(kid.id)) {
      const childDenied = checkOwners([kid.id], env, force, 'relay_cancel');
      if (childDenied) { out.push(`Job ${id}: already ${job.state}; its follow-up ${kid.id} was not stopped: ${childDenied.text}`); continue; }
      out.push(`Job ${id}: already ${job.state}; stopping the rest of its chain (follow-up ${kid.id}).`); todo.push(kid.id); continue; }
    if (FINISHED.has(job.state)) { out.push(`Job ${id}: already ${job.state}; nothing to stop.`); continue; }
    try { fs.writeFileSync(cancelFile(id), String(Date.now())); } catch (e) { out.push(`Job ${id}: could not ask it to stop (${e.message}).`); continue; }
    if (!job.pid && job.state === 'queued') {
      const settled = settleQueued(job);
      if (settled.state === 'cancelled') { out.push(`Job ${id}: cancelled while queued.`); continue; }
    }
    if (job.state === 'parked' && !runnerAlive(job)) { // nothing runs and no runner sleeps: just record it
      const c = cancelParked(id);
      if (c) { out.push(`Job ${id}: cancelled while parked (it will not wake).`); continue; }
    }
    // The runner stops its worker (the whole process tree), frees its locks and run file and writes "cancelled".
    const deadline = Date.now() + timeoutMs;
    let cur = job;
    while (Date.now() < deadline) {
      cur = settleIfOrphaned(read(id)) || cur;
      if (FINISHED.has(cur.state)) break;
      await sleep(pollMs);
    }
    if (cur.followUp?.id && !todo.includes(cur.followUp.id)) {
      const childDenied = checkOwners([cur.followUp.id], env, force, 'relay_cancel');
      if (childDenied) out.push(`Job ${id}: its follow-up ${cur.followUp.id} was not stopped: ${childDenied.text}`);
      else todo.push(cur.followUp.id);
    }
    out.push(FINISHED.has(cur.state)
      ? `Job ${id}: ${cur.state}.${cur.state === 'cancelled' ? '' : ' It finished before the stop reached it.'}\n${cur.report || ''}`.trim()
      : `Job ${id}: asked to stop; it is still shutting down (check with relay_poll).`);
  }
  return { text: out.join('\n\n') };
}

// A parked job that is cancelled: it never wakes; its session stays on its thread for a later continue.
function cancelParked(id) {
  let done = null;
  update(id, (cur) => {
    if (cur.state !== 'parked') return null;
    done = { ...cur, state: 'cancelled', code: 'cancelled', isError: false, finishedAt: Date.now(), report: `Cancelled while parked (it would have woken at ${park.localTime(cur.wakeAt)}).\n\nLatest report:\n${cur.report || ''}` };
    return done;
  });
  if (!done) return null;
  try {
    const r = done.request || {};
    if (r.thread && done.sessionId) memory.putThread(done.cwd, r.thread, { jobId: done.id, sessionId: done.sessionId, account: done.account, provider: done.provider, lastSummary: 'stopped: cancelled while parked', stopped: true });
    memory.appendLedger(done.cwd, { thread: r.thread || '', account: accountLabel(done.account) || 'a worker account', title: done.title || '', summary: 'CANCELLED while parked: it will not wake.', files: [], ok: false });
  } catch { /* the record says it */ }
  notifyFinished(done).catch(() => {});
  return done;
}

// ---- the tray app's notification ----
// Tells the running Relay app a job finished (it shows a system notification). Silent when the app is not running.
function notifyFinished(job, { timeoutMs = 3000, check = null, alert = null } = {}) {
  return new Promise((resolve) => {
    let conn;
    try { conn = JSON.parse(fs.readFileSync(path.join(store.home(), 'connect.json'), 'utf8')); } catch { return resolve(false); }
    const body = JSON.stringify({
      id: job.id, title: job.title || '', project: job.project || '', account: accountLabel(job.account), ok: job.state === 'done', state: job.state,
      wakeAt: job.state === 'parked' ? job.wakeAt || null : null, wakes: job.wakes || 0,
      // a manual progress check ended: its short report goes into the notification
      ...(check ? { check: { short: String(check.short || '').slice(0, 300), outcome: check.outcome || '' } } : {}),
      // a parked job needs the leader's attention (e.g. "6 wakes without progress")
      ...(alert ? { alert: String(alert).slice(0, 200) } : {}),
    });
    const req = http.request({ host: '127.0.0.1', port: conn.port, path: '/job', method: 'POST', timeout: timeoutMs, headers: { 'x-relay-token': conn.token, 'content-type': 'application/json' } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode === 200));
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end(body);
  });
}

module.exports = {
  newId, wakeNow, wake, parkedOn, shortReport, lastManual, manualLine,
  workflowRequest, workerRequest, booleanOption, cleanDeadline, deadlinePassed, DEADLINE_ITEM, DEADLINE_MAX_MIN, fullDetail, finishedRun, withMeta, prepareFollowUp, launchFollowUp, followUpAfterRun, followUpLines, needsAction, needsActionLine, flagItems, flagStates, flagsLabel, ackOf, ack, ackStamp, callerIdentity, isErrorResult, start, poll, wait, cancel, notifyFinished, prune, read, update, list, view, describe,
  jobFile, cancelFile, logFile, dir, FINISHED, validId, schedulePrune, priorityOf,
  listLight, listParked, listQueued, settleQueued, listRecent, peekState,
  spawnRunner, runnerAlive, reviveOne, reviveParked, overdueMs, isOverdue, overdueGraceMs, logLine, codeHash, handOver, parkedRecord, planPark, adoptParked, cancelParked, newPark, watchLines,
};
