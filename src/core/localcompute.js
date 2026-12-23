'use strict';
// LOCAL_HEAVY_COMPUTE: experiments belong on servers, not on the computer Relay runs on. One shared sampler (in the
// tray app) looks every 30 s at the processes of every job that runs, is parked, or finished in the last day, and
// flags a job whose processes on this computer use more than its limit:
//   - more than max_cores cores averaged over window_sec (default 1.0 core over 3 min), or
//   - at least 3 python / R / julia processes at once, each above 50% of a core.
// A job's processes: everything below its worker's model client (the Claude Code or Codex process; that process
// itself and Relay's own processes are not counted), and processes it left behind that were re-parented to launchd
// (pid 1): found by the process groups seen below the worker earlier, or (started while the job ran, on this computer
// with no group seen) by a command line or working folder inside the job's folder.
// After the job ended, its processes still running are reported as LOCAL_ORPHANS (pids and commands), so the leader
// can ask the user to stop them. Nothing is ever stopped by Relay (action "flag" is the only action).
//
// Cost: one `ps -Ao pid=,ppid=,pgid=,%cpu=` (no command lines: cheap) per round; the start time and command of the
// few processes that matter come from one more `ps -p <pids>`; `lsof` only for busy pid-1 processes not yet known,
// each one checked once. Nothing runs while no job is tracked.

const path = require('path');
const { execFile } = require('child_process');

const FLAG = 'LOCAL_HEAVY_COMPUTE';
const ORPHANS = 'LOCAL_ORPHANS';
const DEFAULTS = Object.freeze({ maxCores: 1.0, windowSec: 180, action: 'flag' });
const BURST_PROCS = 3; // python / R / julia processes at once ...
const BURST_CPU = 50; // ... each above this % of one core
const INTERVAL_MS = 30 * 1000;
const CANDIDATE_CPU = 10; // a pid-1 process below this % is not worth an lsof
const FINISHED_KEEP_MS = 86400e3; // finished jobs are watched this long for processes they left behind
const WRITE_EVERY_MS = 2 * 60 * 1000; // a flagged job's numbers are written to its record at most this often
const LSOF_MAX = 20;
const KEEP_PGIDS = 20;
const KEEP_PIDS = 50;
const KEEP_TOP = 5;
const CMD_CHARS = 160;
const RELAY_ROOT = path.resolve(__dirname, '..', '..');
const INTERP = /^(python[\d.]*|pypy[\d.]*|Python|R|Rscript|julia)$/;
const FINISHED = new Set(['done', 'failed', 'cancelled']);

// ---- parsing (exported for the tests) ----
// `ps -Ao pid=,ppid=,pgid=,%cpu=`
function parseTable(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s*$/.exec(line);
    if (m) out.push({ pid: +m[1], ppid: +m[2], pgid: +m[3], cpu: +m[4] });
  }
  return out;
}
// `ps -o pid=,lstart=,command= -p ...` (lstart: "Mon Nov 23 02:14:05 2026")
function parseDetail(text) {
  const out = new Map();
  for (const line of String(text || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.*)$/.exec(line);
    if (m) out.set(+m[1], { start: Date.parse(m[2]) || 0, cmd: m[3].trim() });
  }
  return out;
}
// `lsof -a -d cwd -Fpn -p ...`: p<pid> then n<path>
function parseLsof(text) {
  const out = new Map();
  let pid = 0;
  for (const line of String(text || '').split('\n')) {
    if (line[0] === 'p') pid = +line.slice(1);
    else if (line[0] === 'n' && pid) out.set(pid, line.slice(1));
  }
  return out;
}

// A command line as kept in the job record: shortened, with anything that looks like a secret hidden. (Only command
// lines are read: `ps -o command` shows the arguments, never the environment.)
function cleanCmd(cmd) {
  const c = String(cmd || '').replace(/((?:token|key|secret|password|passwd|auth)[\w-]*[=:]\s*)\S+/gi, '$1***').replace(/\s+/g, ' ').trim();
  return c.length > CMD_CHARS ? `${c.slice(0, CMD_CHARS - 1)}…` : c;
}
const argv0 = (cmd) => path.basename(String(cmd || '').trim().split(/\s+/)[0] || '');
const isInterp = (cmd) => INTERP.test(argv0(cmd));
const systemDaemon = (p) => process.platform === 'darwin' && p.ppid === 1 && /^\/(?:System|usr\/libexec)\//.test(p.cmd);
const isRelay = (cmd) => String(cmd || '').includes(RELAY_ROOT);
const { within: inside } = require('./paths');
const mentions = (cmd, root) => (String(cmd || '').match(/"[^"]*"|[^\s]+/g) || []).some(token => {
  const p = token.replace(/^"|"$/g, '');
  return path.isAbsolute(p) && inside(p, root);
});

