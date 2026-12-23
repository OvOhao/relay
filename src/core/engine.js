'use strict';
// Runs one task as a headless `claude -p` process under some account. If that
// account runs out of quota mid-task, it is parked until its reset time and the same session
// (`--resume <id>`) continues on the next ready account. If every account is limited, wait for
// the earliest reset and carry on. Nothing for the user to do.

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const store = require('./store');
const memory = require('./memory');
const { withFileLock, writeFileAtomic, alive, token: newToken } = require('./fslock');
const { backendFor, getBackend, providerOf, DEFAULT_PROVIDER } = require('./backends');

const CONTINUE_PROMPT =
  'The previous account hit its usage limit in the middle of this task, so the session was moved to ' +
  'another account. Continue exactly where you left off. Do not redo steps that are already finished; ' +
  'if the last tool call was interrupted, check its effect first. If everything was already finished, just say so in one sentence.';

const PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'auto', 'dontAsk'];
const UNKNOWN_RESET_COOLDOWN = 20 * 60;
// How long a resume waits for an account that already has the session when it cannot be copied to another one.
const sessionWaitSec = () => Number(process.env.RELAY_SESSION_WAIT_SEC || 20 * 60); // no reset time in the message: re-probe later, a failed probe is cheap
const MAX_ITEMS = 3000;

// Engines of this process that are using an account right now (engine -> account name), for the least-busy choice.
const activeHere = new Map();
const BUSY = Symbol('every ready worker is busy');

// ---- the fair queue for a free worker ----
// A run that finds every worker busy leaves a ticket in <home>/pickq/ (its priority and since when it waits) and
// refreshes it at every try. Every pick (under the pick lock) first counts the live tickets of the same provider that
// rank before it (higher priority, then older); it only takes a slot when there are more free slots than that, so a
// lower-priority or later job never takes the slot a waiting higher or earlier job is entitled to, whichever process
// happens to try first. A ticket whose process died or that was not refreshed for TICKET_STALE_MS is ignored and removed.
const ticketsDir = () => path.join(store.home(), 'pickq');
// The pick lock is tried for PICK_LOCK_TRY_MS at a time (a synchronous wait: short, so the job's process stays
// responsive); a run that does not get it is not failed but waits a moment and tries again, for as long as it takes.
const PICK_LOCK_TRY_MS = () => Number(process.env.RELAY_PICK_LOCK_TRY_MS || 5000);
const PICK_RETRY_MS = () => Number(process.env.RELAY_PICK_RETRY_MS || 250);
const LOCK_NOTE_MS = 60 * 1000; // a run that keeps finding the pick lock busy says so at most once a minute
const LOCK_SLOW_MS = 2000; // a pick that waited or held the lock this long is kept in the run's pickLock record
const LOCK_SLOW_KEEP = 10;
const TICKET_STALE_MS = 30000;
// A run's ticket is refreshed this often while it exists (it waits for a slot, for a reset, or prepares to start), so it
// never goes stale while its process lives, whatever the run is doing meanwhile.
const TICKET_BEAT_MS = () => Number(process.env.RELAY_TICKET_BEAT_MS || 5000);
// While every account it may use is at its limit, a run looks again this often (the accounts' limits as Relay knows
// them now: a usage reading or another run may have cleared one before its reset time, or moved it).
const LIMIT_RECHECK_MS = () => Number(process.env.RELAY_LIMIT_RECHECK_MS || 15000);
const rankOf = (p) => (Object.prototype.hasOwnProperty.call(store.PRIORITY_RANK, p) ? store.PRIORITY_RANK[p] : store.PRIORITY_RANK.normal);
// Does ticket a come before ticket b? Higher priority first; at the same priority a parked job's wake (a check whose
// work is already running somewhere) before a new job; then the one waiting longer, then by token.
const before = (a, b) => (rankOf(b.priority) - rankOf(a.priority)) || ((b.wake ? 1 : 0) - (a.wake ? 1 : 0)) || (a.at - b.at) || (a.token < b.token ? -1 : a.token > b.token ? 1 : 0);
function liveTickets({ pending = true } = {}) {
  const dir = ticketsDir();
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { /* no process tickets */ }
  const out = [];
  for (const n of names) {
    const f = path.join(dir, n);
    let t = null;
    try { t = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { t = null; }
    if (!t || !t.pid || !alive(t.pid) || Date.now() - (Number(t.beat) || 0) > TICKET_STALE_MS) {
      try { fs.rmSync(f, { force: true }); } catch { /* next time */ }
      continue;
    }
    out.push(t);
  }
  // One compact snapshot, never a scan of the job records under the pick lock.
  if (pending) out.push(...require('./scheduler').waiting().filter(t => !t.folderPos && !t.deferred));
  return out.sort(before);
}

function codexFull(registry, load) {
  return registry.reduce((n, a) => n + (providerOf(a) === 'codex' ? load.get(a.name) || 0 : 0), 0) >= 4;
}

// Called only when no eligible, ready account has a free slot. If any is below
// its maximum, weekly pacing is what kept that slot closed.
function capacityWait(ready, load, max) {
  return ready.some(a => (load.get(a.name) || 0) < store.maxJobsOf(a, max)) ? 'pacing' : 'worker';
}

// Used both to plan launches and to leave capacity for earlier tickets at the final pick.
function ticketAccount(t, pool, { load, parked, cache, now, max }) {
  const allowed = pool.filter(x => !Array.isArray(t.accepts) || t.accepts.includes(x.name));
  const free = t.pinned
    ? allowed.filter(x => [].concat(t.pinned).includes(x.name) && (load.get(x.name) || 0) < store.maxJobsOf(x, max))
    : openAccounts(allowed, { load, cache, now, max }).open;
  return free.find(x => x.name === t.preferred) || pickOrder(free, { load, parked, cache, now })[0]?.x;
}

const hhmm = (sec) => new Date(sec * 1000).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });

// Shared by the start acknowledgement and by each fresh pick while the job waits.
function pinWaitReason(selector, matches, now, codeJob) {
  const enabled = matches.filter(x => store.acceptsJobs(x) && (!codeJob || store.acceptsWriteJobs(x)));
  if (enabled.some(x => store.isReady(x, now))) return '';
  const resets = enabled.filter(x => !x.needsLogin && x.blockedUntil > now).map(x => x.blockedUntil);
  let reason = 'unavailable';
  if (resets.length) reason = 'limited until ' + new Date(Math.min(...resets) * 1000).toISOString();
  else if (enabled.some(x => x.needsLogin)) reason = 'signed out';
  else if (matches.some(x => !store.acceptsJobs(x))) reason = 'paused';
  else if (codeJob && matches.some(x => !store.acceptsWriteJobs(x))) reason = 'code jobs off';
  return `waiting for ${selector} — ${reason}`;
}

