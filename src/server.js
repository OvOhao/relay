'use strict';
// Local HTTP + SSE bridge between the panel UI, the Claude Code hook and the takeover manager.
// Loopback only. The UI is guarded by a random token cookie plus Host/Origin checks; the hook
// endpoint by a separate token from connect.json: this process can run Claude Code in the
// user's folders, so a random web page must not be able to drive it.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./core/store');
const codexAccounts = require('./core/codex-accounts');
const setup = require('./core/setup');
const hook = require('./core/hook');
const connect = require('./core/connect');
const usage = require('./core/usage');
const memory = require('./core/memory');
const desktop = require('./core/desktop');
const { reconcile } = require('./core/reconcile');
const { startLogin, openLoginPage } = require('./core/login');
const { authStatus, claudeCmd } = require('./core/claude');
const { Takeovers } = require('./core/takeover');
const { PERMISSION_MODES } = require('./core/engine');
const { getBackend } = require('./core/backends');
const jobs = require('./core/jobs');
const scheduler = require('./core/scheduler');
const health = require('./core/health');
const localcompute = require('./core/localcompute');

const UI_DIR = path.join(__dirname, '..', 'ui');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

function slug(email) {
  const base = (email.split('@')[0] || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const taken = new Set(store.load().map((a) => a.name));
  const stem = base || 'account';
  let name = stem;
  for (let i = 2; taken.has(name); i++) name = `${stem}-${i}`;
  return name;
}
const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => k in obj).map((k) => [k, obj[k]]));
// The Windows hook sends these percent-encoded; the macOS / Linux one (sh + curl) sends them as they are. A raw value
// with a stray "%" must not turn the whole event into a 400.
const header = (v) => {
  const s = String(v || '');
  try { return decodeURIComponent(s); } catch { return s; }
};

// Background records stay "queued" throughout a run. Count the live assignment once,
// and show waiting work only on an explicit target (a wake's old account is history).
function cardActivity(accounts, records, runs) {
  const cards = new Map(accounts.map(a => [a.name, { work: [], queued: [] }]));
  const seen = new Set();
  function add(job, run) {
    if (jobs.FINISHED.has(job?.state) || job?.state === 'parked' || run?.phase === 'checks') return;
    const running = run?.status === 'running' && run.account;
    let account = run?.account;
    const pin = run?.pinnedAccount || job?.pinnedAccount;
    if (!account && typeof pin === 'string' && pin) {
      const provider = run?.provider || job?.provider || 'claude';
      const matches = store.matchingAccounts(accounts, pin).filter(a => (a.provider || 'claude') === provider && store.isWorker(a));
      if (matches.length === 1) account = matches[0].name;
    }
    const card = cards.get(account);
    if (!card) return;
    const project = run?.project || job?.project || '';
    const item = { id: job?.id || run.id, title: run?.title || job?.title || project, project };
    if (running) card.work.push({ ...item, startedAt: run.workerAt || run.startedAt, lastLine: run.lastLine });
    else card.queued.push(item);
  }
  for (const run of runs) {
    if (run.jobId) seen.add(run.jobId);
    if (['running', 'waiting', 'queued'].includes(run.status)) add(records.get(run.jobId), run);
  }
  for (const job of records.values()) {
    if (job.state === 'queued' && job.pinnedAccount && !seen.has(job.id)) add(job, null);
  }
  return cards;
}