// ---- configuration ----
// .relay/project.json `local_compute`: { max_cores, window_sec, action } (core/project.js checks it).
function configOf(projectConfig) {
  const c = projectConfig && projectConfig.localCompute;
  return c ? { ...DEFAULTS, ...c } : { ...DEFAULTS };
}

// ---- the decision ----
// samples: [{ at, cores, burst }] (oldest first). Over the limit when the samples of the last window_sec cover most of
// it and average more than max_cores, or when the newest sample has BURST_PROCS busy interpreters.
function evaluate(samples, cfg, now) {
  const from = now - cfg.windowSec * 1000;
  const win = samples.filter((s) => s.at >= from);
  const covered = win.length >= 3 && win[0].at <= now - cfg.windowSec * 1000 * 0.8;
  const avg = win.length ? win.reduce((n, s) => n + s.cores, 0) / win.length : 0;
  const last = samples[samples.length - 1];
  const sustained = covered && avg > cfg.maxCores;
  const burst = !!last && last.burst >= BURST_PROCS;
  return {
    over: sustained || burst, avg, covered,
    reason: sustained ? `${avg.toFixed(1)} cores on average over ${Math.round(cfg.windowSec / 60)} min (limit ${cfg.maxCores})`
      : burst ? `${last.burst} python/R/julia processes at once, each above ${BURST_CPU}% of a core` : '',
  };
}

// ---- what the leader reads (relay_poll / relay_wait / relay_status) ----
function describeLines(v) {
  const lc = v && v.localCompute;
  if (!lc) return [];
  const lines = [];
  if ((v.flags || []).includes(FLAG)) {
    const top = (lc.top || []).map((p) => `pid ${p.pid} \`${p.cmd}\` (${Math.round(p.cpu)}%)`).join('; ');
    lines.push(`${FLAG}: this job ran heavy computation on this computer, not on a server: up to ${lc.peakCores} cores, ${lc.procCount} process${lc.procCount === 1 ? '' : 'es'}, about ${Math.max(1, Math.round((lc.aboveSec || 0) / 60))} min over the limit (${lc.reason || `more than ${lc.maxCores} cores over ${Math.round((lc.windowSec || 180) / 60)} min`}).${top ? ` Busiest: ${top}.` : ''} The user wants experiments on servers: tell the user.`);
  }
  if (FINISHED.has(v.state) && Array.isArray(lc.orphans) && lc.orphans.length) {
    const list = lc.orphans.map((p) => `pid ${p.pid} \`${p.cmd}\` (${Math.round(p.cpu)}%)`).join('; ');
    lines.push(`${ORPHANS}: still running on this computer after the job ended: ${list}. Ask the user whether to stop them (kill ${lc.orphans.map((p) => p.pid).join(' ')}); Relay does not stop them.`);
  }
  return lines;
}
// The open item for processes left behind (core/jobs.js flagItems).
const orphansOpen = (v) => !!(v && FINISHED.has(v.state) && v.localCompute && Array.isArray(v.localCompute.orphans) && v.localCompute.orphans.length);

// ---- the sampler ----
const defaultPs = (args) => new Promise((resolve) => {
  execFile('ps', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 10000 }, (e, out) => resolve(e && !out ? '' : out || ''));
});
const defaultLsof = (pids) => new Promise((resolve) => {
  execFile('lsof', ['-a', '-d', 'cwd', '-Fpn', '-p', pids.join(',')], { encoding: 'utf8', timeout: 10000 }, (e, out) => resolve(parseLsof(out || '')));
});

