'use strict';
// The tray, relay_start and relay_poll all request the same maintenance pass. Tool processes
// only check a small stamp and launch a detached Node process when due (also under Electron).
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const store = require('./store');
const lock = require('./fslock');
const jobs = require('./jobs');
const memory = require('./memory');
const docs = require('./task-doc');

const INTERVAL = 3600e3;
const LIMIT = 2000;
const stamp = () => path.join(store.home(), 'prune.json');
const checkpoint = () => path.join(store.home(), 'prune-cursor.json');
function lastPass() {
  try { return JSON.parse(fs.readFileSync(stamp(), 'utf8')) || {}; } catch { return {}; }
}
function due({ startedAt }, now) {
  // A damaged stamp still marks a recent pass until its mtime ages out.
  if (!Number.isFinite(startedAt)) {
    try { startedAt = fs.statSync(stamp()).mtimeMs; } catch { return true; }
  }
  const override = Number(process.env.RELAY_PRUNE_INTERVAL_MS?.trim() || NaN);
  const interval = Number.isFinite(override) && override >= 0 ? override : INTERVAL;
  return now < startedAt || now - startedAt >= interval;
}
function schedule() {
  if (!due(lastPass(), Date.now())) return;
  const child = childProcess.spawn(process.execPath, [__filename], {
    detached: true, windowsHide: true, stdio: 'ignore',
    env: process.versions.electron ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env,
  });
  child.on('error', () => {}); // another tool or the tray can try again
  child.unref();
}
function healthLine() {
  const last = lastPass();
  return Number.isFinite(last.at) ? `Storage · last prune ${new Date(last.at).toISOString()} · ${last.bytesFreed} bytes freed${last.more ? ' · more to scan' : ''}${last.errors ? ' · ' + last.errors + ' errors' : ''}`
    : 'Storage · last prune never · 0 bytes freed';
}

// Keep the fields needed by task-doc.location, wait, the overview, acknowledgements and
// brief results. In particular, the request can contain entire earlier reports in its context.
function summary(job) {
  const keep = ['id', 'state', 'title', 'cwd', 'project', 'thread', 'ownerLeader', 'account', 'provider', 'agent', 'model', 'effort',
    'pinnedAccount', 'pinnedModel', 'createdAt', 'startedAt', 'finishedAt', 'code', 'isError', 'sessionId',
    'parentId', 'followUp', 'flags', 'flagAt', 'acks', 'concurrentProtected', 'localCompute', 'deadlineAt',
    'deadlineCancelled', 'deadlinePassedAt', 'tokens', 'files', 'changes', 'changesTotal', 'changedPaths', 'outputFile'];
  const result = {};
  for (const key of keep) if (job[key] !== undefined) result[key] = job[key];
  const r = job.request;
  if (r) result.request = { thread: r.thread, docThread: r.docThread, isolated: r.isolated, agent: r.agent, model: r.model, account: r.account };
  result.relaySummary = job.relaySummary || require('./project').parseSummary(job.report).summary || undefined;
  if (!result.relaySummary) result.reportPreview = String(job.reportPreview || job.summary || job.report || '').slice(0, 1500) || undefined;
  result.pruned = true;
  return JSON.stringify(result, null, 2);
}