function splitArgs(str) {
  return (str.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((s) => s.replace(/^(["'])(.*)\1$/, '$2'));
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); signal.removeEventListener('abort', done); resolve(); }
    signal.addEventListener('abort', done);
  });
}

// One run of the CLI under one account. The backend (by the account's provider) builds the command line, reads its
// event stream and says how the run ended: { kind: 'done' | 'limited' | 'auth' | 'error', sid, ... }. A backend with a
// preflight (Codex: the sandbox canary check) must pass it first; otherwise nothing is started.
async function runOnce(acct, opts, onEvent, setChild) {
  const backend = backendFor(acct);
  if (backend.preflight) {
    const pf = await backend.preflight(acct, { cwd: opts.cwd, sandbox: opts.sandbox || null, sealed: opts.sealed });
    if (onEvent.preflight) onEvent.preflight(acct, pf);
    if (!pf.ok) return { kind: 'error', code: pf.code || 'preflight_failed', sid: opts.sessionId, text: pf.text };
  }
  return spawnRun(backend, acct, opts, onEvent, setChild);
}

// sandbox: a write-capable Codex run's sandbox ({ write, readOnly, network }; see backends/codex.js); other backends ignore it.
function spawnRun(backend, acct, { prompt, cwd, sessionId, workerConfig, recoveryPaths, stopFile, noTools = false, extraArgs, allowedTools = [], deniedTools = [], appendSystemPrompt = '', permissionMode, model, effort, hidePaths = [], isolated = false, sealed = false, web = false, sandbox = null }, onEvent, setChild) {
  return new Promise((resolve, reject) => {
    // A fast resume can append a turn as soon as the CLI starts. Take the boundary before spawning it.
    const start = backend.rolloutStart?.(acct, sessionId);
    if (start) onEvent.rolloutStart?.(start);
    // Sealed runs must not copy or resolve user settings, hooks or project MCP servers.
    if (!sealed) backend.prepare(acct);
    const context = sealed ? { configDir: acct.configDir } : backend.workerContext?.(acct, workerConfig, cwd);
    let child;
    try {
      const args = backend.buildArgs({ context, recoveryPaths, stopFile, noTools, sessionId, model, effort, permissionMode, allowedTools, deniedTools, appendSystemPrompt, extraArgs, cwd, hidePaths, isolated, sealed, web, sandbox });
      // an isolated job: the backend's own switches for it (Claude: auto memory off), if it has any
      const isoEnv = isolated && typeof backend.isolatedEnv === 'function' ? backend.isolatedEnv() : {};
      child = backend.spawn(args, { cwd: cwd || undefined, env: backend.env(acct, { RELAY_TAKEOVER: '1', ...isoEnv }), stdio: ['pipe', 'pipe', 'pipe'], group: true }, workerConfig);
    } catch (e) {
      context?.cleanup?.();
      return reject(e);
    }
    if (context?.cleanup) child.once('close', context.cleanup);
    setChild(child);
    child.stdin.on('error', () => {});
    child.stdin.end(prompt); // via stdin: no command-line length or quoting problems

    let sid = sessionId;
    let result = null;
    let rejected = null;
    let assistantAuthError = false;
    let stderr = '';
    let closed = false;
    let early = null; // a backend's early check found the run is not sandboxed as required: it was stopped
    // Backends that can check a running session's sandbox (Codex: the rollout's turn_context, written when the turn
    // starts) are checked as soon as the session is known, and the run is stopped at once if it is wrong.
    let watching = false;
    const watch = (id) => {
      watching = true;
      const deadline = Date.now() + Number(process.env.RELAY_EARLY_CHECK_MS || 20000);
      const tick = () => {
        if (closed) return;
        let v = null;
        try { v = backend.verifyRun(acct, id, { start, sandbox, sealed, cwd }); } catch { v = null; }
        if (v && v.status !== 'unverifiable') {
          if (v.status === 'violation') { early = v; backend.killTree(child); }
          return;
        }
        if (Date.now() < deadline) setTimeout(tick, 150);
      };
      tick();
    };
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      onEvent(ev, backend);
      const id = backend.sessionIdFrom(ev);
      if (id) sid = id;
      if (id && backend.verifyRun && !watching) watch(id);
      rejected = backend.limitFromEvent(ev) || rejected;
      if (backend.id === 'claude' && ev.type === 'assistant' && !ev.parent_tool_use_id) {
        assistantAuthError = ev.error === 'authentication_failed';
      }
      result = backend.resultFrom(ev, result) || result;
    });
    child.on('close', (code) => {
      closed = true;
      if (early) return resolve({ kind: 'error', code: 'guard_violation', sid, text: `Stopped at the start: the session is not running under the required sandbox (${early.text}).` });
      resolve(backend.outcome({ sid, result, rejected, assistantAuthError, stderr, code }));
    });
  });
}

class Engine extends EventEmitter {
  constructor() {
    super();
    this.tick = Number(process.env.RELAY_TICK || 30) * 1000;
    this.busyPollMs = Number(process.env.RELAY_BUSY_POLL_MS || 2000);
    this.slack = Number(process.env.RELAY_SLACK || 5) * 1000;
    this.newChat(true);
  }

  newChat(force = false) {
    if (this.running && !force) throw new Error('A task is still running');
    this.running = false;
    this.status = 'idle'; // idle | running | waiting | error
    this.items = [];
    this.sessionId = null;
    this.account = null;
    this.heldAccount = null; // the account this run started on: its later sends may stay there after it is paused
    this.waitingUntil = null;
    this.stopped = false;
    this.child = null;
    this.prepare = this.prepare || null;
    this.filter = this.filter || null; // restrict which accounts may be used (e.g. workers only)
    // Which CLI the session runs on. Only accounts of this provider are ever picked, so a failover on a limit never
    // hands a session to an account whose CLI cannot resume it.
    this.provider = this.provider || DEFAULT_PROVIDER;
    this.maxWait = this.maxWait ?? null; // seconds; refuse to wait for a reset longer than this
    this.maxPerAccount = this.maxPerAccount ?? null; // jobs one account may run at once (worker runs; an account's own maxJobs wins); null = no limit
    this.pinned = this.pinned ?? null; // an account the caller asked for: while it is ready but full, the run waits for it
    this.busyWaitSec = this.busyWaitSec ?? 1800; // how long to wait for a free worker before giving up
    this.priority = this.priority || 'normal'; // high | normal | low: who gets a freed worker slot first
    this.queuePos = null; // while waiting for a free worker: 1 = next in line
    this.lastError = null;
    this.abort = new AbortController();
    this.emit('reset');
    this.emit('state', this.snapshot());
  }

  snapshot() {
    return { status: this.status, running: this.running, account: this.account, sessionId: this.sessionId, waitingUntil: this.waitingUntil, waitingFor: this.waitingFor || null, queuePos: this.queuePos || null };
  }

  _push(item) {
    item.t = Date.now();
    this.items.push(item);
    if (this.items.length > MAX_ITEMS) this.items.splice(0, this.items.length - MAX_ITEMS);
    this.emit('item', item);
  }