// Every call from the Claude Code hook leaves a line here, so "did it fire?" is answerable later.
let removed = false;
function logEvent(entry) {
  if (removed) return;
  try {
    const file = path.join(store.home(), 'events.log');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > 1e6) fs.renameSync(file, `${file}.old`);
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}
`);
  } catch { /* logging must never break the hook */ }
}

function createServer({ shell = {}, takeovers = new Takeovers() } = {}) {
  const uiToken = crypto.randomBytes(24).toString('hex');
  const clients = new Set();
  let hookToken = '';
  let login = null; // what the UI shows about a sign-in in progress
  let loginHandle = null;
  let loginCancelled = false;
  let origin = '';

  // Nothing is built for a panel that is not listening: `data` may be a function, called only when one is connected
  // (the panel closes its event stream while it is hidden).
  const broadcast = (type, data = {}) => {
    if (!clients.size) return;
    const msg = `data: ${JSON.stringify({ type, ...(typeof data === 'function' ? data() : data) })}\n\n`;
    for (const c of clients) c.write(msg);
  };
  // Every timer this server starts, so close() can stop them all at once (quitting must not wait for a tick).
  const timers = new Set();
  let closed = false;
  const every = (ms, fn) => { const t = setInterval(fn, ms); t.unref?.(); timers.add(t); return t; };
  const later = (ms, fn) => { const t = setTimeout(() => { timers.delete(t); if (!closed) fn(); }, ms); t.unref?.(); timers.add(t); return t; };

  // LOCAL_HEAVY_COMPUTE / LOCAL_ORPHANS still open on a job (core/localcompute.js), for the panel's badges.
  const localOpen = (j) => {
    if (!j) return null;
    const open = jobs.needsAction(j).filter((f) => f === localcompute.FLAG || f === localcompute.ORPHANS);
    return open.length ? { flags: open, peakCores: (j.localCompute && j.localCompute.peakCores) || null, orphans: ((j.localCompute && j.localCompute.orphans) || []).length } : null;
  };
  const lightById = () => { try { return new Map(jobs.listLight().map((j) => [j.id, j])); } catch { return new Map(); } };
  // Worker runs (run files) with their job's open local-compute flags.
  const runsView = () => {
    const runs = memory.listRuns();
    if (!runs.some((r) => r.jobId)) return runs;
    const byId = lightById();
    return runs.map((r) => { const l = r.jobId ? localOpen(byId.get(r.jobId)) : null; return l ? { ...r, local: l } : r; });
  };
  // Parked background jobs (RELAY_PARK): no worker is held, but each card lists the ones that last ran on it.
  // A parked job whose wake is overdue (core/jobs.js isOverdue) is marked, for the card's WAKE OVERDUE badge.
  const parkedJobs = (records) => {
    try {
      return (records || jobs.listLight()).filter((j) => j.state === 'parked').map((j) => ({
        id: j.id, account: j.account || null, title: j.title || j.project || '', project: j.project || '', wakeAt: j.wakeAt || null, wakes: j.wakes || 0,
        overdueMin: jobs.isOverdue(j) ? Math.round(jobs.overdueMs(j) / 60000) : 0,
        local: localOpen(j),
      }));
    } catch { return []; }
  };
  // The last 24 hours of progress checks. The card links the latest report on its parked job.
  const manualChecks = (records) => {
    const out = [];
    try {
      for (const j of records) {
        for (const m of Array.isArray(j.manualChecks) ? j.manualChecks : []) {
          if (Date.now() - (m.at || 0) > 86400e3) continue;
          out.push({ id: j.id, title: j.title || j.project || '', account: m.account || j.account || null, at: m.at, state: m.state || 'requested', outcome: m.outcome || '', short: m.short || '', note: m.note || '', finishedAt: m.finishedAt || null, jobState: j.state });
        }
      }
    } catch { /* none shown */ }
    return out.sort((a, b) => b.at - a.at);
  };
  // The panel's Recent list (from the project ledgers), each run with the flags still open on its job: a flag the
  // leader resolved with relay_ack loses its warning badge. A run without a job record keeps its ledger flags.
  const recentRuns = () => {
    let light = null;
    return memory.recentRuns().map((r) => {
    if (!r.jobId) return r;
    let job = null;
    try { light = light || new Map(jobs.listLight().map((j) => [j.id, j])); job = light.get(r.jobId) || null; } catch { /* keep the entry's flags */ }
    if (!job) return r;
    // the job's local-compute flags are raised by the tray after the run's ledger entry: shown on the same row
    const local = (localOpen(job) || { flags: [] }).flags;
    const open = [...new Set([...(r.flags || []).filter((f) => !jobs.ackOf(job, f)), ...local])];
    return { ...r, flags: open.length ? open : undefined };
    });
  };
  // Worker health checks (core/health.js): which accounts are being checked now.
  const healthBusy = new Set();
  // The projects to check: those with health_checks that had a job in the last 7 days or were checked before.
  const healthProjects = () => {
    const cwds = new Set();
    try { for (const j of jobs.listLight()) if (j.cwd && (!jobs.FINISHED.has(j.state) || Date.now() - j.finishedAt <= 7 * 86400e3)) cwds.add(j.cwd); } catch { /* none */ }
    try { for (const r of Object.values(require('./core/fslock').readJson(health.file(), {}) || {})) if (r.cwd) cwds.add(r.cwd); } catch { /* none */ }
    return [...cwds];
  };
  // Checks run here, in the tray app, one round at a time; the panel follows through 'accounts' events.
  let healthRound = null;
  const runHealth = ({ name = null, force = false } = {}) => {
    if (healthRound) return healthRound;
    const names = name ? [name] : store.load().filter((a) => store.isWorker(a) && a.provider !== 'codex').map((a) => a.name);
    names.forEach((n) => healthBusy.add(n));
    pushAccounts();
    healthRound = (async () => {
      const seen = new Set();
      for (const cwd of healthProjects()) {
        if (removed || !fs.existsSync(cwd)) continue;
        const pc = require('./core/project').loadConfig(cwd);
        if (pc.error || !pc.config.healthChecks.length) continue;
        const root = health.rootOf(cwd, pc.config);
        if (seen.has(root)) continue;
        seen.add(root);
        try { await health.run({ cwd, account: name || '', force }); } catch { /* the next round */ }
      }
    })().finally(() => { healthRound = null; names.forEach((n) => healthBusy.delete(n)); pushAccounts(); });
    return healthRound;
  };
  const publicAccounts = () => {
    const cache = usage.readCache();
    const all = store.load();
    const summaries = health.recentSummaries();
    const records = lightById();
    const activity = cardActivity(all, records, [...takeovers.snapshot().active, ...memory.listRuns()]);
    const parked = parkedJobs([...records.values()]);
    const checks = manualChecks(records.values());
    // Each ready worker's cap from its weekly quota (core/engine.js workerCaps), as the next pick would see it.
    const caps = new Map();
    try {
      const { openAccounts, activeRuns } = require('./core/engine');
      const { providerOf } = require('./core/backends');
      const load = activeRuns(all);
      const max = store.jobsPerWorker();
      const now = store.nowSec();
      for (const prov of new Set(all.filter(store.isWorker).map(providerOf))) {
        const ready = all.filter((a) => store.acceptsJobs(a) && !a.needsLogin && providerOf(a) === prov && store.isReady(a, now));
        openAccounts(ready, { load, cache, now, max }).caps.forEach((c, n) => caps.set(n, { cap: c.cap, max: c.max, spare: c.spare == null ? null : Math.round(c.spare * 10) / 10, unknown: !!c.unknown, weekFull: !!c.weekFull, lastResort: !!c.lastResort }));
      }
    } catch { /* no caps shown: the card shows the job count alone */ }
    return all.map((a) => ({
      cap: caps.get(a.name) || null,
      ...activity.get(a.name),
      parked: parked.filter((j) => j.account === a.name),
      // the latest manual progress checks asked for on this account (newest first)
      checks: checks.filter((c) => c.account === a.name).slice(0, 3),
      // takes worker jobs (every worker; the leader only with its switch on), and its tier (1 = most preferred)
      worker: store.isWorker(a),
      duplicateOf: a.duplicateOf || null,
      acceptsJobs: store.acceptsJobs(a),
      weeklyPacing: store.weeklyPacing(a),
      // a Codex account's "Takes code jobs" switch: off, it takes only read-only Codex jobs
      acceptsWriteJobs: store.acceptsWriteJobs(a),
      takesJobs: a.takesJobs === true,
      tier: store.tierOf(a),
      // the jobs it may run at once: its own maximum (accounts.json maxJobs, null = none) and the one in force
      maxJobs: store.cleanMaxJobs(a.maxJobs),
      maxJobsEff: store.maxJobsOf(a),
      health: summaries.get(a.name) || null,
      healthBusy: healthBusy.has(a.name),
      usage: cache[a.name]?.data || null,
      usageAt: cache[a.name]?.okAt || null, // when the numbers shown were read
      usageTriedAt: cache[a.name]?.at || null, // when Relay last tried (a failed try does not make old numbers new)
      usageError: cache[a.name]?.error || null,
      usageBusy: usage.isBusy(a.name),
      name: a.name,
      label: a.email || a.name,
      // The panel shows the plan as a tag: a Codex account reads "Codex pro", so it is told apart from Claude ones.
      plan: a.provider === 'codex' ? `Codex${a.plan ? ` ${a.plan}` : ''}` : a.plan,
      codexLogin: a.provider === 'codex' ? codexLogin.state(a) : null,
      provider: a.provider || 'claude',
      desktop: !!a.desktop,
      role: a.desktop ? 'leader' : a.role || 'worker',
      model: a.model || '',
      effort: store.effortOf(a),
      status: a.needsLogin ? 'login' : a.blockedUntil > store.nowSec() ? 'limited' : 'ready',
      blockedUntil: a.blockedUntil,
      blockedReason: a.blockedReason,
      active: activity.get(a.name).work.length > 0,
    }));
  };

  function claudeProblem() {
    try {
      claudeCmd();
      return null;
    } catch (e) {
      return e.message;
    }
  }

  // Whether the command-line Claude Code in ~/.claude is signed in. Only that login can be "adopted" with one click;
  // the desktop app keeps its own sign-in inside the app, which Relay neither can nor should read.
  let cli = { checkedAt: 0, loggedIn: false, email: '' };
  let cliProbing = false;
  function probeCli() {
    // a whole `claude auth status`: at most every 5 minutes, and only when the panel asks for the state
    if (cliProbing || Date.now() - cli.checkedAt < 5 * 60000 || removed || closed) return;
    cliProbing = true;
    authStatus(store.newAccount('main', setup.hubDir()))
      .then((info) => { cli = { checkedAt: Date.now(), loggedIn: !!info.loggedIn, email: info.email || '' }; })
      .catch(() => { cli = { ...cli, checkedAt: Date.now() }; })
      .finally(() => { cliProbing = false; });
  }

  // Who is the window's account? Best source is a session reporting its e-mail (leader.json). Without a session,
  // the desktop app's own folders tell which account it last used; that only names someone once a session has
  // reported the same account's e-mail before. A leader from before an account switch is not shown as current.
  function leaderView() {
    const seen = store.getLeaderSeen();
    const d = desktop.activeAccount();
    const known = !!d && !!store.emailForUuid(d.uuid);
    const stale = !!d && !known && !!seen && !!seen.uuid && seen.uuid !== d.uuid;
    return { leader: stale ? null : seen, desktop: { detected: !!d, pending: !!d && !known && (stale || !seen) } };
  }

  // Other tools that undo Relay's sign-ins. clauth (another multi-account manager) deletes, at every Claude Code
  // session start, each per-folder Keychain login it cannot match to one of its own folders: that includes every
  // Relay account on macOS. Relay cannot stop it, so it says so instead of showing "sign in needed" with no reason.
  function conflicts() {
    if (process.platform !== 'darwin' && !process.env.RELAY_CHECK_CONFLICTS) return [];
    try {
      const plugins = JSON.parse(fs.readFileSync(path.join(setup.hubDir(), 'settings.json'), 'utf8')).enabledPlugins || {};
      return Object.entries(plugins).some(([k, on]) => on && /^clauth@/.test(k)) ? ['clauth'] : [];
    } catch { return []; }
  }

  const leaders = require('./core/leaders');
  const taskDocs = require('./core/task-doc');
  const panelOwners = () => [...new Set([leaders.legacy(), ...leaders.list().map(l => l.name)])];
  const panelDocs = () => {
    const records = new Map(jobs.listLight().map(j => [j.id, j]));
    return panelOwners().map(owner => ({ owner, threads: taskDocs.panelThreads(owner, records) }));
  };
  const fullState = () => {
    syncLeaderFromDesktop();
    probeCli();
    return {
      taskOverviews: panelDocs(),
      leaders: leaders.summary(),
      leaderJobs: jobs.listLight().map(j => ({ id: j.id, title: j.title, state: j.state, ownerLeader: leaders.owner(j) })),
      accounts: publicAccounts(),
      jobs: takeovers.snapshot(),
      connect: connect.status(),
      ...leaderView(),
      cli: { loggedIn: cli.loggedIn, email: cli.email, checked: cli.checkedAt > 0 },
      runs: runsView(),
      recent: recentRuns(),
      settings: store.loadSettings(),
      login,
      claudeProblem: claudeProblem(),
      conflicts: conflicts(),
      permissionModes: PERMISSION_MODES,
      effortLevels: store.EFFORT_LEVELS,
      canPickFolder: typeof shell.pickFolder === 'function',
      canAutoStart: typeof shell.setAutoStart === 'function',
      platform: process.platform, // the panel names the menu bar and "this Mac" instead of the tray and Windows
    };
  };

  const pushAccounts = () => broadcast('accounts', () => ({ accounts: publicAccounts(), ...leaderView() }));

  // The desktop app puts the signed-in e-mail and account UUID in every session's environment; hooks and the MCP
  // tool forward them here, so Relay knows who the leader is, including right after you switch accounts.
  function observeIdentity(email, takeover, uuid = '') {
    if (!email || takeover || removed) return;
    const r = store.observeLeader(email, uuid);
    if (!r.changed && !r.seenChanged) return;
    pushAccounts();
    if (r.changed && !r.firstTime) {
      const n = { kind: 'leader', from: r.from ? r.from.name : null, to: r.leader ? r.leader.name : null, outside: r.outside || null };
      broadcast('notify', { notice: n });
      if (shell.notify) shell.notify(n, publicAccounts());
    }
  }

  // No session needed: if the desktop app's active account has been seen before, the e-mail is already known.
  function syncLeaderFromDesktop() {
    if (removed) return;
    const d = desktop.activeAccount();
    const email = d && store.emailForUuid(d.uuid);
    if (!email) return;
    const seen = store.getLeaderSeen();
    if (seen && seen.email === email && seen.uuid === d.uuid) return;
    observeIdentity(email, '', d.uuid);
  }
  const watching = () => (shell.isPanelVisible ? !!shell.isPanelVisible() : clients.size > 0);
  // Startup, reconnect and timer ticks share the same age check. Subscribe once per queued
  // account so repeated opens or ticks during a long round don't multiply panel updates.
  function refreshUsage({ maxAgeMs = usage.refreshInterval(watching()), names = null, recheck = false, force = recheck } = {}) {
    if (removed || closed) return Promise.resolve();
    const opts = { maxAgeMs, recheck, force };
    const todo = usage.stale(maxAgeMs, names, opts).filter(n => force || !usage.isBusy(n));
    if (!todo.length) return Promise.resolve();
    const runs = todo.map((n) => usage.refresh(n, opts));
    broadcast('usage', () => ({ accounts: publicAccounts() }));
    return Promise.all(runs.map((p) => p.catch(() => {}).finally(() => broadcast('usage', () => ({ accounts: publicAccounts() })))));
  }
  takeovers.on('update', (jobs) => broadcast('jobs', () => ({ jobs, accounts: publicAccounts() })));
  takeovers.on('notify', (n) => {
    broadcast('notify', { notice: { ...n, accounts: undefined } });
    shell.notify?.(n, publicAccounts());
  });

  function setLogin(patch) {
    login = patch === null ? null : { ...login, ...patch };
    broadcast('login', { login });
  }

  function beginLogin(acct) {
    if (loginHandle) throw new Error('Another sign-in is already in progress.');
    loginCancelled = false;
    setLogin({ account: acct.name, label: acct.email || acct.name, status: 'starting', url: null, manual: false, message: '' });
    loginHandle = startLogin(acct, {
      onUrl: (url, { manual }) => {
        const how = openLoginPage(url, acct);
        setLogin({ status: manual ? 'need-code' : 'waiting', url, manual, opened: how.method });
      },
    });
    loginHandle.done.then(({ ok, output }) => {
      loginHandle = null;
      if (loginCancelled) {
        setLogin(null);
      } else if (ok) {
        setLogin({ status: 'done' });
        setTimeout(() => !loginHandle && setLogin(null), 2500);
        refreshUsage({ names: [acct.name], force: true });
      } else {
        setLogin({ status: 'failed', message: output.trim().split('\n').slice(-3).join(' ').slice(0, 300) || 'Sign-in did not finish.' });
      }
      pushAccounts();
    });
  }

  const codexLogin = codexAccounts.loginManager(() => pushAccounts());
  const routes = {
    'POST /api/accounts/codex-login': async (body) => {
      const acct = codexAccounts.account(body.name);
      // Only this route (a button you pressed, or a call you made) starts a Codex sign-in; nothing in Relay starts one
      // by itself. An account that is signed in answers 409 unless `force`: the panel asks you first.
      const source = body.source === 'panel' ? 'panel' : 'api';
      if (body.cancel === true) codexLogin.cancel(acct, source);
      else {
        const session = await codexLogin.start(acct, { device: body.deviceAuth === true, force: body.force === true, source });
        session.done.then(() => {
          if (session.state.phase === 'signedIn') refreshUsage({ names: [acct.name], force: true });
        });
      }
      return { ok: true, state: codexLogin.state(acct) };
    },
    'POST /api/accounts/codex-models': async (body) => ({
      models: await codexAccounts.models(codexAccounts.account(body.name), body.refresh === true),
    }),
    // The recheck asks Codex's server (a few seconds): the state answers at once, the panel hears of a change later.
    'GET /api/state': () => { codexAccounts.recheck(false, watching()).then((c) => c && pushAccounts(), () => {}); return fullState(); },

    'POST /api/leaders/add': body => { leaders.change(body); return leaders.summary(); },
    'POST /api/leaders/remove': body => { leaders.change(body, true); return leaders.summary(); },
    'POST /api/leaders/inbox': ({ name }) => {
      if (!leaders.list().some(l => l.name === name)) throw Error('Unknown leader.');
      return leaders.inbox(name);
    },
    'POST /api/settings': (body) => {
      const before = store.loadSettings().language;
      const patch = pick(body, ['permissionMode', 'extraArgs', 'allowedTools', 'deniedTools', 'folderLock', 'jobsPerWorker', 'maxQueuedPerLeader', 'handoffAtTokens', 'wakeFreshAfterMin', 'presets', 'startAtLogin', 'language', 'panelPinned', 'backgroundMaxWaitMin', 'preventSleepForWakes', 'preventSleepMinutes']);
      if ('backgroundMaxWaitMin' in patch) {
        const n = Number(patch.backgroundMaxWaitMin);
        if (!Number.isFinite(n) || n < 0 || n > 7 * 24 * 60) throw new Error('The longest wait of a background job is in minutes, from 0 (no limit) to 10080 (a week).');
        patch.backgroundMaxWaitMin = Math.round(n);
      }
      if ('preventSleepForWakes' in patch) patch.preventSleepForWakes = !!patch.preventSleepForWakes;
      if ('preventSleepMinutes' in patch) {
        const n = Number(patch.preventSleepMinutes);
        if (!Number.isFinite(n) || n < 0 || n > 120) throw new Error('Minutes before a wake: a number from 0 to 120.');
        patch.preventSleepMinutes = Math.round(n);
      }
      if ('presets' in patch) {
        const { presets, bad } = store.cleanPresets(patch.presets);
        if (bad) throw new Error(bad);
        patch.presets = presets;
      }
      if ('folderLock' in patch) patch.folderLock = !!patch.folderLock;
      if ('jobsPerWorker' in patch) {
        const n = Number(patch.jobsPerWorker);
        if (!Number.isInteger(n) || n < 1 || n > store.MAX_JOBS_PER_WORKER) throw new Error(`Jobs per worker must be a whole number from 1 to ${store.MAX_JOBS_PER_WORKER}.`);
        patch.jobsPerWorker = n;
      }
      if ('permissionMode' in patch && !PERMISSION_MODES.includes(patch.permissionMode)) throw new Error(`Unknown permission mode: ${patch.permissionMode}`);
      if ('panelPinned' in patch) patch.panelPinned = !!patch.panelPinned;
      if ('allowedTools' in patch) {
        const { rules, bad } = store.cleanAllowedTools(patch.allowedTools);
        if (bad.length) throw new Error(`Not a permission rule: ${bad.join(', ')}. Use a tool name, optionally with a pattern in parentheses, e.g. Bash(npm test).`);
        patch.allowedTools = rules;
      }
      if ('deniedTools' in patch) {
        const { rules, bad } = store.cleanAllowedTools(patch.deniedTools);
        if (bad.length) throw new Error(`Not a permission rule: ${bad.join(', ')}. Use a tool name, optionally with a pattern in parentheses, e.g. Bash(git push *).`);
        patch.deniedTools = rules;
      }
      const next = store.saveSettings(patch);
      if ('startAtLogin' in body) shell.setAutoStart?.(!!next.startAtLogin);
      if ('allowedTools' in patch || 'deniedTools' in patch) setup.syncAllAccounts(); // every worker account gets the new rules right away
      if (next.language !== before) shell.onLanguage?.(next.language);
      return next;
    },

    'POST /api/accounts': async (body) => {
      const email = String(body.email || '').trim();
      if (email && !/^\S+@\S+\.\S+$/.test(email)) throw new Error('That does not look like an email address.');
      if (email && store.load().some((a) => a.email.toLowerCase() === email.toLowerCase())) throw new Error('That account is already added.');
      const name = slug(email);
      const dir = setup.accountDir(name);
      setup.prepareConfigDir(dir);
      const acct = { ...store.newAccount(name, dir, email), needsLogin: true };
      store.upsert(acct);
      pushAccounts();
      beginLogin(acct);
      return { ok: true, name };
    },

    // One-click start for people who already use Claude Code: adopt the existing login.
    'POST /api/accounts/import-current': async () => {
      const hub = setup.hubDir();
      if (store.load().some((a) => a.configDir === hub)) throw new Error('Your current Claude Code login is already added.');
      const probe = store.newAccount('main', hub);
      const info = await authStatus(probe);
      if (!info.loggedIn) {
        throw new Error('No command-line Claude Code sign-in found. The Claude desktop app keeps its own sign-in inside the app, which Relay cannot see: it recognises that window by itself once you connect and start a session. Use “Add account” for your other accounts.');
      }
      const name = slug(info.email || 'main');
      store.upsert({ ...probe, name, email: info.email || '', plan: info.subscriptionType || '' });
      pushAccounts();
      refreshUsage({ names: [name], force: true });
      return { ok: true };
    },

    // Register an existing Codex login (a CODEX_HOME signed in with `CODEX_HOME=<dir> codex login`): { name, codexHome, model }.
    'POST /api/accounts/codex': async (body) => {
      const r = await getBackend('codex').register({ name: body.name, codexHome: body.codexHome, model: body.model });
      pushAccounts();
      refreshUsage({ names: [r.name], force: true });
      return { ok: true, ...r };
    },

    'POST /api/accounts/login': (body) => {
      const acct = store.get(body.name);
      if (!acct) throw new Error('Unknown account.');
      if (acct.provider === 'codex') throw new Error(`Sign in to a Codex account in a terminal: CODEX_HOME="${acct.configDir}" codex login`);
      beginLogin(acct);
      return { ok: true };
    },

    // The model this account's worker runs use by default ('' = Claude Code's own default).
    'POST /api/accounts/model': async (body) => {
      const target = store.get(body.name);
      if (!target) throw new Error('Unknown account.');
      const model = store.cleanModel(body.model);
      if (model === null) throw new Error('That does not look like a model name. Use an alias such as “haiku” or an id such as “claude-haiku-5-5”.');
      if (target.provider === 'codex') await codexAccounts.saveModel(target, body.model, body.other === true);
      else store.update(body.name, { model });
      pushAccounts();
      return { ok: true, model };
    },

    'POST /api/accounts/effort': (body) => {
      const effort = store.setAccountEffort(body.name, body.effort);
      pushAccounts();
      return { ok: true, effort };
    },

    // Both switches use this panel route. The leader keeps its separate opt-in.
    'POST /api/accounts/takes-jobs': (body) => {
      store.setTakesJobs(body.name, body.on);
      pushAccounts();
      return { ok: true, takesJobs: body.on };
    },
    'POST /api/accounts/weekly-pacing': (body) => {
      store.setWeeklyPacing(body.name, body.on);
      pushAccounts();
      return { ok: true, weeklyPacing: body.on };
    },
    // A Codex account's "Takes code jobs" switch (Codex jobs that may change files; read-only reviews still go to it).
    'POST /api/accounts/takes-code-jobs': (body) => {
      store.setTakesCodeJobs(body.name, body.on);
      pushAccounts();
      return { ok: true, takesCodeJobs: body.on };
    },
    // A worker's tier: 1 (most preferred, the default), 2 or 3.
    'POST /api/accounts/tier': (body) => {
      const a = store.get(body.name);
      if (!a) throw new Error('Unknown account.');
      const tier = store.cleanTier(body.tier);
      if (tier == null) throw new Error('A tier is 1, 2 or 3.');
      store.update(a.name, { tier });
      pushAccounts();
      return { ok: true, tier };
    },
    // A worker's own maximum of jobs at once (accounts.json maxJobs): 1 to 6, or null to use Settings' jobsPerWorker
    // again. Only for accounts that take jobs (the leader only while "Leader takes jobs too" is on).
    'POST /api/accounts/max-jobs': (body) => {
      const r = store.setMaxJobs(body.name, body.maxJobs);
      pushAccounts();
      return { ok: true, ...r };
    },
    // "Check progress" on a worker's card: every job parked on it wakes now for a progress check (core/jobs.js wakeNow).
    'POST /api/accounts/check-progress': (body) => {
      const { acct, jobs: parked } = jobs.parkedOn(body.name);
      if (!acct) throw new Error('Unknown account.');
      if (!parked.length) return { ok: true, woken: [], none: true };
      const res = jobs.wakeNow(parked.map((j) => j.id), { by: 'the Relay panel' });
      pushAccounts();
      return { ok: true, woken: res.filter((r) => r.ok).map((r) => r.id), failed: res.filter((r) => !r.ok) };
    },

    // ---- the dispatch dialog ("Dispatch a job") ----
    // Starts a background job exactly like relay_start (the same checks; a refusal comes back as the error).
    'POST /api/jobs/start': async (body) => {
      const args = { ...pick(body, ['task', 'cwd', 'thread', 'title', 'agent', 'model', 'effort', 'read_only', 'scope', 'priority', 'account']) };
      if (typeof args.scope === 'string') args.scope = args.scope.split(',').map((x) => x.trim()).filter(Boolean);
      if (Array.isArray(args.scope) && !args.scope.length) delete args.scope;
      for (const k of ['thread', 'title', 'agent', 'model', 'effort', 'priority', 'account']) if (args[k] === '' || args[k] == null) delete args[k];
      const r = await jobs.start(args, { via: 'panel' });
      if (!r.job) throw new Error(r.text);
      broadcast('runs', () => ({ runs: runsView(), recent: recentRuns(), accounts: publicAccounts() }));
      return { ok: true, id: r.job.id, text: r.text };
    },
    // Recent project folders (ledgers and job records), newest first.
    'POST /api/projects': () => {
      const seen = new Map();
      try { for (const p of memory.recentProjects(20)) seen.set(p.cwd, Math.max(seen.get(p.cwd) || 0, p.at)); } catch { /* none */ }
      try { for (const j of jobs.listLight()) if (j.cwd && fs.existsSync(j.cwd)) seen.set(j.cwd, Math.max(seen.get(j.cwd) || 0, j.createdAt || 0)); } catch { /* none */ }
      return { folders: [...seen].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([cwd]) => cwd) };
    },
    // What the dialog needs to know about a folder: whether it exists, whether its project requires a scope, its threads.
    'POST /api/project-info': (body) => {
      const cwd = String(body.cwd || '').trim();
      if (!cwd || !path.isAbsolute(cwd) || !fs.existsSync(cwd)) return { exists: false };
      const pc = require('./core/project').loadConfig(cwd);
      let threads = [];
      try { threads = Object.entries(memory.listThreads(cwd)).sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0)).map(([n]) => n).slice(0, 30); } catch { /* none */ }
      return { exists: true, requireScope: !pc.error && !!pc.config.requireScope, configError: pc.error || null, threads };
    },
    'POST /api/pick-folder': async () => {
      if (typeof shell.pickFolder !== 'function') throw new Error('Type the folder path: the folder picker is only in the Relay app.');
      return { cwd: (await shell.pickFolder()) || '' };
    },
    'POST /api/tasks/resolve': body => {
      if (!panelOwners().includes(body.owner) || typeof body.id !== 'string' || !body.id) throw Error('Invalid decision.');
      taskDocs.overviewTool(body.owner, { resolve: [body.id] });
      return { ok: true };
    },
    'POST /api/tasks/document': async body => {
      const owner = String(body.owner);
      if (![leaders.legacy(), ...leaders.list().map(l => l.name)].includes(owner)) throw Error('Unknown leader.');
      const file = taskDocs.resolve(owner, { cwd: body.cwd, thread: body.thread, job_id: body.jobId });
      if (body.open && shell.openTask) {
        const error = await shell.openTask(file);
        if (error) throw Error(error);
      }
      return { text: taskDocs.read(file), canOpen: !!shell.openTask };
    },
    // One job's latest report and manual checks (a check's full report, opened from a worker card).
    'POST /api/jobs/report': (body) => {
      const j = jobs.read(String(body.id || ''));
      if (!j) throw new Error('No such job.');
      return { id: j.id, title: j.title || '', project: j.project || '', state: j.state, report: j.pruned ? jobs.describe(j) : j.report || '', manualChecks: j.manualChecks || [], wakeAt: j.wakeAt || null };
    },

    'POST /api/accounts/desktop': (body) => {
      if (!store.get(body.name)) throw new Error('Unknown account.');
      store.setDesktop(body.name);
      pushAccounts();
      return { ok: true };
    },

    'POST /api/accounts/remove': async (body) => {
      const acct = store.get(body.name);
      if (!acct) return { ok: true };
      if (takeovers.snapshot().active.some((j) => j.account === acct.name)) throw new Error('A takeover is using this account. Wait until it finishes.');
      store.remove(acct.name, body.duplicateOf);
      pushAccounts();
      return { ok: true };
    },

    'POST /api/login/cancel': () => {
      loginCancelled = true;
      loginHandle?.cancel();
      if (!loginHandle) setLogin(null);
      return { ok: true };
    },
    'POST /api/login/code': (body) => {
      if (!loginHandle) throw new Error('No sign-in in progress.');
      loginHandle.sendCode(body.code || '');
      return { ok: true };
    },
    'POST /api/login/reopen': () => {
      const acct = login && store.get(login.account);
      if (acct && login.url) openLoginPage(login.url, acct);
      return { ok: true };
    },

    'POST /api/connect': async () => { const c = await connect.install(); broadcast('connect', { connect: c }); return c; },
    'POST /api/disconnect': async () => { const c = await connect.uninstall(); broadcast('connect', { connect: c }); return c; },
    // Saved sign-ins are only deleted when the request says so (`logins: true`); the default keeps them.
    'POST /api/remove-all': async (body) => {
      if (takeovers.snapshot().active.length) throw new Error('Stop the running takeover first.');
      removed = true;
      const done = await connect.removeAll({ logins: body.logins === true });
      setTimeout(() => shell.quit && shell.quit(), 800);
      return { ok: true, logins: done.logins };
    },
    // Returns at once: a reading takes 13-20 s, the panel follows it through the 'usage' events instead of waiting.
    'POST /api/usage/refresh': (body) => {
      refreshUsage({ names: body.name ? [body.name] : null, recheck: true }); // pressed by you: signed-out ones too
      return { ok: true };
    },

    'POST /api/takeover/stop': (body) => (takeovers.stop(body.id), { ok: true }),
    // Check now, for every project with health_checks Relay knows (pressed in the panel: ignores the 6-hour rule).
    'POST /api/health': (body) => {
      if (body.name && !store.get(body.name)) throw new Error('Unknown account.');
      runHealth({ name: body.name || null, force: true }).catch(() => {});
      return { ok: true };
    },
  };

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 2e6) throw new Error('Request too large.');
      chunks.push(c);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  const port = () => new URL(origin).port;
  const hostOk = (req) => [`127.0.0.1:${port()}`, `localhost:${port()}`].includes(req.headers.host || ''); // DNS-rebinding guard

  function uiAuthorised(req, url) {
    const o = req.headers.origin;
    if (o && o !== origin && o !== `http://localhost:${port()}`) return false;
    const cookie = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith('relay='));
    return cookie === `relay=${uiToken}` || url.searchParams.get('t') === uiToken;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, origin || 'http://127.0.0.1');
    const json = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (!hostOk(req)) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      return res.end('Forbidden');
    }

    // Claude Code hook -> takeover
    if (req.method === 'POST' && url.pathname === '/hook') {
      if (req.headers['x-relay-token'] !== hookToken) return json(403, { error: 'bad token' });
      try {
        const payload = JSON.parse((await readBody(req)).replace(/^﻿/, '')); // tolerate a UTF-8 BOM from the shell
        const meta = {
          configDir: header(req.headers['x-relay-config-dir']),
          takeover: req.headers['x-relay-takeover'] || '',
          email: header(req.headers['x-relay-email']),
          accountUuid: req.headers['x-relay-account-uuid'] || '',
          entrypoint: req.headers['x-relay-entrypoint'] || '',
        };
        observeIdentity(meta.email, meta.takeover, meta.accountUuid);
        if (payload.hook_event_name === 'SessionStart') {
          if (!meta.takeover) logEvent({ event: 'SessionStart', email: meta.email || null, entrypoint: meta.entrypoint || null, result: 'identity noted' }); // Relay's own runs would only fill the log
          return json(200, { identity: true });
        }
        const out = takeovers.handleHook(payload, meta);
        logEvent({ error: payload.error, session: payload.session_id, cwd: payload.cwd, configDir: meta.configDir || null, email: meta.email || null, result: out.ignored ? `ignored: ${out.ignored}` : 'takeover started' });
        return json(200, out.ignored ? { ignored: out.ignored } : { started: true });
      } catch (e) {
        logEvent({ result: `bad request: ${e.message}` });
        return json(400, { error: e.message });
      }
    }

    if (req.method === 'POST' && url.pathname === '/ident') {
      if (req.headers['x-relay-token'] !== hookToken) return json(403, { error: 'bad token' });
      try {
        const body = JSON.parse((await readBody(req)).replace(/^\uFEFF/, ''));
        observeIdentity(String(body.email || ''), '', String(body.uuid || ''));
        return json(200, { ok: true });
      } catch (e) {
        return json(400, { error: e.message });
      }
    }

    // A background job (relay_start) finished: a system notification with its title, account and outcome.
    if (req.method === 'POST' && url.pathname === '/job') {
      if (req.headers['x-relay-token'] !== hookToken) return json(403, { error: 'bad token' });
      try {
        const body = JSON.parse((await readBody(req)).replace(/^\uFEFF/, ''));
        const n = {
          kind: 'job', id: String(body.id || ''), title: String(body.title || ''), project: String(body.project || ''), account: String(body.account || ''), ok: !!body.ok, state: String(body.state || ''), wakeAt: Number(body.wakeAt) || null,
          ...(body.check ? { check: { short: String(body.check.short || '').slice(0, 300), outcome: String(body.check.outcome || '') } } : {}),
          ...(body.alert ? { alert: String(body.alert).slice(0, 200) } : {}),
        };
        if (n.check) pushAccounts(); // the card shows the check's short report
        broadcast('notify', { notice: n });
        shell.notify?.(n, publicAccounts());
        return json(200, { ok: true });
      } catch (e) {
        return json(400, { error: e.message });
      }
    }

    if (!uiAuthorised(req, url)) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      return res.end('Open Relay from its window.');
    }
    if (url.searchParams.get('t') === uiToken) {
      res.writeHead(302, { 'set-cookie': `relay=${uiToken}; Path=/; HttpOnly; SameSite=Strict`, location: url.pathname });
      return res.end();
    }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(': hi\n\n');
      clients.add(res);
      refreshUsage();
      const keepAlive = setInterval(() => res.write(': ping\n\n'), 25000);
      timers.add(keepAlive);
      req.on('close', () => { clearInterval(keepAlive); timers.delete(keepAlive); clients.delete(res); });
      return;
    }

    const route = routes[`${req.method} ${url.pathname}`];
    if (route) {
      try {
        const body = req.method === 'POST' ? JSON.parse((await readBody(req)) || '{}') : {};
        return json(200, await route(body));
      } catch (e) {
        return json(e.code === 'already_signed_in' ? 409 : 400, { error: e.message, ...(typeof e.code === 'string' ? { code: e.code } : {}) });
      }
    }

    // static UI files
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.resolve(UI_DIR, rel);
    if (!file.startsWith(UI_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    // Serve the account views alongside the panel's shared helpers and styles.
    if (rel === 'app.js' || rel === 'style.css') {
      res.write(fs.readFileSync(file));
      res.write('\n');
      return fs.createReadStream(path.join(__dirname, 'panel-accounts' + path.extname(file))).pipe(res);
    }
    fs.createReadStream(file).pipe(res);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      origin = `http://127.0.0.1:${server.address().port}`;
      hookToken = hook.writeConnect(server.address().port);

      // After a restart or reboot: list again any sign-in found on disk, and re-test accounts flagged "sign in
      // needed" (a flag set by one bad reply must not outlive a login that still works), then read usage.
      const settle = async () => {
        if (removed) return;
        try {
          const r = await reconcile();
          if (r.adopted.length || r.revived.length) pushAccounts();
        } catch { /* the next round tries again */ }
      };
      later(1500, () => settle().then(() => refreshUsage()));
      every(30 * 1000, () => {
        const names = usage.requested();
        if (names.length) refreshUsage({ names, maxAgeMs: 0 });
        refreshUsage();
      });
      every(30 * 60 * 1000, settle);
      every(10 * 1000, syncLeaderFromDesktop);
      // Keep each worker account's settings (your settings + the commands workers may run) current.
      later(300, () => { if (!removed) { setup.syncAllAccounts(); connect.refreshSkill(); } });
      every(20 * 1000, () => { if (!removed) setup.syncAllAccounts(); });
      later(500, syncLeaderFromDesktop);
      later(800, probeCli);

      // Rebuild the queue from job records after a restart, then notice freed
      // slots, quota resets and deadlines even when no leader is connected.
      scheduler.kick({ tray: true });
      every(scheduler.TICK_MS, () => { if (!removed) scheduler.kick({ tray: true }); });

      // Parked jobs must wake even after a restart: a runner is started for any that has none (and checked again
      // every minute, in case one dies).
      // A tick that comes much later than asked means the computer slept (no timer runs then): the parked runners' own
      // timers fire within a moment of the wake, so for one grace time a live runner is not taken for a stuck one.
      // Electron's powerMonitor says so directly ('resume'); the clock check also works without it.
      let lastRevive = Date.now();
      let resumedAt = 0;
      const revive = (by = 'tray') => {
        if (removed) return;
        const now = Date.now();
        if (now - lastRevive > 60 * 1000 + 45 * 1000) { resumedAt = now; by = 'tray (after the computer slept)'; }
        lastRevive = now;
        try { jobs.reviveParked(process.env, { by, resumedAt }); } catch { /* next round */ }
      };
      later(2000, revive);
      every(60 * 1000, revive);
      try {
        const { powerMonitor } = process.versions.electron ? require('electron') : {};
        if (powerMonitor) {
          powerMonitor.on('resume', () => {
            resumedAt = Date.now();
            // the runners' own check first; then whatever is still overdue and has no live runner
            later(30 * 1000, () => revive('tray (system wake)'));
          });
        }
      } catch { /* not in Electron: the clock check above */ }
      // Worker health: every 30 minutes, the accounts not checked for 6 hours in each project with health_checks.
      later(5 * 60 * 1000, () => { if (!removed) runHealth().catch(() => {}); });
      every(30 * 60 * 1000, () => { if (!removed) runHealth().catch(() => {}); });
      // Every 2 minutes, look for checks that can run now that quota or workspace trust allows them.
      every(2 * 60 * 1000, () => {
        if (removed || healthRound) return;
        let names = [];
        try { names = health.recheckReady(); } catch { names = []; }
        if (names.length) runHealth({ name: names[0] }).catch(() => {});
      });
      // Storage maintenance shares its throttle with relay_start and relay_poll.
      later(10 * 60 * 1000, jobs.schedulePrune);
      every(60 * 60 * 1000, jobs.schedulePrune);

      // Jobs handed to workers: the menu-bar count follows their status within 2 s. The panel (when it listens) hears
      // about a new job, a status or worker change, a park or an ack at once; a job's newest output line alone at
      // most every 6 s.
      let runsSig = '';
      let localStamp = 0;
      let orphansKey = '';
      let linesSig = '';
      let linesAt = 0;
      every(2000, () => {
        if (removed) return;
        const runs = memory.listRuns();
        const sig = JSON.stringify([runs.map((r) => [r.id, r.status, r.account]), parkedJobs().map((j) => [j.id, j.account, j.wakeAt]), jobs.ackStamp(), localStamp]);
        const lines = JSON.stringify(runs.map((r) => [r.id, r.lastLine]));
        const now = Date.now();
        if (sig !== runsSig) shell.onRuns?.(runs); // the menu-bar count includes jobs handed to workers, not only takeovers
        if (sig === runsSig && (lines === linesSig || now - linesAt < 6000)) return;
        runsSig = sig;
        linesSig = lines;
        linesAt = now;
        broadcast('runs', () => ({ runs: runsView(), recent: recentRuns(), accounts: publicAccounts() }));
      });

      // LOCAL_HEAVY_COMPUTE: one shared sampler for every job (core/localcompute.js), here in the tray app so it runs
      // while the panel is hidden. RELAY_LOCAL_COMPUTE=off turns it off (macOS and Linux only: it reads `ps`).
      if (process.platform !== 'win32' && process.env.RELAY_LOCAL_COMPUTE !== 'off') {
        const sampler = localcompute.createSampler();
        every(localcompute.INTERVAL_MS, () => {
          if (removed) return;
          sampler.sample().then((r) => {
            // a flag raised or processes left behind changed: the panel shows it at its next runs event
            if (r && r.jobs && Object.values(r.jobs).some((x) => x.raised)) localStamp++;
            if (r && r.jobs) { const key = JSON.stringify(Object.entries(r.jobs).map(([id, x]) => [id, x.orphans])); if (key !== orphansKey) { orphansKey = key; localStamp++; } }
          }).catch(() => {});
        });
      }

      // Quitting: every timer stops, open event streams end and the port closes, so nothing keeps the app alive.
      const close = () => {
        codexLogin.close();
        if (!removed && !closed) scheduler.kick({ leaving: true });
        closed = true;
        for (const t of timers) { clearTimeout(t); clearInterval(t); }
        timers.clear();
        for (const c of clients) { try { c.end(); } catch { /* gone */ } }
        clients.clear();
        try { server.close(); server.closeAllConnections?.(); } catch { /* already closed */ }
      };
      resolve({ url: `${origin}/?t=${uiToken}`, origin, takeovers, refreshUsage, close, timerCount: () => timers.size, clientCount: () => clients.size });
    });
  });
}

module.exports = { createServer };