// Only names Relay owns, directly in jobs/. Never follow a path supplied by a record (in
// particular provider transcripts, handoff indexes, and output_file may live elsewhere).
const jobName = /^([a-z0-9-]{4,40})\.(json|log|cancel|jsonl|transcript(?:\.jsonl?|\.txt|\.log)?|stdout|stderr)$/;
const historyName = /^([a-z0-9_-]{1,100}|~[a-f0-9]{64})\.history\.md$/;
function entries(dir) {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

// A pipeline, plain then and a dialogue all use the same chain links. Index both directions
// before expiring anything, including when the parked leaf is in a later batch. The checkpoint
// only needs links and live references, never the prompts/reports or one row per finished job.
function indexJob(cursor, id) {
  const job = jobs.read(id);
  if (!job || job.id !== id) { cursor.live.push(id); return; }
  for (const other of [job.parentId, job.followUp?.id]) {
    if (jobs.validId(other)) cursor.links.push([id, other]);
  }
  if (jobs.FINISHED.has(job.state)) return;
  cursor.live.push(id);
  for (const ref of [job.resumeJobId, job.request?.resumeJobId]) if (jobs.validId(ref)) cursor.live.push(ref);
  const session = job.sessionId || job.context?.sessionId;
  if (session) cursor.sessions.push(session);
}
function protectChains(cursor) {
  const adjacent = new Map();
  for (const [a, b] of cursor.links) {
    if (!adjacent.has(a)) adjacent.set(a, []);
    if (!adjacent.has(b)) adjacent.set(b, []);
    adjacent.get(a).push(b);
    adjacent.get(b).push(a);
  }
  const live = new Set(cursor.live);
  for (const id of live) for (const other of adjacent.get(id) || []) live.add(other);
  cursor.live = [...live];
  delete cursor.links;
}

// Named sessions can be resumed long after the job finished. New thread records identify
// the last job exactly. Older ones have only the session id, sometimes only on job.context.
function resumeGuard(sessions) {
  const projects = new Map();
  return (job) => {
    const session = job.sessionId || job.context?.sessionId;
    if (session && sessions.has(session)) return true;
    if (!job.cwd) return false;
    if (!projects.has(job.cwd)) {
      const file = path.join(memory.projectDir(job.cwd), 'threads.json');
      const threads = fs.lstatSync(file, { throwIfNoEntry: false }) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
      const ids = new Set();
      const legacy = new Map();
      for (const [name, t] of Object.entries(threads)) {
        for (const id of [t.jobId, t.lastJobId, t.resumeJobId]) if (id) ids.add(id);
        if (t.sessionId && !t.jobId && !t.lastJobId) legacy.set(name, t.sessionId);
      }
      projects.set(job.cwd, { legacy, ids });
    }
    const { legacy, ids } = projects.get(job.cwd);
    if (ids.has(job.id)) return true;
    const sid = legacy.get(job.request?.thread || job.thread);
    return sid && (!session || session === sid);
  };
}

function pass(now, cursor, { dryRun, limit, onChange }) {
  const settings = store.loadSettings({ readOnly: true });
  const cutoff = now - settings.jobRetentionDays * 86400e3;
  const result = { scanned: 0, histories: 0, jobs: 0, files: 0, bytesFreed: 0, errors: 0, more: false };
  function visit(key, fn) {
    if (key <= cursor.after) return true;
    if (result.scanned >= limit) { result.more = true; return false; }
    result.scanned++;
    try { fn(); } catch { result.errors++; } // retry individual busy/damaged files next sweep
    cursor.after = key;
    return true;
  }
  // All writers use atomic rename. Only take a lock for a real change, then make sure the
  // file read for this decision is still the same one. In particular an ack can race us.
  // Creating a lock per *unchanged* job would keep invalidating the tray's directory cache.
  function change(kind, file, size, { text, guard = file, before, lockFile = guard }) {
    const bytes = size - (text === undefined ? 0 : Buffer.byteLength(text));
    if (bytes <= 0 && text !== undefined) return; // a small record can already be shorter than its summary
    if (!dryRun) lock.withFileLock(lockFile, () => {
      const current = fs.lstatSync(guard, { throwIfNoEntry: false });
      if (current?.ino !== before?.ino || current?.mtimeMs !== before?.mtimeMs || current?.size !== before?.size) {
        throw Error('Changed during pruning');
      }
      if (text === undefined) fs.unlinkSync(file);
      else lock.writeFileAtomic(file, text);
    }, { timeoutMs: 0 });
    result[kind]++;
    result.bytesFreed += bytes;
    onChange?.({ kind, file, bytes });
  }

  if (!cursor.phase) Object.assign(cursor, { phase: 'history', after: '' });
  if (cursor.phase === 'history') {
    const root = path.join(store.home(), 'projects');
    for (const project of entries(root)) {
      if (!project.isDirectory() || project.name < cursor.after.split('\0')[0]) continue;
      const tasks = path.join(root, project.name, 'tasks');
      if (!visit(project.name + '\0', () => {})) return result;
      for (const entry of entries(tasks)) {
        const m = entry.isFile() && historyName.exec(entry.name);
        if (!m) continue;
        const file = path.join(tasks, entry.name);
        if (!visit(project.name + '\0' + entry.name, () => {
          const st = fs.lstatSync(file);
          if (!st.isFile()) return;
          const old = fs.readFileSync(file, 'utf8');
          const next = docs.trimHistory(old, settings.taskDocHistoryKeep);
          if (next !== old) change('histories', file, st.size, { text: next, before: st, lockFile: path.join(tasks, m[1] + '.md') });
        })) return result;
      }
    }
    Object.assign(cursor, { phase: 'links', after: '', live: [], links: [], sessions: [] });
  }

  const names = entries(jobs.dir()).filter(e => e.isFile() && jobName.test(e.name)).map(e => e.name);
  // Give the sweep a fixed end even when new jobs arrive faster than we can process them.
  cursor.end ??= names.at(-1) || '';
  if (cursor.phase === 'links') {
    for (const name of names) {
      if (name > cursor.end) break;
      const [, id, type] = jobName.exec(name);
      if (type === 'json' && !visit(name, () => indexJob(cursor, id))) return result;
    }
    protectChains(cursor);
    Object.assign(cursor, { phase: 'jobs', after: '' });
  }
  const live = new Set(cursor.live);
  const resumed = resumeGuard(new Set(cursor.sessions));
  for (const name of names) {
    if (name > cursor.end) break;
    const [, id, type] = jobName.exec(name);
    if (live.has(id)) continue;
    const record = jobs.jobFile(id);
    const file = path.join(jobs.dir(), name);
    if (!visit(name, () => {
      const st = fs.lstatSync(record, { throwIfNoEntry: false });
      if (!st) {
        // Preserve the old orphan cleanup for log/cancel files left by a late writer.
        if (type === 'log' || type === 'cancel') {
          const orphan = fs.lstatSync(file);
          if (orphan.isFile() && orphan.mtimeMs < cutoff) change('files', file, orphan.size, { guard: record });
        }
        return;
      }
      if (!st.isFile()) return;
      const job = jobs.read(id);
      if (job?.id !== id || !jobs.FINISHED.has(job.state) || !(job.finishedAt > 0 && job.finishedAt < cutoff) || resumed(job)) return;
      if (type === 'json') {
        if (!job.pruned) change('jobs', file, st.size, { text: summary(job), before: st });
      } else {
        const sidecar = fs.lstatSync(file);
        if (sidecar.isFile()) change('files', file, sidecar.size, { guard: record, before: st });
      }
    })) return result;
  }
  return result;
}

function prune(now, { dryRun = false, limit = dryRun ? Infinity : LIMIT, onChange } = {}) {
  // A preview covers the whole home, independent of the automatic cursor. No locks or writes.
  if (dryRun) return pass(now ?? Date.now(), {}, { dryRun, limit, onChange });
  const run = () => {
    // Read the clock under lock so a competing pass cannot look like a clock rollback.
    now ??= Date.now();
    const last = lastPass();
    if (!due(last, now)) return { skipped: true };
    lock.writeJson(stamp(), { ...last, startedAt: now });
    const cursor = lock.readJson(checkpoint(), {});
    const result = pass(now, cursor, { dryRun, limit, onChange });
    lock.writeJson(checkpoint(), result.more ? cursor : {});
    lock.writeJson(stamp(), { startedAt: now, at: now, ...result });
    return result;
  };
  try { return lock.withFileLock(stamp(), run, { timeoutMs: 0, staleMs: INTERVAL }); }
  catch (e) {
    if (e.code === 'ELOCKTIMEOUT') return { skipped: true }; // another process won the hourly pass
    throw e;
  }
}

module.exports = { prune, schedule, healthLine, INTERVAL };
if (require.main === module) prune();