  _state(status, patch = {}) {
    this.status = status;
    Object.assign(this, patch);
    this.emit('state', this.snapshot());
  }

  stop() {
    this._dropTicket();
    if (!this.running) return;
    this.stopped = true;
    getBackend(this.provider).killTree(this.child);
    this.abort.abort();
  }

  // Continue a session that was started elsewhere (e.g. in the desktop app) and stopped on a limit.
  // `account` is the one it was running under; it is skipped while it is limited.
  takeover({ sessionId, cwd, permissionMode, account = null }) {
    this.sessionId = sessionId;
    this.account = account;
    return this.send({ prompt: CONTINUE_PROMPT, cwd, permissionMode, hidden: true });
  }

  // The account for the next attempt. Worker runs (maxPerAccount set) give each account its own cap from its weekly
  // quota (workerCaps: how much of its week is left per day until the reset; never above its own maximum, accounts.json
  // maxJobs, else maxPerAccount): an account at
  // its cap is not free (the cap counts running jobs only: a parked job holds no slot). Among the ready accounts under
  // their caps, the preferred one (the account a resumed session lives on) wins (a parked job's wake, this.wakeAffinity:
  // only while it is not WAKE_SLACK or more jobs busier, running + parked, than the least loaded one); otherwise the
  // first in pickOrder (the fewest jobs in total, running + parked, so every worker gets one job before any gets a
  // second; then the tier, a 5-hour window at 95% or more last, the weekly window that resets soonest, the least
  // recently used, registry order). An account the caller pinned (this.pinned) is used
  // while it is under its own maximum (maxJobs, else maxPerAccount), whatever its quota cap (the caller chose it); when it is full the run waits for it.
  // When every ready account is at its cap, _pick answers BUSY and the run waits for a slot. Several windows start jobs
  // at the same moment, so choosing and reserving (lastUsed + this run's account in its run file, via onReserve) happen
  // under one cross-process lock: the next window to choose already sees this reservation. The caps are worked out
  // again at every pick from the latest usage reading.
  // What does not need the lock is read before it: the usage readings and the parked jobs per account (job records,
  // the costly part with hundreds of them) only order the accounts. The registry, the live runs and the tickets,
  // which other picks change under the lock, are read under it, with the choice and the reservation.
  _pick(preferred, { parked = parkedLoad(), cache = usageCache(), stats = null, timeoutMs } = {}) {
    return withFileLock(path.join(store.home(), 'pick'), () => {
      activeHere.delete(this); // a failover: the account this run leaves must not count against the others
      const now = store.nowSec();
      const registry = store.load();
      for (const [name, failure] of this.pinFailures || []) {
        if (failure.retryAt <= Date.now()) this.pinFailures.delete(name);
      }
      const accounts = registry.filter((x) => this._accepts(x));
      const load = activeRuns(registry);
      const max = this.maxPerAccount;
      const ready = accounts.filter((x) => store.isReady(x, now));
      const openIn = (list, l) => (max == null ? list : openAccounts(list, { load: l, cache, now, max }).open);
      const matches = this._pinMatches(registry);
      const pins = matches.filter(x => ready.includes(x));
      const strict = this.strictPin;
      const usePins = strict || pins.length > 0;
      const pinOpen = counts => pins.filter(x => max == null || (counts.get(x.name) || 0) < store.maxJobsOf(x, max));
      this.accepts = (usePins ? matches.filter(x => this._accepts(x)) : accounts).map(x => x.name);
      this.pinnedWait = usePins ? this.accepts : null;
      this.pinReason = null;
      this.capacityWait = 'worker';
      this.pinFull = strict && pins.length > 0; // ready but full: a run already on it holds instead of reporting
      if (strict) {
        this.pinReason = pins.length ? `waiting for ${this.pinned} — full`
          : pinWaitReason(this.pinned, matches, now, this.codeJob) || `waiting for ${this.pinned} — unavailable`;
        if (!pins.length) {
          const failure = matches.map(x => this.pinFailures?.get(x.name)).find(Boolean);
          if (failure) this.pinReason = `waiting for ${this.pinned} — ${failure.reason}`;
          return this._wait(0);
        }
      }
      const workers = registry.filter((x) => providerOf(x) === this.provider && store.isWorker(x) && !x.needsLogin);
      // nothing this run may use, only because every worker of its provider is paused (not a run already on one)
      this.allPaused = max != null && !accounts.length && workers.length > 0 && workers.every((x) => !store.acceptsJobs(x));
      if (this.allPaused) {
        this.accepts = workers.map((x) => x.name);
        return this._wait(0);
      }
      // ...or because every one that takes jobs has code jobs switched off (a Codex job that may change files)
      const taking = workers.filter((x) => store.acceptsJobs(x));
      this.allNoCode = max != null && !!this.codeJob && !accounts.length && taking.length > 0 && taking.every((x) => !store.acceptsWriteJobs(x));
      if (this.allNoCode) {
        this.accepts = taking.map((x) => x.name);
        return this._wait(0);
      }
      // All leaders reserve from the same four Codex slots under this pick lock.
      if (this.provider === 'codex' && max != null && codexFull(registry, load)) return this._wait(0);
      let open = openIn(ready, load);
      if (usePins ? !pinOpen(load).length : ready.length && !open.length) {
        if (!usePins) this.capacityWait = capacityWait(ready, load, max);
        return this._wait(0);
      }
      // The fair queue: the waiting jobs that rank before this one take the free slots first, each one the slot the
      // normal order would give it among the accounts it accepts (a pinned one: its account), its load counted as it
      // takes it; this run may only use what is left, and sees the load those jobs will add.
      let seen = load;
      if (max != null) {
        const ahead = this._aheadTickets();
        if (ahead.length) {
          seen = new Map(load);
          const pool = registry.filter((y) => providerOf(y) === this.provider && store.acceptsJobs(y) && store.isReady(y, now));
          for (const t of ahead) {
            const n = ticketAccount(t, pool, { load: seen, parked, cache, now, max })?.name;
            if (n) seen.set(n, (seen.get(n) || 0) + 1);
          }
          if (this.provider === 'codex' && codexFull(registry, seen)) return this._wait(ahead.length);
          open = openIn(ready, seen);
          if (usePins ? !pinOpen(seen).length : !open.length) {
            if (!usePins) this.capacityWait = capacityWait(ready, seen, max);
            return this._wait(ahead.length);
          }
        }
      }
      let a = null;
      if (usePins) {
        const free = pinOpen(seen);
        a = free.find(x => x.name === preferred) || pickOrder(free, { load: seen, parked, cache, now })[0]?.x;
      } else {
        a = (preferred && open.find((x) => x.name === preferred)) || null; // a resumed session's account, under its cap
        // A parked job's wake: its own account only while it is not WAKE_SLACK or more jobs (running + parked) busier
        // than the least loaded account it could go to; otherwise the session moves (core/sessions.js carries it).
        this.wakeMoved = null;
        if (a && this.wakeAffinity) {
          const total = (x) => (seen.get(x.name) || 0) + (parked.get(x.name) || 0);
          const least = Math.min(...open.map(total));
          if (total(a) - least >= WAKE_SLACK) { this.wakeMoved = { from: a.name, jobs: total(a), least }; a = null; }
        }
        if (!a && open.length) a = pickOrder(open, { load: seen, parked, cache, now })[0].x;
      }
      if (!a) return null;
      store.markUsed(a.name); // first: if the registry's lock times out, the run retries with its ticket (its place) kept
      this._dropTicket();
      this.account = a.name;
      activeHere.set(this, a.name);
      if (this.onReserve) { try { this.onReserve(a); } catch { /* reporting must not stop the run */ } }
      return a;
    }, { ...(timeoutMs ? { timeoutMs } : {}), stats });
  }

