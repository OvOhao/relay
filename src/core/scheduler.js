'use strict';
// Job records are the durable queue. queue.json is a disposable, compact view for
// the panel and foreground picks. Only a scheduler pass writes it. No pending job
// owns a process, a heartbeat, a folder lock or a pick lock.
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const lock = require('./fslock');
const store = require('./store');
const leaders = require('./leaders');
const jobs = require('./jobs');
const memory = require('./memory');
const engine = require('./engine');
const { providerOf } = require('./backends');

const file = () => path.join(store.home(), 'queue.json');
const snapshot = () => lock.readJson(file(), {});
const TICK_MS = 2000;
const FRESH_MS = 10000;

function waiting() {
  const s = snapshot();
  // A crashed scheduler's last snapshot must never block a foreground pick.
  return Date.now() - s.at < 30000 ? s.waiting || [] : [];
}

function counts(records, runs) {
  const active = new Set(runs.filter(r => r.pid && r.status === 'running').map(r => r.pid));
  const owners = new Map();
  const result = new Map();
  for (const j of records) {
    if (!['queued', 'waiting for worker', 'waiting for folder'].includes(j.state) || active.has(j.pid)) continue;
    if (!owners.has(j.ownerLeader)) owners.set(j.ownerLeader, leaders.owner(j));
    const owner = owners.get(j.ownerLeader);
    result.set(owner, (result.get(owner) || 0) + 1);
  }
  return result;
}

// Serialize the check with publication, including across separate MCP windows.
// Only new submissions are refused. Wakes and already accepted chains keep their place.
function admit(owner, publish) {
  lock.withFileLock(file(), () => {
    const settings = store.loadSettings();
    const queued = jobs.listQueued();
    if (queued.length >= settings.maxQueuedPerLeader) {
      const n = counts(queued, memory.listRuns({ includeQueued: false })).get(owner) || 0;
      if (n >= settings.maxQueuedPerLeader) {
        throw Error(`Leader ${owner} has ${n} queued jobs (maxQueuedPerLeader is ${settings.maxQueuedPerLeader}). Batch work into fewer jobs with many items per job, or wait for the queue to drain before calling relay_start again.`);
      }
    }
    publish(settings);
  });
}

function ticket(j, registry, now) {
  const r = j.request;
  const pin = j.pinnedAccount || r.account;
  const provider = providerOf(j);
  const code = provider === 'codex' && !r.readOnly;
  const workers = registry.filter(a => providerOf(a) === provider && store.isWorker(a));
  let allowed = workers.filter(a => store.acceptsJobs(a) && (!code || store.acceptsWriteJobs(a)));
  const matches = pin ? store.matchingAccounts(registry, pin).filter(a => providerOf(a) === provider) : [];
  const pins = matches.filter(a => allowed.includes(a));
  const usePin = pin && (!r.accountFallback || pins.some(a => store.isReady(a, now)));
  if (usePin) allowed = pins;
  // Codex wakes resume on the original account unless it stopped taking this kind of job.
  if (j.pendingWake && provider === 'codex' && !usePin && allowed.some(a => a.name === j.account)) {
    allowed = allowed.filter(a => a.name === j.account);
  }
  const accepts = allowed.map(a => a.name);
  const t = {
    id: 'queued-' + j.id, jobId: j.id, token: j.id, ownerLeader: j.ownerLeader, kind: 'worker',
    cwd: j.cwd, project: j.project, title: j.title, thread: r.thread, provider, priority: jobs.priorityOf(j),
    wake: !!j.pendingWake, at: j.pendingWake ? j.queuedAt : j.createdAt, status: 'waiting', account: null,
    accepts, ...(usePin ? { pinned: accepts, pinnedAccount: pin } : {}),
  };
  const resets = allowed.filter(a => !a.needsLogin && a.blockedUntil > now);
  if (!allowed.some(a => store.isReady(a, now)) && resets.length) t.waitingUntil = Math.min(...resets.map(a => a.blockedUntil));
  if (usePin) t.waitReason = engine.pinWaitReason(pin, matches, now, code) || `waiting for ${pin} — full`;
  else if (t.waitingUntil || !allowed.length) {
    const reason = t.waitingUntil ? 'reset' : workers.some(store.acceptsJobs) ? 'nocode' : 'paused';
    t.waitReason = workers.length ? require('./workers').waitReason(provider, code, reason, t.waitingUntil) : `no ${provider} worker is available`;
  }
  return t;
}

// Match the worker's folder rules before allocating a slot. The real lock is
// still taken by runWorker. Include launches not yet far enough to own it.
function folderFor(j, settings, folders) {
  if (j.request.readOnly || j.pendingWake) return null;
  const scopes = j.queueScopes !== undefined ? j.queueScopes : require('./workers').cleanScopes(j.cwd, j.request.scope, j.request.writePaths).scopes;
  if (!settings.folderLock && !scopes) return null;
  const key = require('./paths').key(j.cwd);
  if (!folders.has(key)) folders.set(key, [
    ...memory.liveScopeLocks(j.cwd, { legacy: !!settings.folderLock }),
    ...memory.queue(j.cwd).map(t => ({ ...t, waitingAt: t.at })),
  ]);
  return { holders: folders.get(key), scopes };
}

