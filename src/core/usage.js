'use strict';
// Per-account plan usage, read from Claude Code itself: `claude -p /usage` prints the same
// "Current session / Current week" numbers as the in-app /usage panel. No tokens are touched.
// (Needs a recent Claude Code; older builds answer "Unknown skill: usage".)

const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('./store');
const fslock = require('./fslock');
const { spawnClaude, accountEnv } = require('./claude');
const { looksLikeAuthError } = require('./parse');
const { backendFor } = require('./backends');

const cacheFile = () => path.join(store.home(), 'usage.json');
const readerFile = () => path.join(store.home(), 'usage-reader');
const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
const ALL_MODELS = /^Current week\s*\(\s*all\s+models\s*\)$/i;
const MINUTE = 60_000;
const RESET_MARGIN_MS = 30_000;

function refreshInterval(watching) {
  const strained = os.loadavg()[0] > os.cpus().length;
  return (watching ? 5 : 15) * MINUTE * (strained ? 2 : 1);
}

function readCache() {
  try {
    const cache = fslock.readJson(cacheFile(), {});
    // Older parsers sometimes stored a model's week in place of the account total.
    // Treat the whole reading as missing, including for stale() and failed refreshes.
    // Codex reports an unqualified "Current week".
    for (const [name, entry] of Object.entries(cache)) {
      const label = entry?.data?.week?.label;
      if (/^Current week\s*\(/i.test(label) && !ALL_MODELS.test(label)) delete cache[name];
    }
    return cache;
  } catch { return {}; }
}
// Every window's Relay process and the app refresh this cache: change one account's entry under a cross-process
// lock (re-reading inside it) so nobody drops another's reading, and never fail a job over a cache write.
function updateCache(name, fn) {
  try {
    return fslock.withFileLock(cacheFile(), () => {
      const c = readCache();
      c[name] = fn(c[name]);
      fslock.writeJson(cacheFile(), c, { space: 0 });
      return c[name];
    });
  } catch {
    return fn(readCache()[name]);
  }
}

// ---- turning "resets Oct 8, 5pm (Pacific/Guadalcanal)" into an instant ----
function wallClockIn(ms, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(new Date(ms));
  const g = (t) => Number(parts.find((p) => p.type === t).value);
  return { y: g('year'), mo: g('month') - 1, d: g('day'), h: g('hour'), mi: g('minute'), s: g('second') };
}
function zonedToEpochMs(y, mo, d, h, mi, tz) {
  const wall = Date.UTC(y, mo, d, h, mi);
  let t = wall;
  for (let i = 0; i < 3; i++) {
    const w = wallClockIn(t, tz);
    t += wall - Date.UTC(w.y, w.mo, w.d, w.h, w.mi, 0); // move by the difference between wanted and actual wall time
  }
  return t;
}
function parseResetText(text, nowMs = Date.now()) {
  const tzm = /\(([A-Za-z_+\-]+(?:\/[A-Za-z_+\-]+)*)\)/.exec(text);
  let tz = tzm ? tzm[1] : Intl.DateTimeFormat().resolvedOptions().timeZone;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { tz = Intl.DateTimeFormat().resolvedOptions().timeZone; }
  const m = /(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m/i.exec(text);
  if (!m) return null;
  const [, mon, day, hh, mm, ap] = m;
  const hour = (Number(hh) % 12) + (ap.toLowerCase() === 'p' ? 12 : 0);
  const min = Number(mm || 0);
  const now = wallClockIn(nowMs, tz);
  const monthIdx = mon ? MONTHS.indexOf(mon.toLowerCase()) : -1;
  let ms;
  if (monthIdx >= 0) {
    ms = zonedToEpochMs(now.y, monthIdx, Number(day), hour, min, tz);
    if (ms < nowMs - 2 * 86400000) ms = zonedToEpochMs(now.y + 1, monthIdx, Number(day), hour, min, tz);
  } else {
    ms = zonedToEpochMs(now.y, now.mo, now.d, hour, min, tz);
    if (ms <= nowMs) ms = zonedToEpochMs(now.y, now.mo, now.d + 1, hour, min, tz);
  }
  return ms / 1000;
}

function minutes(text) {
  const m = /^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?$/i.exec(text);
  return m && (m[1] || m[2]) ? Number(m[1] || 0) * 60 + Number(m[2] || 0) : null;
}

function parseUsage(text, nowMs = Date.now()) {
  const rows = [];
  for (const line of String(text).split('\n')) {
    const m = /^\s*(Current [^:]+?):\s*(\d+(?:\.\d+)?)%\s*used\s*(?:[·•\-–](.*))?$/i.exec(line.trimEnd());
    if (!m) continue;
    const row = { label: m[1].trim(), pct: Number(m[2]), resetsAt: null, resetsText: '' };
    // The CLI can insert elapsed time and other details before the optional reset.
    for (const part of (m[3] || '').split(/[·•]|[\-–](?=\s*resets\b)/i)) {
      const detail = part.trim();
      const reset = /^resets\s+(.+)$/i.exec(detail);
      const day = /^day\s+(\d+)\s+of\s+(\d+)$/i.exec(detail);
      if (reset) {
        row.resetsText = reset[1];
        row.resetsAt = parseResetText(reset[1], nowMs);
      } else if (day) {
        row.day = Number(day[1]);
        row.windowDays = Number(day[2]);
      } else {
        const times = detail.split(/\s+of\s+/i);
        if (times.length !== 2) continue;
        const [elapsedMin, windowMin] = times.map(minutes);
        if (elapsedMin != null && windowMin > 0) Object.assign(row, { elapsedMin, windowMin });
      }
    }
    rows.push(row);
  }
  if (!rows.length) return null;
  const session = rows.find((r) => /^Current session\b/i.test(r.label)) || null;
  const week = rows.find((r) => ALL_MODELS.test(r.label)) || null;
  return { session, week, others: rows.filter((r) => r !== session && r !== week) };
}

// A reading starts a whole Claude Code; on a computer that is very busy (several workers, a build, a VM) that can take
// minutes. It gets 3 minutes, and a reading cut short says so instead of "unreadable output". --strict-mcp-config:
// /usage needs no MCP servers, so none are started (fewer processes on a busy machine).
const USAGE_TIMEOUT_MS = () => Number(process.env.RELAY_USAGE_TIMEOUT_MS || 180000);
function fetchUsage(acct, timeoutMs = USAGE_TIMEOUT_MS()) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    let timedOut = false;
    let error;
    try {
      child = spawnClaude(['-p', '/usage', '--output-format', 'json', '--no-session-persistence', '--strict-mcp-config'], {
        // RELAY_TAKEOVER marks this as Relay's own run, so the SessionStart hook does not report it as a user session
        cwd: os.tmpdir(), env: accountEnv(acct, { RELAY_TAKEOVER: 'usage' }), stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch (e) {
      return resolve({ error: e.message });
    }
    const stop = () => child.kill('SIGKILL');
    process.once('exit', stop);
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.on('error', (e) => { error = e.message; });
    child.on('close', () => {
      process.removeListener('exit', stop);
      clearTimeout(timer);
      if (error) return resolve({ error });
      if (timedOut) return resolve({ error: `timed out after ${Math.round(timeoutMs / 1000)} s: the computer is very busy`, timedOut: true });
      try {
        const text = String(JSON.parse(out).result || '');
        const data = parseUsage(text);
        resolve(data ? { data } : { error: text.slice(0, 160) || 'no usage data', authFailed: looksLikeAuthError(text) });
      } catch {
        resolve({ error: 'unreadable output' });
      }
    });
  });
}

// Only the two account-wide windows count. If both are exhausted the later reset wins.
function usageLimit(data) {
  let until = 0;
  let reason = '';
  for (const [r, row] of [['five_hour', data?.session], ['seven_day', data?.week]]) {
    if (row?.pct >= 99 && row.resetsAt > until) { until = row.resetsAt; reason = r; }
  }
  return { until, reason };
}

// What the official numbers say wins over whatever we inferred earlier (a simulated event, a stale reset).
function applyTruth(acct, data) {
  const now = store.nowSec();
  const { until, reason } = usageLimit(data);
  if (until > now) store.markLimited(acct.name, until, reason, acct);
  else if (acct.blockedUntil > now) {
    // A partial reading (e.g. model weeks only) cannot disprove an existing limit.
    const available = (row) => row && row.pct < 99;
    const clear = acct.blockedReason === 'five_hour' ? available(data.session)
      : acct.blockedReason === 'seven_day' ? available(data.week)
      : acct.blockedReason === 'rate' && (available(data.session) || available(data.week));
    if (clear) store.markLimited(acct.name, 0, '', acct);
  }
}

// A "sign in needed" flag must mean the login is really gone, not that one reply looked like an error: it takes
// two auth-looking failures in a row to set it, and any successful reading clears it (`recheck` lets a flagged
// account be tried again, which is how a login that still works comes back by itself after a restart).
const AUTH_STRIKES = 2;

// `at` includes failed attempts, so a timeout cannot start a retry loop. Check both the cache and
// limits reported directly by jobs, which may be newer than the last successful reading.
function due(acct, entry, { maxAgeMs = 0, recheck = false, force = recheck } = {}) {
  if (!acct || acct.duplicateOf || (acct.needsLogin && !recheck)) return false;
  if (force) return true;
  const now = Date.now();
  const age = entry?.at == null ? Infinity : now - entry.at;
  if (age < Math.max(MINUTE, maxAgeMs)) return false;
  const reset = Math.max(acct.blockedUntil || 0, usageLimit(entry?.data).until);
  if (!reset || now >= reset * 1000 + RESET_MARGIN_MS) return true;
  return age >= 60 * MINUTE && now - (acct.blockedAt || 0) >= 60 * MINUTE;
}

// Tool calls and job runners exit as soon as they report their result. Hand off to a long-lived
// Relay process instead of leaving a /usage child behind. The next attempt replaces the entry,
// clearing the request whether it succeeds or fails. Never change the dates used by the panel.
function requestAfterJob(name) {
  const acct = store.get(name);
  if (!acct || acct.blockedUntil > store.nowSec()) return;
  const entry = readCache()[name];
  if (entry?.requestedAt || !due(acct, entry)) return;
  updateCache(name, prev => due(acct, prev) && !prev?.requestedAt ? { ...prev, requestedAt: Date.now() } : prev);
}

function requested(minWaitMs = 0) {
  const before = Date.now() - minWaitMs;
  const cache = readCache();
  const pending = Object.keys(cache).filter(name => cache[name]?.requestedAt <= before && !isBusy(name));
  if (!pending.length) return [];
  // The leader's fallback needn't join a tray round that's still making progress.
  if (minWaitMs && readerActive(readerFile())) return [];
  return store.load().filter(a => pending.includes(a.name) && due(a, cache[a.name])).map(a => a.name);
}

function readerActive(file) {
  const owner = fslock.readJson(file, null);
  // A crashed owner's pid can be reused; no reading holds the slot longer than its timeout.
  return !!owner?.pid && fslock.alive(owner.pid) && !(Date.now() - (owner.at || 0) > 10 * MINUTE);
}

// The tray and the windows' tool processes share a single reader. Hold the synchronous lock only
// to claim the slot, never across the CLI call. A crashed owner leaves the slot free to reclaim.
async function withReader(fn) {
  const file = readerFile();
  const claim = () => fslock.withFileLock(file, () => {
    if (readerActive(file)) return false;
    fslock.writeJson(file, { pid: process.pid, at: Date.now() });
    return true;
  });
  while (readerActive(file) || !claim()) await new Promise(resolve => setTimeout(resolve, 500));
  try { return await fn(); }
  finally { fslock.retrying(() => fs.rmSync(file, { force: true })); }
}

// Coalesce requests even while queued. A button press or first sign-in goes ahead of background
// work, without interrupting the reader already running.
const inflight = new Map();
const isBusy = (name) => inflight.has(name);
async function drain() {
  while (inflight.size) {
    let next = inflight.values().next().value;
    try {
      const entry = await withReader(() => {
        // A button press may have arrived while waiting for another process.
        next = [...inflight.values()].find(r => r.force) || next;
        return readOne(next);
      });
      next.resolve(entry);
    } catch (err) { next.reject(err); }
    finally { inflight.delete(next.name); }
  }
}

function refresh(name, { maxAgeMs = 0, recheck = false, force = recheck } = {}) {
  const queued = inflight.get(name);
  if (queued) {
    queued.force ||= force;
    queued.recheck ||= recheck;
    queued.maxAgeMs = Math.min(queued.maxAgeMs, maxAgeMs);
    return queued.promise;
  }
  const request = { name, maxAgeMs, recheck, force, queuedAt: Date.now(), ...Promise.withResolvers() };
  inflight.set(name, request);
  if (inflight.size === 1) drain();
  return request.promise;
}

async function readOne(request) {
  const { name, recheck } = request;
  // Re-read at the front of the queue. Another window may have finished this account meanwhile.
  const acct = store.get(name);
  const entry = readCache()[name];
  if (!due(acct, entry, request) || entry?.at > request.queuedAt) return entry || null;
  let backend;
  try { backend = backendFor(acct); } catch (e) { // a provider this version of Relay cannot run: nothing to read
    return updateCache(name, (prev) => ({ at: Date.now(), okAt: prev?.okAt || null, error: e.message, data: prev?.data || null }));
  }
  const res = await backend.readUsage(acct);
  if (res.data) {
    applyTruth(acct, res.data);
    if (acct.needsLogin || acct.authFails) store.update(name, { needsLogin: false, authFails: 0 }, { source: recheck ? 'recheck' : 'usage' });
    return updateCache(name, () => ({ at: Date.now(), okAt: Date.now(), data: res.data }));
  }
  // No numbers came back. A folder whose login Claude Code cannot read answers /usage with a cost summary instead of an
  // error, which no text check recognises: ask Claude Code itself whether the folder has a login. On macOS that answer
  // can be "no" for one moment and "yes" the next (the Keychain may refuse a read, e.g. while it asks you to allow
  // access), so it counts as one strike like any other auth failure; "sign in needed" takes AUTH_STRIKES in a row.
  let signedOut = false;
  if (!res.authFailed && !res.timedOut) { // a reading cut short says nothing about the login
    const info = await backend.loginStatus(acct);
    signedOut = info.loggedIn === false && !info.error;
  }
  if (signedOut || res.authFailed) {
    const fails = (acct.authFails || 0) + 1;
    if (fails >= AUTH_STRIKES && !acct.needsLogin) store.markNeedsLogin(name, { source: recheck ? 'recheck' : 'usage', error: signedOut ? 'signed out' : res.error });
    store.update(name, { authFails: fails });
  }
  // `at` is when Relay last tried, `okAt` when a reading last worked: the panel dates the numbers by okAt.
  return updateCache(name, (prev) => ({ at: Date.now(), okAt: prev?.okAt || null, error: signedOut ? 'signed out' : res.error, data: prev?.data || null }));
}

function stale(maxAgeMs = 0, names = null, opts = {}) {
  const cache = readCache();
  const policy = { ...opts, maxAgeMs };
  return store.load()
    .filter(a => (!names || names.includes(a.name)) && due(a, cache[a.name], policy))
    .map((a) => a.name);
}

async function refreshAll({ maxAgeMs = 0 } = {}) {
  await Promise.all(stale(maxAgeMs).map((n) => refresh(n, { maxAgeMs })));
  return readCache();
}

// One line for `relay list` and relay_status: the numbers, or why there are none. A reading that failed never looks
// like 0%: with no numbers it says "usage unknown (<reason>)", and older numbers shown after a failed try say so.
// with the date: "resets Wed 03:46 PM" next to "the week began Wed 03:46 PM" would read as the same day
const whenDefault = (sec) => new Date(sec * 1000).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const ago = (ms) => (ms < 90e3 ? `${Math.max(1, Math.round(ms / 1000))} s` : ms < 90 * 60e3 ? `${Math.round(ms / 60e3)} min` : ms < 48 * 3600e3 ? `${Math.round(ms / 3600e3)} h` : `${Math.round(ms / 86400e3)} days`);
function describe(entry, { provider = 'claude', when = whenDefault, now = Date.now() } = {}) {
  const reason = (e) => String(e || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (!entry) return 'usage unknown (not read yet)';
  const d = entry.data;
  if (!d || !(d.session || d.week)) return `usage unknown (${reason(entry.error) || 'no numbers in the last reading'})`;
  const rows = [
    d.session ? `${provider === 'codex' ? 'session' : '5h'} window ${d.session.pct}% used` : '',
    d.week ? `week ${d.week.pct}% used${d.week.resetsAt ? `, resets ${when(d.week.resetsAt)}` : ''}` : '',
    ...(d.others || []).map(r => {
      const model = /^Current week\s*\((.+)\)$/i.exec(r.label);
      return model && r.pct > 0 ? `${model[1]} week ${r.pct}% used` : '';
    }),
  ].filter(Boolean).join(', ');
  if (!(entry.error && (entry.at || 0) > (entry.okAt || 0))) return rows;
  return `${rows}; last reading failed (${reason(entry.error)}), numbers from ${entry.okAt ? `${ago(now - entry.okAt)} ago` : 'an older reading'}`;
}
// When the current weekly window began (ms), from its reset time and length; null when unknown.
function weekStartMs(entry) {
  const w = entry?.data?.week;
  if (!w || !Number(w.resetsAt)) return null;
  const minutes = Number(w.windowMins) || (Number(w.windowDays) || 7) * 24 * 60;
  return (Number(w.resetsAt) - minutes * 60) * 1000;
}
// Per account, the tokens its runs reported (tokens.jsonl) since its weekly window began and over the last 7 days:
// "tokens since the week began Wed 03:42 PM: 5.6M tokens in 3 runs; last 7 days: 186M tokens in 124 runs".
function tokenLines(accounts, cache = readCache(), { when = whenDefault, now = Date.now() } = {}) {
  const tokens = require('./tokens');
  const since = {};
  for (const a of accounts) { const s = weekStartMs(cache[a.name]); if (s != null && s <= now) since[a.name] = s; }
  const aliases = store.usageAliases(accounts);
  const win = tokens.byAccount({ since, now, aliases });
  const week = tokens.byAccount({ now, aliases });
  const out = new Map();
  for (const a of accounts) {
    const last7 = `last 7 days: ${tokens.runsLine(week[a.name])}`;
    out.set(a.name, since[a.name] != null ? `tokens since the week began ${when(since[a.name] / 1000)}: ${tokens.runsLine(win[a.name])}; ${last7}` : `tokens ${last7}`);
  }
  return out;
}

module.exports = { parseUsage, parseResetText, fetchUsage, refresh, refreshAll, refreshInterval, requestAfterJob, requested, readCache, isBusy, stale, describe, weekStartMs, tokenLines };