  // A pick that never fails because other jobs hold the pick lock: on ELOCKTIMEOUT (this lock, or the registry's
  // under it) the run keeps its ticket fresh (its place in the queue), says at most once a minute that it is still
  // waiting, and tries again after a short jittered pause. Any other error is the caller's.
  async _pickPatient(preferred) {
    if (this.provider === 'codex') await require('./codex-accounts').recheck();
    let retryMs = PICK_RETRY_MS();
    const parked = parkedLoad();
    for (;;) {
      const stats = {};
      try {
        const a = this._pick(preferred, { parked, stats, timeoutMs: PICK_LOCK_TRY_MS() });
        this._noteLock(stats, false);
        return a;
      } catch (e) {
        if (e.code !== 'ELOCKTIMEOUT') throw e;
        this._noteLock(stats, true);
        this._beatTicket();
        if (!this.lockBusySince) this.lockBusySince = Date.now();
        if (Date.now() - (this.lockNotedAt || 0) >= LOCK_NOTE_MS) {
          this.lockNotedAt = Date.now();
          this.emit('lockwait', { since: this.lockBusySince, waitedMs: Date.now() - this.lockBusySince });
        }
        await sleep(retryMs * (0.5 + Math.random()), this.abort.signal);
        retryMs = Math.min(10000, retryMs * 2);
        if (this.stopped) return BUSY;
      }
    }
  }
  // Slow picks only (waited or held the lock LOCK_SLOW_MS or more, or timed out), for later forensics: counts, the
  // longest wait and hold, and the last LOCK_SLOW_KEEP of them. Nothing is kept for the usual quick pick.
  _noteLock(stats, timedOut) {
    if (!timedOut) this.lockBusySince = 0;
    const waitMs = Number(stats.waitMs) || 0;
    const holdMs = Number(stats.holdMs) || 0;
    if (!timedOut && waitMs < LOCK_SLOW_MS && holdMs < LOCK_SLOW_MS) return;
    const r = this.pickLock || (this.pickLock = { slow: 0, timeouts: 0, maxWaitMs: 0, maxHoldMs: 0, last: [] });
    r.slow++;
    if (timedOut) r.timeouts++;
    r.maxWaitMs = Math.max(r.maxWaitMs, waitMs);
    r.maxHoldMs = Math.max(r.maxHoldMs, holdMs);
    r.last.push({ at: Date.now(), waitMs, holdMs, ...(timedOut ? { timeout: true } : {}) });
    if (r.last.length > LOCK_SLOW_KEEP) r.last.splice(0, r.last.length - LOCK_SLOW_KEEP);
  }
  // Keep this run's ticket fresh without the pick lock (the ticket file is this run's own). Written atomically (a temp
  // name not ending in .json, then a rename): liveTickets() removes a ticket it cannot read, so a reader that caught it
  // half-written would otherwise drop this run's place in line.
  _beatTicket() {
    if (!this.ticket) return;
    try { writeFileAtomic(path.join(ticketsDir(), `${this.ticket.token}.json`), JSON.stringify({ ...this.ticket, accepts: this.accepts || null, pinned: this.pinnedWait || null, beat: Date.now() })); } catch { /* the next pick writes it */ }
  }

  // Gives back the account _pick reserved for this engine without running anything (a pick that is not followed by a run).
  _unreserve() { activeHere.delete(this); this._dropTicket(); }

  // Takes this run's place in the queue for a worker now, before the caller's own preparation (a job's folder snapshot
  // can take minutes on a busy computer, with several woken jobs starting at once): a job that starts later cannot
  // take the slot this one is entitled to while it is still preparing. Worker runs only (maxPerAccount set).
  enqueue() {
    if (this.maxPerAccount == null || this.running) return;
    const now = store.nowSec();
    const registry = store.load();
    const accounts = registry.filter(x => this._accepts(x));
    const pins = this._pinMatches(registry).filter(x => accounts.includes(x));
    const usePins = this.pinned && (!this.accountFallback || pins.some(x => store.isReady(x, now)));
    this.accepts = (usePins ? pins : accounts).map(x => x.name);
    this.pinnedWait = usePins ? this.accepts : null;
    this._ensureTicket();
  }
  // This run's ticket (taken once, kept fresh by a timer until it is dropped).
  _ensureTicket() {
    if (!this.ticket) this.ticket = { pid: process.pid, token: newToken(), preferred: this.dispatchAccount, priority: this.priority, wake: !!this.wakeAffinity, provider: this.provider, at: this.queuedAt || Date.now() };
    try { fs.mkdirSync(ticketsDir(), { recursive: true }); } catch { /* without a ticket it still waits, only without its place */ }
    this._beatTicket();
    if (!this.ticketTimer) {
      this.ticketTimer = setInterval(() => this._beatTicket(), TICKET_BEAT_MS());
      if (this.ticketTimer.unref) this.ticketTimer.unref();
    }
  }

  // This run's place in the queue for a free worker (called under the pick lock).
  _me() { return this.ticket || { priority: this.priority, wake: !!this.wakeAffinity, at: Date.now(), token: '~' }; }
  _aheadTickets() {
    const me = this._me();
    // A dispatched runner already holds a provisional place. Jobs still on disk cannot
    // displace it (otherwise both could wait forever for the same slot).
    return liveTickets({ pending: !this.queuedAt }).filter((t) => t.token !== me.token && t.provider === this.provider && before(t, me) < 0);
  }
  _ahead() { return this._aheadTickets().length; }
  // No slot for this run now: take or refresh its ticket, note its position, answer BUSY.
  _wait(ahead) {
    this._ensureTicket();
    this.queuePos = (ahead || this._ahead()) + 1;
    return BUSY;
  }
  _dropTicket() {
    if (this.ticketTimer) { clearInterval(this.ticketTimer); this.ticketTimer = null; }
    if (!this.ticket) return;
    try { fs.rmSync(path.join(ticketsDir(), `${this.ticket.token}.json`), { force: true }); } catch { /* stale: ignored after TICKET_STALE_MS */ }
    this.ticket = null;
    this.queuePos = null;
  }