function dispatch(j, account, env, ownWake, folder) {
  // Spawn under the record lock. The child takes this lock to claim the record,
  // so the reservation is visible before it can run. Cancellation uses it too.
  let launched = false;
  jobs.update(j.id, cur => {
    if (cur.state !== 'queued' || cur.pid || fs.existsSync(jobs.cancelFile(cur.id))) return null;
    if ((cur.onDeadline === 'cancel' && cur.deadlineAt && cur.deadlineAt <= Date.now())
        || (cur.queueUntil && cur.queueUntil <= Date.now())) return null;
    try {
      const child = cur.id === ownWake ? process : jobs.spawnRunner(cur.id, env);
      if (!child.pid) throw Error('No runner pid was returned.');
      if (folder) {
        try { memory.folderTicket(cur.cwd, { scopes: folder.scopes, at: cur.createdAt, jobId: cur.id, thread: cur.request.thread }, child.pid); }
        catch { /* the child will take its own ticket */ }
      }
      launched = true;
      return { ...cur, pid: child.pid, dispatchAccount: account, runnerStartedAt: cur.id === ownWake ? Date.now() : null };
    } catch (e) {
      return { ...cur, state: 'failed', code: 'spawn_failed', isError: true, finishedAt: Date.now(),
        report: `Relay error: could not start the background job: ${e.message}` };
    }
  });
  if (!launched) jobs.settleQueued(j);
  return launched;
}

function plan(records, env, ownWake, own) {
  const registry = store.load();
  const settings = store.loadSettings();
  const now = store.nowSec();
  const runs = memory.listRuns({ includeQueued: false });
  const byPid = new Map(runs.map(r => [r.pid, r]));
  const load = engine.activeRuns(registry, runs);
  const options = { load, max: store.jobsPerWorker(settings), now, parked: engine.parkedLoad(), cache: require('./usage').readCache() };
  const reserve = name => load.set(name, (load.get(name) || 0) + 1);
  const folders = new Map();
  const starting = new Set();
  const pending = new Map();
  const waiting = [];
  for (let j of records) {
    if (j.pid && j.dispatchAccount && !j.runnerStartedAt && !lock.alive(j.pid)) {
      j = jobs.update(j.id, c => c.pid === j.pid && !c.runnerStartedAt && c.state === 'queued' ? { ...c, pid: null } : null);
      if (!j || j.state !== 'queued') continue;
    }
    if (j.pid) {
      const run = byPid.get(j.pid);
      if (j.dispatchAccount && !run?.account && !run?.workerAt && run?.phase !== 'checks' && lock.alive(j.pid)) {
        reserve(j.dispatchAccount);
        starting.add(j.pid);
        const folder = folderFor(j, settings, folders);
        if (folder) folder.holders.push({ scopes: folder.scopes });
      }
      continue;
    }
    j = jobs.settleQueued(j);
    if (j.state !== 'queued' || j.pid || !j.request?.task || !j.cwd) continue;
    if (j.notStarted?.nextAt > Date.now()) {
      waiting.push({ ...ticket(j, registry, now), deferred: true, lastLine: j.lastLine });
      continue;
    }
    // A new job is launched by its submitter's own pass, so its runner gets the
    // submitter's environment. Others take it only if that pass never comes.
    if (j.fresh && j.id !== own && Date.now() - j.createdAt < FRESH_MS) {
      waiting.push({ ...ticket(j, registry, now), deferred: true, lastLine: 'Starting…' });
      continue;
    }
    pending.set(j.id, j);
  }

  const line = engine.liveTickets({ pending: false }).filter(t => !starting.has(t.pid));
  for (const j of pending.values()) line.push(ticket(j, registry, now));
  const ready = registry.filter(a => store.acceptsJobs(a) && store.isReady(a, now));
  const positions = new Map();
  for (const t of line.sort(engine.before)) {
    const j = pending.get(t.jobId);
    const folder = j && folderFor(j, settings, folders);
    if (folder && folder.holders.some(h => (!h.waitingAt || h.waitingAt <= j.createdAt) && memory.clash(j.cwd, h, folder))) {
      t.scopes = folder.scopes;
      t.folderPos = 1;
      t.lastLine = 'Waiting for another worker changing the same files…';
      waiting.push(t);
      continue;
    }
    const pool = ready.filter(a => providerOf(a) === t.provider);
    const codexFull = t.provider === 'codex' && engine.codexFull(registry, load);
    let account = codexFull ? null : engine.ticketAccount(t, pool, options);
    // A read-only check may switch providers on a quota limit. The runner
    // performs the actual switch (including its session handoff).
    if (!account && j?.pendingWake && t.waitingUntil && j.request.readOnly && !j.pinnedModel && !t.pinned) {
      const other = ready.filter(a => providerOf(a) !== t.provider && store.cleanEffort(j.request.effort, providerOf(a)) !== null
        && (providerOf(a) !== 'codex' || !engine.codexFull(registry, load)));
      account = engine.ticketAccount({}, other, options);
    }
    if (account && (!j || dispatch(j, account.name, env, ownWake, folder))) {
      reserve(account.name);
      if (folder) folder.holders.push({ scopes: folder.scopes });
    } else if (!account) {
      const pos = (positions.get(t.provider) || 0) + 1;
      positions.set(t.provider, pos);
      if (!j) continue;
      // An accepted chain retries even when the login is still missing.
      // Check that here without starting another process just to get no_account.
      if (j.notStarted && !pool.length && !j.pendingWake) {
        const park = require('./park');
        const at = Date.now();
        jobs.update(j.id, c => c.pid || c.state !== 'queued' ? null : {
          ...c, notStarted: { ...c.notStarted, tries: c.notStarted.tries + 1, at, nextAt: at + park.RETRY_MINUTES * park.minuteMs() },
        });
      }
      t.queuePos = pos;
      if (!t.waitReason && !codexFull) {
        const reason = engine.capacityWait(pool.filter(a => t.accepts.includes(a.name)), load, options.max);
        t.waitReason = require('./workers').waitReason(t.provider, false, reason);
      }
      t.lastLine = t.waitReason ? `Waiting for a worker: ${t.waitReason}.` : `Waiting for a free worker: #${pos} in line (priority ${t.priority}).`;
      waiting.push(t);
    }
  }
  return waiting;
}

