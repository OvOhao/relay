'use strict';
// The memory that survives between worker runs. Workers are separate Claude sessions that cannot
// see the dispatcher's conversation, so continuity is built from four things, all kept outside
// the user's repo under ~/.relay/projects/<project>/:
//   threads.json  named worker sessions (resumed with --resume, even across accounts)
//   ledger.jsonl  what every worker did here: summary, files, open issues
//   lock.json     one worker per folder at a time (no two accounts editing the same files)
//   queue/        tickets of the jobs waiting for that folder, served first come, first served
//   runs/         live status for the Relay panel

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const store = require('./store');
const paths = require('./paths');
const fslock = require('./fslock');

function projectDir(cwd) {
  const abs = paths.expand(path.resolve(cwd));
  const key = crypto.createHash('sha1').update(abs.toLowerCase()).digest('hex').slice(0, 10);
  const slug = path.basename(abs).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
  return path.join(store.home(), 'projects', `${slug}-${key}`);
}
const file = (cwd, name) => path.join(projectDir(cwd), name);

function readJson(f, fallback) {
  try { return fslock.readJson(f, fallback); } catch { return fallback; }
}
const writeJson = (f, data) => fslock.writeJson(f, data);

// ---- threads ----
const listThreads = (cwd) => readJson(file(cwd, 'threads.json'), {});
const getThread = (cwd, name) => listThreads(cwd)[name] || null;
function claimThread(cwd, name, caller, force, save, identity) {
  const leaders = require('./leaders');
  const f = file(cwd, 'thread-owners.json');
  fslock.withFileLock(f, () => {
    const owners = new Map(Object.entries(fslock.readJson(f, {})));
    const prior = getThread(cwd, name);
    const ownerLeader = owners.get(name) || (prior ? leaders.owner(prior) : caller);
    leaders.authorize({ ownerLeader }, caller, force, 'Thread ' + name + ' in ' + cwd, save);
    if (save && !owners.has(name)) {
      owners.set(name, ownerLeader);
      writeJson(f, Object.fromEntries(owners));
    }
    // Publish an account pin (with its model) at admission so another request can inherit it while this job is queued
    // or running. A model asked for without an account stays with its own call.
    if (save && identity?.account) {
      const { account, model, provider, isolated } = identity;
      putThread(cwd, name, previous => ({
        ...(previous ? {} : { provider, isolated: !!isolated, ...(identity.sealed ? { sealed: true } : {}) }),
        pinnedAccount: account || null, pinnedModel: model || null, updatedAt: previous?.updatedAt || 0,
      }));
    }
  });
}
function putThread(cwd, name, data) {
  const f = file(cwd, 'threads.json');
  fslock.withFileLock(f, () => { // two windows finishing threads of the same project at once must not drop one
    const all = readJson(f, {});
    const ownerLeader = readJson(file(cwd, 'thread-owners.json'), {})[name] || require('./leaders').legacy();
    const changes = typeof data === 'function' ? data(all[name]) : data;
    all[name] = { ownerLeader, ...(all[name] || { createdAt: Date.now() }), updatedAt: Date.now(), ...changes };
    writeJson(f, all);
  });
}