  // When the next account this run may use is back: { at (seconds), home: true when that is the end of the wait for
  // the accounts that hold the session }, or null when no account can ever come back (none, or all signed out).
  _limitWake() {
    let at = store.earliestUnblock(store.nowSec(), (x) => this._accepts(x));
    // waiting for the accounts that hold the session: never past the end of that wait
    const homeEnd = this.sessionHomes && this.homeDeadline > Date.now() ? Math.ceil(this.homeDeadline / 1000) : null;
    if (homeEnd && (at == null || at > homeEnd)) return { at: homeEnd, home: true };
    return at == null ? null : { at, home: false };
  }
  // Is an account this run may use ready now (its limit over, or cleared by a usage reading)? `slack` after a reset
  // time, as the wait itself.
  _anyReady() {
    const now = store.nowSec() - this.slack / 1000;
    return store.load().some((x) => this._accepts(x) && store.isReady(x, now));
  }

  // An account this run may use: the caller's filter, and the session's provider. While the session could not be
  // carried to another account (sessionHomes, until homeDeadline): only the accounts that already see it.
  get strictPin() { return !!this.pinned && !this.accountFallback; }

  _pinMatches(registry) {
    return this.pinned ? store.matchingAccounts(registry, this.pinned).filter(x => providerOf(x) === this.provider) : [];
  }

  _accepts(x) {
    if (this.pinFailures?.has(x.name)) return false;
    if (this.modelRejected?.has(x.name)) return false;
    if (this.authExcluded?.has(x.name)) return false;
    const homeOk = !this.sessionHomes || Date.now() >= (this.homeDeadline || 0) || this.sessionHomes.has(x.name);
    // A login refresh can reveal a duplicate between turns. Only the job already on it may keep using it.
    if (x.duplicateOf) return x.name === this.heldAccount && providerOf(x) === this.provider && homeOk;
    // Takeover sessions can use the desktop login independently of its worker switch. A run that already started on an
    // account keeps it for its later sends (handoff note, write phase, retry) after the account is paused: a pause only
    // stops new jobs, wakes and failovers going there.
    const eligible = store.acceptsJobs(x) || (x.desktop && this.provider === 'claude' && this.maxPerAccount == null) || x.name === this.heldAccount;
    // A Codex job that may change files (codeJob) only goes to accounts whose "Takes code jobs" switch is on (or the
    // one it already runs on).
    const codeOk = !this.codeJob || store.acceptsWriteJobs(x) || x.name === this.heldAccount;
    return eligible && codeOk && (!this.filter || this.filter(x)) && providerOf(x) === this.provider && homeOk;
  }

  _retryPin(name, reason) {
    this.pinFailures ||= new Map();
    this.pinFailures.set(name, { reason, retryAt: Date.now() + 60000 });
  }

  // Before a resume on `acct`: the backend makes the session resumable there (Claude: its transcript and session folder
  // copied into that account's own projects folder, verified; core/sessions.js). 'ok' to run; 'wait' when it could
  // not be copied but other accounts already see it (the run waits for one of them, at most sessionWaitSec). A session
  // Relay finds nowhere is still tried (the CLI may know a place Relay does not); only once the CLI itself has not found
  // it (strict) does this throw session_missing, and the caller hands the thread over to a new session.
  _carry(acct, backend, cwd, { strict = false } = {}) {
    if (!this.sessionId || typeof backend.carrySession !== 'function') return 'ok';
    let r;
    try { r = backend.carrySession(acct, this.sessionId, { cwd }); } catch (e) { r = { ok: false, code: 'copy_failed', why: (e && e.message) || String(e), holders: [] }; }
    if (r && r.ok) {
      this.sessionHomes = null;
      if (r.copied) {
        this.carried = { account: acct.name, from: r.from, to: r.to, bytes: r.bytes, files: r.files, at: Date.now() };
        this._push({ kind: 'notice', level: 'info', code: 'session_carried', params: { account: acct.name, bytes: r.bytes }, text: `Carried the session to ${acct.name} (${r.bytes} bytes${r.files ? `, ${r.files} more files` : ''}); continuing it there.` });
        this.emit('carried', this.carried);
      }
      return 'ok';
    }
    if (r && r.code === 'copy_failed') {
      const holders = new Set((r.holders || []).map((d) => path.resolve(d)));
      const registry = store.load();
      const candidates = this.strictPin ? this._pinMatches(registry) : registry;
      const homes = candidates.filter((x) => (!this.filter || this.filter(x)) && providerOf(x) === this.provider && x.configDir && holders.has(path.resolve(x.configDir))).map((x) => x.name);
      if (homes.length && !homes.includes(acct.name)) {
        if (!this.homeDeadline) this.homeDeadline = Date.now() + sessionWaitSec() * 1000;
        if (Date.now() < this.homeDeadline) {
          this.sessionHomes = new Set(homes);
          this._unreserve();
          this._push({ kind: 'notice', level: 'warn', code: 'session_wait', params: { account: acct.name, homes }, text: `The session could not be copied to ${acct.name} (${r.why}); waiting for ${homes.join(' or ')}, which already ${homes.length > 1 ? 'have' : 'has'} it.` });
          return 'wait';
        }
      }
    }
    this.sessionHomes = null;
    if (!strict && r && r.code === 'session_missing') return 'ok';
    throw Object.assign(new Error(`The worker session ${this.sessionId} cannot be resumed on ${acct.name}: ${(r && r.why) || 'not found'}.`), { code: 'session_missing', why: (r && r.why) || '' });
  }

  // The commands workers may run and any extra arguments come from Settings unless the caller passes its own.
  // hidePaths: absolute paths the run may not read, for backends that enforce that in their sandbox (Codex).
  // isolated: an isolated job (the backend turns off what would carry other sessions' knowledge in, e.g. auto memory).
  // noTools: every tool call is refused before it runs (Claude: a PreToolUse hook), with the tool list unchanged so the
  // session's prompt cache still matches (the handoff note turn).
  async send({ prompt, cwd, permissionMode, workerConfig, recoveryPaths, checkTurn, noTools = false, extraArgs, allowedTools, deniedTools, appendSystemPrompt = '', hidePaths = [], isolated = false, sealed = false, web = false, sandbox = null, hidden = false }) {
    if (this.running) throw new Error('A task is already running');
    if (cwd && !fs.existsSync(cwd)) throw new Error(`Folder not found: ${cwd}`);
    if (permissionMode && !PERMISSION_MODES.includes(permissionMode)) throw new Error(`Unknown permission mode: ${permissionMode}`);

    this.running = true;
    this.stopped = false;
    this.missingRetried = false;
    this.sessionHomes = null;
    this.homeDeadline = null;
    this.abort = new AbortController();
    if (!hidden) this._push({ kind: 'user', text: prompt });
    this._state('running');
    try {
      const settings = store.loadSettings();
      const outcome = await this._loop({
        prompt, cwd, permissionMode, workerConfig, recoveryPaths, checkTurn, noTools,
        extraArgs: sealed ? [] : splitArgs(extraArgs ?? settings.extraArgs ?? ''),
        allowedTools: sealed ? [] : allowedTools ?? store.cleanAllowedTools(settings.allowedTools).rules,
        deniedTools: deniedTools ?? store.cleanAllowedTools(settings.deniedTools).rules,
        appendSystemPrompt: sealed ? '' : appendSystemPrompt,
        hidePaths,
        isolated: sealed || isolated,
        sealed, web,
        sandbox,
      });
      activeHere.delete(this);
      this._dropTicket();
      this.running = false;
      if (this.stopped) this._push({ kind: 'notice', level: 'info', code: 'stopped', text: 'Stopped.' });
      this._state('idle', { waitingUntil: null });
      if (!this.stopped) this.emit('done', this.snapshot());
      return outcome;
    } catch (e) {
      activeHere.delete(this);
      this._dropTicket();
      this.running = false;
      if (this.stopped) {
        this._push({ kind: 'notice', level: 'info', code: 'stopped', text: 'Stopped.' });
        this._state('idle', { waitingUntil: null });
      } else {
        this.lastError = e;
        this._push({ kind: 'notice', level: 'error', code: e.code, text: e.message });
        this._state('error', { waitingUntil: null });
        this.emit('failed', e);
      }
    }
  }