function createSampler({
  runPs = defaultPs, runLsof = defaultLsof,
  listJobs = () => require('./jobs').listLight(),
  listRuns = () => require('./memory').listRuns(),
  update = (id, fn) => require('./jobs').update(id, fn),
  ledger = (cwd, entry) => require('./memory').appendLedger(cwd, entry),
  configFor = cachedConfig(),
  now = Date.now,
} = {}) {
  const state = new Map(); // job id -> { pgids, pids, samples, peak, aboveMs, lastAt, lastWrite, orphanKey }
  const checked = new Map(); // `${pid}:${start}` -> the cwd lsof found ('' when none): each process looked at once
  let busy = false;

  const tracked = (j, t) => j && j.id && j.cwd && (!FINISHED.has(j.state) || t - (j.finishedAt || j.createdAt || 0) < FINISHED_KEEP_MS
    || (j.localCompute && Array.isArray(j.localCompute.orphans) && j.localCompute.orphans.length));
  const stOf = (j) => {
    let st = state.get(j.id);
    if (!st) {
      const lc = j.localCompute || {};
      st = { pgids: new Set(lc.pgids || []), pids: new Map((lc.pids || []).map(([p, s]) => [p, s])), samples: [], peak: null, aboveMs: (lc.aboveSec || 0) * 1000, lastAt: 0, lastWrite: 0, orphanKey: (lc.orphans || []).map((p) => p.pid).sort().join(',') };
      state.set(j.id, st);
    }
    return st;
  };

  async function sample() {
    if (busy) return { skipped: 'busy' };
    busy = true;
    try { return await round(); } finally { busy = false; }
  }

  async function round() {
    const t = now();
    let jobsList = [];
    try { jobsList = listJobs().filter((j) => tracked(j, t)); } catch { jobsList = []; }
    for (const id of state.keys()) if (!jobsList.some((j) => j.id === id)) state.delete(id);
    if (!jobsList.length) return { skipped: 'no jobs' };

    const table = parseTable(await runPs(['-Ao', 'pid=,ppid=,pgid=,%cpu=']));
    const byPid = new Map(table.map((p) => [p.pid, p]));
    const kids = new Map();
    for (const p of table) { if (!kids.has(p.ppid)) kids.set(p.ppid, []); kids.get(p.ppid).push(p.pid); }
    const below = (root, into = new Set()) => {
      const stack = [...(kids.get(root) || [])];
      while (stack.length) { const p = stack.pop(); if (into.has(p)) continue; into.add(p); stack.push(...(kids.get(p) || [])); }
      return into;
    };
    let runs = [];
    try { runs = listRuns(); } catch { runs = []; }
    const workerOf = new Map(runs.filter((r) => r.jobId && r.workerPid).map((r) => [r.jobId, r.workerPid]));

    // stage 1: which pids each job may own
    const want = new Map(); // job id -> { worker: Set, left: Set (pid-1 processes and what runs below them) }
    const claimed = new Set();
    const pid1 = table.filter((p) => p.ppid === 1);
    for (const j of jobsList) {
      const st = stOf(j);
      const worker = new Set();
      const wp = workerOf.get(j.id);
      if (wp && byPid.has(wp) && !FINISHED.has(j.state)) {
        below(wp, worker);
        if (!st.pgids.has(wp) && st.pgids.size < KEEP_PGIDS) { st.pgids.add(wp); st.learned = true; } // the model client leads its own process group
      }
      const left = new Set();
      for (const p of pid1) {
        if (p.pid === j.pid) continue;
        if (st.pgids.has(p.pgid) || st.pids.has(p.pid)) { left.add(p.pid); below(p.pid, left); }
      }
      want.set(j.id, { worker, left });
      for (const p of [...worker, ...left]) claimed.add(p);
    }
    // busy pid-1 processes nobody owns yet: perhaps left behind by a job whose process group was never seen
    const candidates = pid1.filter((p) => p.cpu >= CANDIDATE_CPU && !claimed.has(p.pid) && !jobsList.some((j) => j.pid === p.pid));
    const candidateKids = new Map(candidates.map((c) => [c.pid, below(c.pid)]));

    // stage 2: start time and command of those pids only
    const pids = new Set(claimed);
    for (const [c, ks] of candidateKids) { pids.add(c); ks.forEach((k) => pids.add(k)); }
    const detail = pids.size ? parseDetail(await runPs(['-o', 'pid=,lstart=,command=', '-p', [...pids].slice(0, 600).join(',')])) : new Map();
    const info = (pid) => { const p = byPid.get(pid); const d = detail.get(pid); return p && d ? { ...p, ...d } : null; };

    // attribute the candidates: a command line naming a path in the job's folder, else (once per process) its cwd
    const startedIn = (j, start) => start >= (j.createdAt || 0) - 5000 && start <= (FINISHED.has(j.state) ? (j.finishedAt || t) + 5000 : t);
    const owner = (start, test) => jobsList.filter((j) => startedIn(j, start) && test(j)).sort((a, b) => (b.cwd.length - a.cwd.length) || ((b.createdAt || 0) - (a.createdAt || 0)))[0] || null;
    const toLsof = [];
    const found = new Map(); // candidate pid -> job
    for (const c of candidates) {
      const d = info(c.pid);
      if (!d || systemDaemon(d) || isRelay(d.cmd)) continue;
      const j = owner(d.start, (job) => mentions(d.cmd, job.cwd));
      if (j) { found.set(c.pid, j); continue; }
      const key = `${c.pid}:${d.start}`;
      if (checked.has(key)) {
        const cwd = checked.get(key);
        const k = cwd ? owner(d.start, (job) => inside(cwd, job.cwd)) : null;
        if (k) found.set(c.pid, k);
      } else if (toLsof.length < LSOF_MAX && jobsList.some((job) => startedIn(job, d.start))) toLsof.push(c.pid);
    }
    if (toLsof.length) {
      let cwds = new Map();
      try { cwds = await runLsof(toLsof); } catch { cwds = new Map(); }
      for (const pid of toLsof) {
        const d = info(pid);
        const cwd = cwds.get(pid) || '';
        checked.set(`${pid}:${d.start}`, cwd);
        const j = cwd ? owner(d.start, (job) => inside(cwd, job.cwd)) : null;
        if (j) found.set(pid, j);
      }
    }
    for (const [pid, j] of found) { const w = want.get(j.id); w.left.add(pid); (candidateKids.get(pid) || []).forEach((k) => w.left.add(k)); }
    if (checked.size > 2000) checked.clear();

    // per job: the numbers, the decision, the record
    const out = {};
    for (const j of jobsList) {
      const st = stOf(j);
      const { worker, left } = want.get(j.id);
      const procs = [];
      const learned = { pgids: !!st.learned, pids: false };
      for (const pid of new Set([...worker, ...left])) {
        const p = info(pid);
        if (!p || systemDaemon(p) || isRelay(p.cmd)) continue;
        if (st.pids.has(pid) && st.pids.get(pid) && p.start && Math.abs(st.pids.get(pid) - p.start) > 2000) { st.pids.delete(pid); learned.pids = true; continue; } // pid reused
        procs.push(p);
        if (worker.has(pid) && p.pgid > 1 && p.pgid !== j.pid && !st.pgids.has(p.pgid) && st.pgids.size < KEEP_PGIDS) { st.pgids.add(p.pgid); learned.pgids = true; }
        if (p.ppid === 1 && !st.pids.has(pid) && st.pids.size < KEEP_PIDS) { st.pids.set(pid, p.start); learned.pids = true; }
      }
      const cores = procs.reduce((n, p) => n + p.cpu, 0) / 100;
      const burst = procs.filter((p) => isInterp(p.cmd) && p.cpu > BURST_CPU).length;
      const cfg = configFor(j.cwd);
      st.samples.push({ at: t, cores, burst });
      const keepFrom = t - cfg.windowSec * 1000 * 1.5;
      while (st.samples.length && st.samples[0].at < keepFrom) st.samples.shift();
      const ev = evaluate(st.samples, cfg, t);
      if (st.lastAt && cores > cfg.maxCores) { st.aboveMs += Math.min(t - st.lastAt, 2 * INTERVAL_MS); st.dirty = true; }
      st.lastAt = t;
      if (!st.peak || cores > st.peak.cores) {
        st.dirty = true;
        st.peak = { cores, procs: procs.length, top: [...procs].sort((a, b) => b.cpu - a.cpu).slice(0, KEEP_TOP).map((p) => ({ pid: p.pid, cpu: p.cpu, cmd: cleanCmd(p.cmd) })) };
      }
      const orphans = FINISHED.has(j.state) ? procs.filter((p) => !worker.has(p.pid)).map((p) => ({ pid: p.pid, cpu: p.cpu, cmd: cleanCmd(p.cmd) })) : null;
      const orphanKey = orphans ? orphans.map((p) => p.pid).sort().join(',') : st.orphanKey;
      const flagged = (j.flags || []).includes(FLAG);
      const raise = cfg.action === 'flag' && ev.over && !flagged;
      const refresh = flagged && st.dirty && t - st.lastWrite >= WRITE_EVERY_MS && st.peak;
      const orphansChanged = orphans && orphanKey !== st.orphanKey;
      out[j.id] = { cores, burst, procs: procs.length, over: ev.over, raised: raise, orphans: orphans ? orphans.length : 0 };
      if (!(raise || refresh || orphansChanged || learned.pgids || learned.pids)) continue;
      const newOrphans = orphansChanged && orphans.length && !st.orphanKey;
      st.orphanKey = orphanKey;
      st.lastWrite = t;
      st.dirty = false;
      st.learned = false;
      const peak = st.peak || { cores: 0, procs: 0, top: [] };
      let rec = null;
      try {
        rec = update(j.id, (cur) => {
          const lc = cur.localCompute || {};
          const had = (cur.flags || []).includes(FLAG);
          const next = {
            ...cur,
            localCompute: {
              ...lc,
              maxCores: cfg.maxCores, windowSec: cfg.windowSec,
              pgids: [...st.pgids].slice(0, KEEP_PGIDS), pids: [...st.pids].slice(-KEEP_PIDS),
              ...(raise || had || lc.flaggedAt ? {
                reason: lc.reason || ev.reason, flaggedAt: lc.flaggedAt || t,
                peakCores: Math.max(Number(lc.peakCores) || 0, Math.round(peak.cores * 100) / 100),
                procCount: Math.max(Number(lc.procCount) || 0, peak.procs),
                top: peak.cores >= (Number(lc.peakCores) || 0) ? peak.top : lc.top || peak.top,
                aboveSec: Math.round(st.aboveMs / 1000), lastAt: t,
              } : {}),
              ...(orphans ? { orphans: orphans.slice(0, 20), orphansAt: t } : {}),
            },
          };
          if (raise && !had) {
            next.flags = [...(cur.flags || []), FLAG];
            next.flagAt = { ...(cur.flagAt || {}), [FLAG]: t };
          }
          if (newOrphans) next.flagAt = { ...(next.flagAt || cur.flagAt || {}), [ORPHANS]: t };
          return next;
        });
      } catch { rec = null; }
      if (!rec) continue;
      const thread = (rec.request && rec.request.thread) || '';
      try {
        if (raise) {
          ledger(rec.cwd, {
            kind: 'note', jobId: rec.id, thread, account: rec.account || '', title: `Local compute on job ${rec.id}${rec.title ? ` "${rec.title}"` : ''}`, flags: [FLAG], ok: true,
            summary: `${FLAG}: ${ev.reason}; ${procs.length} process${procs.length === 1 ? '' : 'es'} on this computer (${peak.top.slice(0, 3).map((p) => p.cmd).join(' | ')}). Experiments belong on servers.`,
          });
        }
        if (newOrphans) {
          ledger(rec.cwd, {
            kind: 'note', jobId: rec.id, thread, account: rec.account || '', title: `Processes left running by job ${rec.id}${rec.title ? ` "${rec.title}"` : ''}`, flags: [ORPHANS], ok: true,
            summary: `${ORPHANS}: still running after the job ended: ${orphans.slice(0, 5).map((p) => `pid ${p.pid} ${p.cmd}`).join(' | ')}.`,
          });
        }
      } catch { /* the record has it */ }
    }
    return { jobs: out, ps: pids.size ? 2 : 1, lsof: toLsof.length };
  }

  return { sample, state };
}

// The project's local_compute per folder, read again at most every 5 minutes.
function cachedConfig(ttlMs = 5 * 60 * 1000) {
  const cache = new Map();
  return (cwd) => {
    const hit = cache.get(cwd);
    if (hit && Date.now() - hit.at < ttlMs) return hit.cfg;
    let cfg = { ...DEFAULTS };
    try { const r = require('./project').loadConfig(cwd); if (!r.error) cfg = configOf(r.config); } catch { /* defaults */ }
    cache.set(cwd, { at: Date.now(), cfg });
    return cfg;
  };
}

// The line added to every Claude worker's instructions in a project that sets local_compute.
const PROMPT_LINE = process.platform === 'win32'
  ? 'Run experiments and heavy computation on servers. Relay cannot monitor local compute on Windows.'
  : 'Run experiments and heavy computation on servers, not on this machine; Relay flags sustained local compute.';

module.exports = {
  FLAG, ORPHANS, DEFAULTS, INTERVAL_MS, BURST_PROCS, BURST_CPU, PROMPT_LINE,
  parseTable, parseDetail, parseLsof, cleanCmd, isInterp, evaluate, configOf, describeLines, orphansOpen, createSampler,
};