// A single timer covers quota resets and deadlines without a tray. Its pid
// is claimed under the scheduler lock. It exits on tray takeover or an empty queue.
function startTimer(env) {
  const child = childProcess.spawn(process.execPath, [__filename], {
    cwd: store.home(), detached: true, windowsHide: true, stdio: 'ignore',
    env: process.versions.electron ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env,
  });
  child.on('error', () => {});
  child.unref();
  return child.pid;
}

function drain({ env = process.env, tray = false, timer = false, leaving = false, ownWake, own } = {}) {
  const old = snapshot();
  if (timer && old.timer !== process.pid) return false;
  const records = jobs.listQueued();
  const pending = records.some(j => !j.pid || (j.dispatchAccount && !j.runnerStartedAt && !lock.alive(j.pid)));
  const waiting = pending ? plan(records, env, ownWake, own) : [];
  const at = Date.now();
  const recent = at - old.beat < 15000;
  const trayPid = tray ? process.pid : !leaving && recent && old.tray && lock.alive(old.tray) ? old.tray : null;
  let timerPid = null;
  if (waiting.length && !trayPid) {
    timerPid = timer ? process.pid : recent && old.timer && lock.alive(old.timer) ? old.timer : startTimer(env);
  }
  // Only a tick from the owner renews its lease. Other tool calls must not
  // keep a wedged timer (or a reused pid) alive forever.
  const beat = tray || timer || timerPid !== old.timer ? at : old.beat;
  if (trayPid !== old.tray || timerPid !== old.timer || beat - old.beat >= 6000
      || JSON.stringify(waiting) !== JSON.stringify(old.waiting)) {
    lock.writeJson(file(), { at, beat, tray: trayPid, timer: timerPid, waiting }, { space: 0 });
  }
  return timerPid === process.pid;
}

// A due park gets the wake tie-break and keeps its session, probe and manual
// request on disk. Reuse the fresh wake process only if it wins a slot now.
function queueWake(id) {
  return lock.withFileLock(file(), () => {
    const j = jobs.update(id, cur => cur.state !== 'parked' || cur.pid !== process.pid ? null : {
      ...cur, state: 'queued', pendingWake: true, queuedAt: Date.now(), queueUntil: null,
      pid: null, dispatchAccount: null, runnerStartedAt: null,
    });
    if (!j?.pendingWake || j.pid) return false;
    drain({ ownWake: id });
    return jobs.read(id)?.pid === process.pid;
  });
}

function kick(opts = {}) {
  try {
    return lock.withFileLock(file(), () => drain(opts), opts.tray || opts.timer ? { timeoutMs: 5 } : {});
  } catch (err) {
    // A failed pass leaves pending records intact for the next tool, tray or timer.
    if (err.code !== 'ELOCKTIMEOUT') console.error('[relay] queue:', err.message);
    return !!opts.timer;
  }
}

if (require.main === module) {
  const tick = () => {
    if (!require('./login-session').gone() && kick({ timer: true })) setTimeout(tick, TICK_MS);
  };
  tick();
}

module.exports = { kick, admit, queueWake, counts, waiting, TICK_MS };