  async _loop({ prompt, cwd, permissionMode, workerConfig, recoveryPaths, checkTurn, noTools = false, extraArgs, allowedTools, deniedTools, appendSystemPrompt, hidePaths = [], isolated = false, sealed = false, web = false, sandbox = null }) {
    const jobs = require('./jobs');
    let failures = this.jobId ? jobs.read(this.jobId)?.authFailures || [] : [];
    this.authExcluded = new Set((this.strictPin ? [] : failures).filter((f) => !f.signedOut).map((f) => f.account));
    // A pinned job retries its own account after an auth error in the job environment, at most three times in all.
    const authLimit = () => {
      const counted = this.strictPin ? failures.filter(f => !f.signedOut) : failures;
      return counted.length >= 3 || new Set(counted.map(f => f.account)).size >= 2;
    };
    const authError = () => Object.assign(new Error(failures.at(-1)?.reason || 'Job authentication failed.'), { code: 'job_auth_env' });
    if (authLimit()) throw authError();
    let next = prompt;
    let preferred = this.account || this.dispatchAccount;
    let busySince = 0;
    for (let attempt = 0; attempt < 200 && !this.stopped; attempt++) {
      const acct = await this._pickPatient(preferred);
      if (acct === BUSY && this.stopped) break;
      if (acct === BUSY) { // every ready worker already has its jobs: wait for one to come free
        if (this.pinReason && this.reportPinWait && !(this.heldAccount && this.pinFull)) throw Object.assign(new Error(this.pinReason), { code: 'pin_wait' });
        if (!busySince) busySince = Date.now();
        if (!this.pinReason && Date.now() - busySince > this.busyWaitSec * 1000) throw Object.assign(new Error('Every worker is busy with other jobs.'), { code: 'workers_busy' });
        const waitingFor = this.allPaused ? 'paused' : this.allNoCode ? 'nocode' : this.capacityWait;
        if (this.waitingFor !== waitingFor || this.queuePos !== this.shownPos || this.pinReason !== this.shownPinReason) { this.shownPinReason = this.pinReason; this.shownPos = this.queuePos; this._state('waiting', { waitingUntil: null, waitingFor }); }
        await sleep(this.busyPollMs + Math.random() * 500, this.abort.signal);
        attempt--; // waiting for a free worker is not an account switch
        continue;
      }
      if (['worker', 'pacing', 'paused', 'nocode'].includes(this.waitingFor)) { busySince = 0; this._state('running', { waitingFor: null }); }
      if (!acct) {
        let wake = this._limitWake();
        if (!wake && this.authExcluded.size) throw authError();
        if (wake == null) throw Object.assign(new Error('No usable account. Add one, or sign in again from the Accounts panel.'), { code: 'no_account' });
        if (this.maxWait != null && !wake.home && wake.at - store.nowSec() > this.maxWait) throw Object.assign(new Error('Every worker account has reached its limit.'), { code: 'workers_limited', until: wake.at });
        this._push({ kind: 'notice', level: 'warn', code: 'all_limited', params: { until: wake.at }, text: `Every account has hit its limit. Resuming automatically at ${hhmm(wake.at)}.` });
        // Its place in line is kept meanwhile (a worker run: its ticket), so the account that frees first goes to the
        // run that waited longest (or ranks higher), not to whichever job happens to ask first.
        if (this.maxPerAccount != null) this._ensureTicket();
        this._state('waiting', { waitingUntil: wake.at, waitingFor: 'reset' });
        // Looks again every LIMIT_RECHECK_MS: whichever account it may use is ready first (its reset, a usage reading that
        // cleared its limit early) ends the wait; a reset that moved changes the time shown.
        while (!this.stopped) {
          const left = wake.at * 1000 + this.slack - Date.now();
          if (left <= 0) break;
          await sleep(Math.max(10, Math.min(this.tick, LIMIT_RECHECK_MS(), left)), this.abort.signal);
          if (this.stopped || this._anyReady()) break;
          const w = this._limitWake();
          if (w == null) break;
          if (w.at !== wake.at) { wake = w; this._state('waiting', { waitingUntil: wake.at, waitingFor: 'reset' }); }
        }
        this._state('running', { waitingUntil: null, waitingFor: null });
        continue;
      }

      const backend = backendFor(acct);
      if (preferred && acct.name !== preferred) {
        // Some CLIs (Codex) keep a session inside one account's home: it cannot move. Start it again on the new
        // account from the original prompt instead (a write job's changes so far stay in the folder: the prompt says the
        // job may have started, see workers.js CODEX_RESTART).
        const fresh = backend.resumeAcrossAccounts === false && !!this.sessionId;
        if (fresh) {
          next = this.freshOnSwitch ? await this.freshOnSwitch(this.sessionId, prompt) : prompt;
          this.sessionId = null;
        }
        this._push({ kind: 'notice', level: 'switch', code: 'switch', params: { from: preferred, to: acct.name }, text: fresh ? `Switched account: ${preferred} → ${acct.name}. Its sessions cannot move between accounts, so the job starts again there.` : `Switched account: ${preferred} → ${acct.name}. Continuing the same session.` });
        this.emit('switch', { from: preferred, to: acct.name });
      }
      preferred = acct.name;
      this.account = acct.name; // _pick already marked it used, under the pick lock
      this.heldAccount = acct.name;
      this.emit('state', this.snapshot());

      if (this.prepare) await this.prepare(acct, this.sessionId);
      if (this._carry(acct, backend, cwd) === 'wait') { attempt--; continue; }
      // Resolve worker defaults on every pick, including failover. A takeover continues someone else's session
      // and leaves its model and effort alone.
      const model = this.model || (this.useAccountDefaults ? acct.model : '') || '';
      this.effortUsed = this.effort || (this.useAccountDefaults ? store.effortOf(acct) : '');
      const ctx = { model }; // per-run parsing state (the stream may not name the model)
      const messageIds = new Set();
      const onEvent = (ev, be) => {
        // known from the first event on, so a run stopped halfway (cancel, window closed) can still be resumed
        const id = be.sessionIdFrom(ev);
        if (id) this.sessionId = id;
        if (be.id === 'claude' && ev.type === 'assistant' && !ev.parent_tool_use_id) {
          const messageId = ev.message?.id;
          if (!messageIds.has(messageId)) this.emit('modelCall');
          if (messageId) messageIds.add(messageId);
        }
        be.parseEvent(ev, acct, ctx).forEach((it) => this._push(it));
      };
      onEvent.preflight = (a, pf) => this.emit('preflight', { account: a.name, ok: !!pf.ok, code: pf.code || null, text: pf.text || '' });
      // The turn-boundary stop (checkTurn; Claude only): the run gets a PostToolUse hook that stops it once this file
      // exists (backends/claude.js stopHook). The file is written as soon as checkTurn() says so, so the run ends after
      // the tool round in progress has finished and its results are in the session, never inside a tool call, and with
      // no extra CLI restarts below the cap. Background tasks the worker started are not cut: the CLI waits for them.
      const stopFile = checkTurn && backend.id === 'claude' ? path.join(require('os').tmpdir(), `relay-stop-${process.pid}-${newToken()}`) : null;
      let armed = false;
      const arm = () => {
        if (!stopFile || armed) return;
        let due = false;
        try { due = !!checkTurn(); } catch { due = false; }
        if (!due) return;
        armed = true;
        try { fs.writeFileSync(stopFile, ''); } catch { armed = false; }
      };
      const runEvent = (ev, be) => { onEvent(ev, be); arm(); };
      runEvent.preflight = onEvent.preflight;
      runEvent.rolloutStart = (start) => this.emit('rolloutStart', start);
      let out;
      let fired = false;
      try {
        arm(); // already at the cap when it starts (a resumed session): stop after its first tool round
        out = await runOnce(
          acct,
          { prompt: next, cwd, sessionId: this.sessionId, workerConfig, recoveryPaths, stopFile, noTools, extraArgs, allowedTools, deniedTools, appendSystemPrompt, permissionMode, model, effort: this.effortUsed, hidePaths, isolated, sealed, web, sandbox },
          runEvent,
          (c) => { this.child = c; if (c && c.pid) this.emit('child', c.pid); }, // the model client's pid: core/localcompute.js
        );
      } finally {
        fired = !!stopFile && fs.existsSync(`${stopFile}.fired`);
        if (stopFile) for (const p of [stopFile, `${stopFile}.fired`]) { try { fs.rmSync(p, { force: true }); } catch { /* tmp */ } }
      }
      this.sessionId = out.sid || this.sessionId;
      if (this.stopped) return;
      // stopped by Relay's hook (not the worker's own end, nor a user hook): the session continues elsewhere
      if (fired && out.kind === 'done' && this.sessionId && (out.result?.terminal_reason === 'hook_stopped' || out.result?.stop_reason === 'tool_use')) return 'turn_limit';

      if (out.kind === 'done') return;
      // only a plain error: a limit or sign-out keeps its own handling below
      if (out.kind === 'error' && this.model && /model(?:_not_found|[^\n]{0,180}(?:not found|(?:does|might|may) not exist|no access|not have access|not supported|not available))|(?:no access|not have access) to (?:the |this )?model/i.test(out.text || '')) {
        const error = new Error(`account ${acct.name} has no access to model ${model}`);
        // the same account and model would be refused again: a pinned job without fallback fails here
        if (this.accountFallback) {
          (this.modelRejected ||= new Set()).add(acct.name);
          if (store.load().some(x => this._accepts(x) && store.isReady(x))) continue;
        }
        throw Object.assign(error, { code: 'model_access' });
      }
      // The CLI did not find the session although it was carried (or another copy was written meanwhile): carry it
      // again and retry once; if that is not possible, _carry throws session_missing.
      if (out.kind === 'error' && out.code === 'session_missing' && this.sessionId && !this.missingRetried) {
        this.missingRetried = true;
        this._push({ kind: 'notice', level: 'warn', code: 'session_missing', params: { account: acct.name }, text: `${acct.name} did not find the session; carrying it again.` });
        if (this._carry(acct, backend, cwd, { strict: true }) === 'wait') { attempt--; continue; }
        attempt--;
        continue;
      }
      if (out.kind === 'limited') {
        const until = out.resetAt || store.nowSec() + UNKNOWN_RESET_COOLDOWN;
        store.markLimited(acct.name, until, out.limitType || 'usage');
        this._push({ kind: 'notice', level: 'warn', code: 'limited', params: { account: acct.name, type: out.limitType || 'usage', until }, text: `${acct.name} reached its ${out.limitType || 'usage'} limit (resets ${hhmm(until)}).` });
        if (this.sessionId) next = CONTINUE_PROMPT;
        this.emit('state', this.snapshot());
      } else if (out.kind === 'auth') {
        // This process cannot reach the user's keychain any more: the account is not the problem, and its login
        // status read from here would wrongly say signed out too.
        if (require('./login-session').gone()) throw Object.assign(new Error(require('./login-session').GONE_TEXT), { code: 'runner_session_gone' });
        if (backend.id === 'claude') {
          const status = await backend.loginStatus(acct);
          if (this.stopped) return;
          const signedOut = status?.loggedIn === false && !status.error;
          const reason = signedOut ? 'login status confirmed signed out' : status?.loggedIn === true
            ? 'auth error in job environment, account login OK' : 'auth error in job environment, account login status unknown';
          const failure = { account: acct.name, signedOut, reason };
          failures = [...failures, failure];
          if (this.jobId) {
            const saved = jobs.update(this.jobId, (job) => ({ ...job, authFailures: [...(job.authFailures || []), failure] }));
            if (saved) failures = saved.authFailures;
          }
          if (authLimit()) throw authError();
          if (!signedOut) {
            if (this.strictPin) {
              this._retryPin(acct.name, reason);
              attempt--;
            } else this.authExcluded.add(acct.name);
            this._push({ kind: 'notice', level: 'warn', code: 'job_auth_env', text: reason });
            continue;
          }
        }
        store.markNeedsLogin(acct.name, { source: this.authSource || 'job', jobId: this.jobId || this.runId || null, error: out.text });
        this._push({ kind: 'notice', level: 'warn', code: 'needs_login', params: { account: acct.name }, text: `${acct.name} needs to sign in again. Trying another account.` });
        this.emit('needs-login', acct.name);
      } else {
        throw Object.assign(new Error(out.text), out.code ? { code: out.code } : {});
      }
    }
    if (!this.stopped) throw new Error('Gave up after too many account switches.');
  }
}