// ---- ledger ----
function appendLedger(cwd, entry) {
  fs.mkdirSync(projectDir(cwd), { recursive: true });
  // which folder this ledger belongs to (the folder name is a hash): the panel's "recent folders" list
  const where = file(cwd, 'folder.json');
  if (!fs.existsSync(where)) { try { fslock.writeJson(where, { cwd: path.resolve(cwd) }); } catch { /* only for the list */ } }
  fs.appendFileSync(file(cwd, 'ledger.jsonl'), `${JSON.stringify({ at: Date.now(), project: path.basename(path.resolve(cwd)), ...entry })}\n`);
}
function readLedger(cwd) {
  try {
    return fs.readFileSync(file(cwd, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
// The newest finished worker runs across every project, for the panel's "Recent" list. Only the tail of each
// ledger is read, so a long history stays cheap. Older entries carry no project name: it comes from the folder.
// The panel asks often: the answer is kept while no ledger changed (same files, sizes and mtimes).
const recentCache = { sig: '', limit: 0, out: [] };
function recentRuns(limit = 6) {
  const root = path.join(store.home(), 'projects');
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch { return []; }
  const ledgers = [];
  for (const d of dirs) {
    try {
      const { size, mtimeMs } = fs.statSync(path.join(root, d, 'ledger.jsonl'));
      ledgers.push({ d, size, mtimeMs });
    } catch { /* no ledger */ }
  }
  const sig = `${root}|${ledgers.map(({ d, size, mtimeMs }) => `${d}:${size}:${mtimeMs}`).join('|')}`;
  if (sig === recentCache.sig && limit === recentCache.limit) return recentCache.out.map((r) => ({ ...r }));
  // The stable timestamp sort below preserves this order for ties. Later lines
  // win within a ledger. Across projects we only know the last write to each file.
  ledgers.sort((a, b) => b.mtimeMs - a.mtimeMs || a.d.localeCompare(b.d));
  const out = [];
  for (const { d, size } of ledgers) {
    let text = '';
    try {
      const f = path.join(root, d, 'ledger.jsonl');
      const n = Math.min(size, 64 * 1024);
      const buf = Buffer.alloc(n);
      const fd = fs.openSync(f, 'r');
      try { fs.readSync(fd, buf, 0, n, size - n); } finally { fs.closeSync(fd); }
      text = buf.toString('utf8');
      if (n < size) text = text.slice(text.indexOf('\n') + 1); // drop the cut-off first line
    } catch { continue; }
    const runs = [];
    for (const line of text.split('\n').filter(Boolean)) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (e.kind === 'ack' || e.kind === 'note') continue; // a flag resolved with relay_ack, a note Relay added: not a run
      runs.push({
        project: e.project || d.replace(/-[0-9a-f]{10}$/, ''), thread: e.thread || '', title: e.title || '',
        account: e.account || '', ok: e.ok !== false, at: Number(e.at) || 0,
        ...(Array.isArray(e.flags) && e.flags.length ? { flags: e.flags } : {}), ...(e.jobId ? { jobId: String(e.jobId) } : {}),
      });
    }
    out.push(...runs.slice(-limit).reverse());
  }
  const top = out.sort((a, b) => b.at - a.at).slice(0, limit);
  Object.assign(recentCache, { sig, limit, out: top });
  return top.map((r) => ({ ...r }));
}
// The project folders workers worked in, most recent first (from each ledger's folder.json), for the panel's dispatch
// dialog: [{ cwd, at }]. Folders that no longer exist are left out.
function recentProjects(limit = 15) {
  const root = path.join(store.home(), 'projects');
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch { return []; }
  const out = [];
  for (const d of dirs) {
    const meta = readJson(path.join(root, d, 'folder.json'), null);
    if (!meta || !meta.cwd || !fs.existsSync(meta.cwd)) continue;
    let at = 0;
    try { at = fs.statSync(path.join(root, d, 'ledger.jsonl')).mtimeMs; } catch { /* no ledger yet */ }
    out.push({ cwd: meta.cwd, at });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, limit);
}
const stamp = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

// Older orphan notes only saved command text. Recognize the known launchd daemons
// in those notes by their system executable path, retaining other processes in mixed notes.
function ledgerNote(entry) {
  if (entry.kind !== 'note' || !entry.flags?.includes('LOCAL_ORPHANS')) return entry;
  const prefix = 'LOCAL_ORPHANS: still running after the job ended: ';
  if (!entry.summary?.startsWith(prefix)) return entry;
  const processes = entry.summary.slice(prefix.length).replace(/\.$/, '').split(/ \| (?=pid \d+ )/);
  const kept = processes.filter((p) => !/^pid \d+ \/(?:System|usr\/libexec)\/(?:[^|]*\/)?(?:mdworker_shared|contactsd|powerexperienced)(?:\s|$)/.test(p));
  return kept.length ? { ...entry, summary: prefix + kept.join(' | ') + '.' } : null;
}

// Markdown the next worker (or the dispatcher after its context was compacted) can read.
// `sinceMs` + `excludeThread` give a resumed worker only what the OTHER threads did meanwhile.
function ledgerText(cwd, { sinceMs = 0, excludeThread = '', maxChars = 3000 } = {}) {
  const blocks = readLedger(cwd)
    .filter((e) => e.at > sinceMs && (!excludeThread || e.thread !== excludeThread))
    .map(ledgerNote).filter(Boolean)
    .map((e) => (e.kind === 'ack' ? [
      `### ${stamp(e.at)} · flags resolved by the leader (relay_ack) · ${e.account || '?'}`,
      `Task: ${e.title}`,
      e.summary ? `Result: ${e.summary}` : '',
    ] : e.kind === 'note' ? [
      `### ${stamp(e.at)} · Relay note · ${e.title}${Array.isArray(e.flags) && e.flags.length ? ` · ${e.flags.join(' · ')}` : ''}`,
      e.summary || '',
    ] : [
      `### ${stamp(e.at)} · thread "${e.thread || '(one-off)'}" · ${e.account || 'worker'}${e.ok === false ? ' · NOT FINISHED' : ''}${e.isolated ? ' · isolated' : ''}${Array.isArray(e.flags) && e.flags.length ? ` · ${e.flags.join(' · ')}` : ''}`,
      `Task: ${e.title}`,
      e.summary ? `Result: ${e.summary}` : '',
      e.relaySummary ? `Status: ${e.relaySummary.status || '?'}${e.relaySummary.next_step ? ` · next: ${e.relaySummary.next_step}` : ''}${e.relaySummary.decisions_needed && e.relaySummary.decisions_needed.length ? ` · decisions needed: ${e.relaySummary.decisions_needed.join('; ')}` : ''}` : '',
      e.outputFile ? `Report file: ${e.outputFile}` : '',
      e.files && e.files.length ? `Files touched: ${e.files.join(', ')}` : '',
      e.concurrentChanges ? `Concurrent changes by other jobs (not attributed to this one): ${e.concurrentChanges} file${e.concurrentChanges === 1 ? '' : 's'}` : '',
      e.commands && e.commands.length ? `Commands run: ${e.commands.slice(-3).map((c) => String(c).slice(0, 72)).join(' | ')}` : '',
    ]).filter(Boolean).join('\n'));
  let text = blocks.join('\n\n');
  if (text.length > maxChars) {
    const prefix = '…(older entries omitted)\n'.slice(0, maxChars);
    text = prefix + text.slice(text.length - maxChars + prefix.length);
  }
  return text;
}

// ---- one worker per folder ----
// The lock's pid is the long-lived Relay process of a whole Claude window, so "is the pid alive" alone would let a
// dead or stuck run inside a living window block the folder for hours. The owner therefore refreshes `beat` every
// few seconds while it holds the lock; a lock whose owner is gone or has stopped beating is free to take over.
const alive = fslock.alive;
const BEAT_MS = Number(process.env.RELAY_LOCK_BEAT_MS) || 5000; // tests shorten it
const STALE_MS = 45000;
const heldLocks = new Map(); // token -> release(): every folder lock / queue ticket this process holds

function lockStale(cur) {
  if (!cur || typeof cur !== 'object') return false;
  if (cur.unreadable) return Date.now() - cur.at > STALE_MS;
  if (!cur.pid || !alive(cur.pid)) return true;
  if (cur.pid === process.pid && cur.token && !heldLocks.has(cur.token)) return true; // ours by pid, but no run of ours holds it
  return Date.now() - (Number(cur.beat || cur.at) || 0) > STALE_MS;
}

// null = no lock. Unreadable means "still being written" (exclusive create, then write) unless it stays that way.
function readLock(f) {
  let text;
  try {
    text = fslock.retrying(() => fs.readFileSync(f, 'utf8'), { tries: 10, codes: new Set(['EBUSY', 'EPERM', 'EACCES']) });
  } catch (e) {
    return e.code === 'ENOENT' ? null : { unreadable: true, at: Date.now() };
  }
  try { return JSON.parse(text); } catch { /* fall through */ }
  try { return { unreadable: true, at: fs.statSync(f).mtimeMs }; } catch { return null; }
}

let exitHooked = false;
function releaseAll() {
  for (const release of [...heldLocks.values()]) { try { release(); } catch { /* best effort on the way out */ } }
}
// A process that is going away must never leave a folder locked: release on exit and on Ctrl-C / termination.
// The signal handlers only exit by themselves when nobody else (src/mcp.js) handles the signal.
function hookExit() {
  if (exitHooked) return;
  exitHooked = true;
  process.on('exit', releaseAll);
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.on(sig, () => { releaseAll(); if (process.listenerCount(sig) === 1) process.exit(code); });
  }
}

// This process now holds `f`: beat until released; release removes it only while it is still ours (pid + token).
function own(f, mine) {
  hookExit();
  const beat = setInterval(() => {
    try {
      fslock.withFileLock(f, () => {
        const cur = readLock(f);
        if (cur && cur.pid === process.pid && cur.token === mine.token) writeJson(f, { ...cur, beat: Date.now() });
        else clearInterval(beat); // taken over (we were judged stuck) or removed: stop pretending
      });
    } catch { /* a missed beat is harmless: the next one comes in a few seconds */ }
  }, BEAT_MS);
  beat.unref();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearInterval(beat);
    heldLocks.delete(mine.token);
    try {
      fslock.withFileLock(f, () => {
        const cur = readLock(f);
        if (cur && cur.pid === process.pid && cur.token === mine.token) fslock.retrying(() => fs.rmSync(f, { force: true }));
      });
    } catch { /* not removable right now: its stopped heartbeat frees it within STALE_MS */ }
  };
  heldLocks.set(mine.token, release);
  return release;
}

// One attempt: { release } when this process now holds the folder, else { busy: <the current holder> }.
function acquireLock(cwd, info = {}) {
  const f = file(cwd, 'lock.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const now = Date.now();
  const mine = { pid: process.pid, token: fslock.token(), at: now, beat: now, thread: '', ...info };
  try {
    fs.writeFileSync(f, JSON.stringify(mine), { flag: 'wx' }); // exclusive create: exactly one creator wins
    return { release: own(f, mine) };
  } catch (e) {
    if (e.code !== 'EEXIST' && !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
  }
  // Someone holds it (or it is being deleted). Judging it stale and taking it over happens under a file lock, so
  // two processes never both take over the same stale lock, and its owner cannot release or beat halfway through.
  let busy = null;
  try {
    fslock.withFileLock(f, () => {
      const cur = readLock(f);
      if (!cur) {
        try { fs.writeFileSync(f, JSON.stringify(mine), { flag: 'wx' }); } catch { busy = { thread: '?' }; }
      } else if (lockStale(cur)) {
        writeJson(f, mine);
      } else {
        busy = cur;
      }
    });
  } catch {
    busy = busy || { thread: '?' };
  }
  return busy ? { busy } : { release: own(f, mine) };
}

// The current live holder of the folder, or null.
const lockHolder = (cwd) => { const cur = readLock(file(cwd, 'lock.json')); return cur && !lockStale(cur) ? cur : null; };

// ---- waiting for a folder: first come, first served ----
// Every job that finds the folder busy leaves a ticket in queue/, stamped with its arrival time. Only the oldest
// live ticket may try the lock, so jobs run in the order they arrived. Tickets beat like locks; one whose owner
// died or stopped beating is thrown away, so a crashed window never blocks the line.
const queueDir = (cwd) => path.join(projectDir(cwd), 'queue');

// A dispatched job keeps its place until its runner takes over the ticket.
// The provisional ticket expires like any other if startup fails.
function folderTicket(cwd, info, pid = process.pid) {
  const now = Date.now();
  const mine = { pid, token: fslock.token(), at: info.at || now, beat: now, thread: info.thread || '', scopes: info.scopes || null };
  const key = info.jobId ? 'job-' + path.basename(info.jobId) + '-' + pid : String(now).padStart(15, '0') + '-' + pid + '-' + mine.token;
  const f = path.join(queueDir(cwd), key + '.json');
  writeJson(f, mine);
  return { f, mine };
}
function joinQueue(cwd, info = {}) {
  const { f, mine } = folderTicket(cwd, info);
  return { token: mine.token, release: own(f, mine) };
}

// The live tickets in arrival order; dead ones are removed on the way.
function queue(cwd) {
  const dir = queueDir(cwd);
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const n of names) {
    const f = path.join(dir, n);
    const t = readLock(f);
    if (!t) continue;
    if (lockStale(t)) {
      try {
        fslock.withFileLock(f, () => { if (lockStale(readLock(f))) fs.rmSync(f, { force: true }); });
      } catch { /* next round */ }
      continue;
    }
    if (!t.unreadable) out.push({ ...t, name: n });
  }
  return out.sort((a, b) => a.at - b.at || (a.name < b.name ? -1 : 1));
}

// ---- live runs, for the panel ----
const runsDir = () => path.join(store.home(), 'runs');
// The panel's live view must never take a job down: a status write that fails (another process reading the
// file at that instant, a full disk) is skipped, the next one comes a moment later.
function writeRun(id, data) {
  try { writeJson(path.join(runsDir(), `${id}.json`), { id, pid: process.pid, ...data }); } catch { /* next tick */ }
}
function removeRun(id) {
  try { fslock.retrying(() => fs.rmSync(path.join(runsDir(), `${id}.json`), { force: true }), { tries: 10 }); } catch { /* gone */ }
}
function listRuns({ includeQueued = true } = {}) {
  let names = [];
  try { names = fs.readdirSync(runsDir()); } catch { /* there may still be queued jobs */ }
  const out = [];
  for (const n of names) {
    const f = path.join(runsDir(), n);
    const r = readJson(f, null);
    if (!r) continue;
    if (!alive(r.pid) && Date.now() - (r.updatedAt || 0) > 10000) { try { fs.rmSync(f, { force: true }); } catch { /* gone */ } continue; }
    out.push(r);
  }
  // The panel and job views also show the process-free queue. Capacity and
  // worker-side readers request just the real run files.
  if (includeQueued) {
    const live = new Set(out.map(r => r.jobId));
    for (const t of require('./scheduler').waiting()) if (!live.has(t.jobId)) out.push(t);
  }
  return out;
}

// ---- scoped locks: jobs that change different parts of one project run side by side ----
// A job names the folders it will change (its scopes, absolute paths inside or equal to the project folder). Two jobs
// clash when one's scope contains the other's; a job without scopes reserves the whole project folder. Each holder is a
// file in <project>/locks/, created and checked under one file lock so two jobs never both decide they are clear.
const locksDir = (cwd) => path.join(projectDir(cwd), 'locks');
const norm = (p) => paths.key(p).replace(/[\\/]+$/, '');
function overlaps(a, b) {
  const x = norm(a).toLowerCase();
  const y = norm(b).toLowerCase();
  return x === y || x.startsWith(y + path.sep) || y.startsWith(x + path.sep);
}
const scopesOf = (cwd, t) => (t && Array.isArray(t.scopes) && t.scopes.length ? t.scopes : [cwd]);
const clash = (cwd, a, b) => scopesOf(cwd, a).some((x) => scopesOf(cwd, b).some((y) => overlaps(x, y)));

function liveScopeLocks(cwd, { legacy = true } = {}) {
  const dir = locksDir(cwd);
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { /* none yet */ }
  const out = [];
  for (const n of names) {
    const t = readLock(path.join(dir, n));
    if (t && !t.unreadable && !lockStale(t)) out.push(t);
  }
  const whole = legacy ? lockHolder(cwd) : null; // a whole-folder lock (one job per folder, or an older Relay tool)
  if (whole) out.push({ ...whole, scopes: null });
  return out;
}

// One attempt: { release } when this job now holds its scopes, else { busy: <a holder it clashes with> }.
function acquireScopes(cwd, scopes, info = {}, { legacy = true } = {}) {
  const dir = locksDir(cwd);
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const mine = { pid: process.pid, token: fslock.token(), at: now, beat: now, thread: '', ...info, scopes: scopes && scopes.length ? scopes : null };
  const f = path.join(dir, `${now}-${process.pid}-${mine.token}.json`);
  let busy = null;
  let whole = null;
  try {
    fslock.withFileLock(path.join(dir, 'all'), () => {
      for (const n of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) { // clear holders that stopped beating
        const p = path.join(dir, n);
        const t = readLock(p);
        if (t && lockStale(t)) { try { fs.rmSync(p, { force: true }); } catch { /* next time */ } }
      }
      if (!mine.scopes) {
        // The whole folder: the same lock.json as always (older Relay tools see it), once no scoped job holds a part.
        busy = liveScopeLocks(cwd).find((t) => t.scopes) || null;
        if (!busy) {
          whole = acquireLock(cwd, info);
          if (whole.busy) busy = whole.busy;
        }
      } else {
        busy = liveScopeLocks(cwd, { legacy }).find((t) => clash(cwd, t, mine)) || null;
        if (!busy) writeJson(f, mine);
      }
    });
  } catch {
    busy = busy || { thread: '?' };
  }
  if (busy) return { busy };
  return whole ? whole : { release: own(f, mine) };
}

module.exports = {
  recentProjects,
  projectDir, claimThread, listThreads, getThread, putThread, appendLedger, readLedger, recentRuns, ledgerText,
  acquireLock, lockHolder, folderTicket, joinQueue, queue, releaseAll, writeRun, removeRun, listRuns, STALE_MS,
  acquireScopes, liveScopeLocks, overlaps, clash,
};