// The usage readings (core/usage.js keeps them): only read here, never refreshed by a pick.
function usageCache() {
  try { return require('./usage').readCache(); } catch { return {}; }
}
const WEEK = 7 * 86400;
// A wake stays on its session's own account unless that account has this many more jobs (running + parked) than the
// least loaded account it could go to.
const WAKE_SLACK = 2;
const SESSION_HOT = 95; // a 5-hour window this full is used after the others with the same number of jobs
// When the account's weekly usage window resets next (seconds), or null when unknown. A reading from before the
// last reset still tells the weekday and time: the window repeats every 7 days.
function weeklyReset(u, now) {
  let r = Number(u?.week?.resetsAt);
  if (!Number.isFinite(r) || r <= 0) return null;
  if (r <= now) r += Math.ceil((now - r) / WEEK) * WEEK;
  return r;
}
// The order accounts that are ready and have a free slot are used in (every worker gets one job before any worker gets
// a second, two before any gets a third; then worker tiers):
//   1. the fewest jobs on it in total: Relay runs right now plus parked jobs (a parked job holds no slot, but it wakes on
//      that account and spends its quota then, so an account with many parked jobs gets new ones last);
//   2. at the same load, the lower tier first (Accounts panel: 1 = most preferred, the default; 2; 3). With a and b at
//      tier 1 and c at tier 2, jobs go a, b, c, a, b, c, ...: c gets its first job once a and b have one each;
//   3. within a tier, a 5-hour window at 95% or more goes after the others;
//   4. the weekly window that resets soonest ("use it or lose it": what is left of it is gone at the reset), unknown
//      reset times after known ones;
//   5. the least recently used, then registry order.
// Returns [{ x: account, i, n: runs now, parked, total, tier, reset, hot }], best first.
function pickOrder(accounts, { load = activeRuns(), parked = parkedLoad(), cache = usageCache(), now = store.nowSec() } = {}) {
  return accounts.map((x, i) => {
    const u = cache[x.name]?.data || null;
    const n = load.get(x.name) || 0;
    const pk = parked.get(x.name) || 0;
    return { x, i, n, parked: pk, total: n + pk, tier: store.tierOf(x), reset: weeklyReset(u, now), hot: Number(u?.session?.pct) >= SESSION_HOT, pct: Number(u?.session?.pct) };
  }).sort((p, q) => (p.total - q.total) || (p.tier - q.tier) || (p.hot - q.hot)
    || ((p.reset == null) - (q.reset == null)) || (p.reset != null && q.reset != null ? p.reset - q.reset : 0)
    || (p.x.lastUsed || 0) - (q.x.lastUsed || 0) || p.i - q.i);
}

// ---- each worker's cap from its weekly quota ----
// Daily spare = (100 - weekly % used) / days until the weekly reset (at least 0.25 day): how much of its week an account
// can still spend per day. It scales with the account's own maximum `max` (accounts.json maxJobs, else Settings' jobsPerWorker):
// 10 %/day or more: max jobs at once; 5 to 10: max - 1 (at least 1); below 5: 1. A week at 95% or more: 0 (it only
// takes a job, one, when every other ready worker is at its own cap). Unknown usage: 2 (never above max).
const WEEK_FULL = 95;
const DAY = 86400;
function dailyCap(u, now, max = 3, weeklyPacing = true) {
  if (!weeklyPacing) return { cap: max, max, spare: null };
  let pct = Number(u?.week?.pct);
  const raw = Number(u?.week?.resetsAt);
  const reset = weeklyReset(u, now);
  if (!Number.isFinite(pct) || reset == null) return { cap: Math.min(2, max), max, unknown: true, spare: null, pct: null, reset: null };
  if (Number.isFinite(raw) && raw > 0 && raw <= now) pct = 0; // the reading is from before the reset: a new week
  const days = Math.max((reset - now) / DAY, 0.25);
  const spare = (100 - pct) / days;
  if (pct >= WEEK_FULL) return { cap: 0, max, weekFull: true, spare, pct, reset, days };
  return { cap: Math.min(max, spare >= 10 ? max : spare >= 5 ? Math.max(1, max - 1) : 1), max, spare, pct, reset, days };
}
// The caps of a set of ready accounts of one provider, under a given load: Map name -> dailyCap(...) plus lastResort
// (an account with a full week that may take one job because every other one is at its cap). `max`: the global
// maximum (Settings' jobsPerWorker); an account with its own maxJobs uses that instead (store.maxJobsOf).
function workerCaps(accounts, { load = activeRuns(), cache = usageCache(), now = store.nowSec(), max = 3 } = {}) {
  const caps = new Map(accounts.map((x) => [x.name, dailyCap(cache[x.name]?.data || null, now, store.maxJobsOf(x, max), store.weeklyPacing(x))]));
  const full = new Map(accounts.map((x) => [x.name, (load.get(x.name) || 0) >= caps.get(x.name).cap]));
  for (const x of accounts) {
    const c = caps.get(x.name);
    if (c.weekFull && c.max > 0 && accounts.every((y) => y === x || full.get(y.name))) caps.set(x.name, { ...c, cap: 1, lastResort: true });
  }
  return caps;
}
// The accounts (ready, one provider) that are under their caps: { open, caps }.
function openAccounts(accounts, opts = {}) {
  const load = opts.load || activeRuns();
  const caps = workerCaps(accounts, { ...opts, load });
  return { open: accounts.filter((x) => (load.get(x.name) || 0) < caps.get(x.name).cap), caps };
}

// How many parked jobs each account has (job records in state "parked"; a job that is waking is "queued" again, so
// it is not counted here): they hold no slot, but they wake on that account.
function parkedLoad() {
  const count = new Map();
  let list = [];
  try { list = require('./jobs').listParked(); } catch { return count; }
  for (const j of list) if (j && j.state === 'parked' && j.account) count.set(j.account, (count.get(j.account) || 0) + 1);
  return count;
}

// How many Relay runs use each account right now: the live run files of every process (each Claude window's Relay
// tool writes one per job) plus this process's own engines (counted once: its own run files are skipped).
function activeRuns(registry = [], runs = memory.listRuns({ includeQueued: false })) {
  const count = new Map();
  const add = (name) => name && count.set(name, (count.get(name) || 0) + 1);
  for (const r of runs) if (r.pid !== process.pid) add(r.account);
  for (const name of activeHere.values()) add(name);
  // Reserve those slots against the shared login while the duplicate's jobs finish in place.
  for (const a of registry) {
    if (a.duplicateOf && count.has(a.name)) count.set(a.duplicateOf, (count.get(a.duplicateOf) || 0) + count.get(a.name));
  }
  return count;
}

module.exports = { Engine, pinWaitReason, capacityWait, splitArgs, PERMISSION_MODES, CONTINUE_PROMPT, pickOrder, weeklyReset, activeRuns, parkedLoad, WAKE_SLACK, SESSION_HOT, dailyCap, workerCaps, openAccounts, WEEK_FULL, liveTickets, ticketsDir, before, codexFull, ticketAccount };
