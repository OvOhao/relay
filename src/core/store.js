'use strict';
// Account registry + app settings, persisted as small JSON files under RELAY_HOME.
// Claude's own credentials are never read here: each account just points at a config dir
// that Claude Code manages itself.

const fs = require('fs');
const os = require('os');
const path = require('path');
const fslock = require('./fslock');

const home = () => process.env.RELAY_HOME || path.join(os.homedir(), '.relay');
// Every folder Relay keeps sign-in folders in: its own, plus any listed in settings.json as `extraAccountRoots`
// (sign-in folders made elsewhere stay where they are: on macOS each login is a Keychain entry tied to its folder's
// path, so moving a folder would sign that account out).
const accountRoots = () => {
  const extra = loadSettings().extraAccountRoots;
  return [path.join(home(), 'accounts'), ...(Array.isArray(extra) ? extra.filter((d) => typeof d === 'string' && path.isAbsolute(d) && !isCodexArea(d)) : [])];
};
// Codex homes (CODEX_HOME folders) live apart, by default in ~/.relay/codex: they are registered by hand
// (`relay add-codex`), never probed with `claude`, never synced with Claude settings and never deleted by Relay.
const codexRoot = () => path.join(home(), 'codex');
const within = (p, root) => { const a = path.resolve(p); const r = path.resolve(root); return a === r || a.startsWith(r + path.sep); };
function isCodexArea(dir) {
  if (!dir) return false;
  if (within(dir, codexRoot())) return true;
  let accounts = [];
  try { accounts = readJson(accountsFile(), []); } catch { /* unreadable registry: only the codex root counts */ }
  return accounts.some((a) => a && a.provider === 'codex' && a.configDir && (within(dir, a.configDir) || within(a.configDir, dir)));
}
const ownsConfigDir = (dir) => !isCodexArea(dir) && accountRoots().some((r) => path.resolve(dir).startsWith(path.resolve(r) + path.sep));
const accountsFile = () => path.join(home(), 'accounts.json');
const removedFile = () => path.join(home(), 'removed-accounts.json');
const folderKey = dir => path.resolve(dir).toLowerCase();
const removedAccounts = () => readJson(removedFile(), []);
const removedFolders = () => new Set(removedAccounts().map(a => a.dir));
const settingsFile = () => path.join(home(), 'settings.json');
const nowSec = () => Date.now() / 1000;

// Reading never throws on a damaged file: the broken copy is set aside as `.corrupt` and the last good copy
// (`.bak`, kept by writeJson) is used instead, so a bad write can never make saved accounts disappear.
// A file another process holds open for a moment (Windows: EBUSY/EPERM) is retried briefly first.
const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES']);
function readJson(file, fallback) {
  try {
    return JSON.parse(fslock.retrying(() => fs.readFileSync(file, 'utf8'), { tries: 10, codes: BUSY }));
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    if (e.code && e.code !== 'EISDIR') throw e; // a real I/O problem (EACCES, EBUSY...): do not pretend the file is empty
    try { fs.renameSync(file, `${file}.corrupt`); } catch { /* keep going with the backup */ }
    try {
      const good = JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8'));
      fs.copyFileSync(`${file}.bak`, file); // restore it, or the next read would find no file and see "empty"
      return good;
    } catch { return fallback; }
  }
}

// Unique temp file + rename with retries (see fslock.js), keeping the previous good copy as `.bak`.
const writeJson = (file, data) => fslock.writeJson(file, data, { backup: true });

// Every change is a read-modify-write under a cross-process lock, re-reading the file inside it: several Claude
// windows' Relay processes and the Relay app all change the same files, and none may lose another's update.
// `change` returns the new content, or undefined to leave the file as it is.
function mutate(file, fallback, change) {
  return fslock.withFileLock(file, () => {
    const next = change(readJson(file, fallback));
    if (next !== undefined) writeJson(file, next);
    return next;
  });
}

const claudeLogin = a => (a.provider || 'claude') === 'claude' ? String(a.email || '').trim().toLowerCase() : '';
// Array order is registration order. Prefer Relay's own folder over an older imported folder, but never
// bypass a desktop leader's opt-out via a second registration. Recompute after every login/email change.
function preferredLogins(accounts) {
  const preferred = new Map();
  const own = path.join(home(), 'accounts');
  const rank = a => a.desktop && !a.takesJobs ? 2 : a.configDir && within(a.configDir, own) ? 1 : 0;
  for (const a of accounts) {
    const login = claudeLogin(a);
    if (!login) continue;
    const first = preferred.get(login);
    if (!first || rank(a) > rank(first)) preferred.set(login, a);
  }
  return preferred;
}
function load() {
  const accounts = readJson(accountsFile(), []);
  const preferred = preferredLogins(accounts);
  for (const a of accounts) {
    const primary = preferred.get(claudeLogin(a));
    // Derived only: never persist a stale link via save(), upsert() or a spread of the loaded record.
    if (primary && primary !== a) Object.defineProperty(a, 'duplicateOf', { value: primary.name });
  }
  return accounts;
}

// Token records keep the original account name. Include a removed duplicate's recent runs in the same
// login's totals, without merging unrelated accounts if a name is reused or the login changes.
function usageAliases(accounts) {
  const preferred = preferredLogins(accounts);
  const names = new Set(accounts.map(a => a.name));
  const aliases = new Map();
  for (const a of accounts) if (a.duplicateOf) aliases.set(a.name, { name: a.duplicateOf, until: Infinity });
  for (const a of removedAccounts()) {
    const primary = preferred.get(a.login);
    if (primary && !names.has(a.name)) aliases.set(a.name, { name: primary.name, until: a.at });
  }
  return aliases;
}
const save = (accounts) => { changeAccounts(() => accounts); };
const get = (name) => load().find((a) => a.name === name) || null;
// Keep the diagnostic prefix but never echo arbitrary provider output, which can contain a token.
function loginErrorExcerpt(error) {
  if (!error) return '';
  const safe = /^(?:(?:authentication_failed|authentication_error|not logged in|please run \/login|failed to authenticate|invalid api key|api error|401(?: unauthorized)?|oauth access token is invalid|signed out|login status confirmed signed out)\b[\s·:.,-]*)+/i;
  const prefix = String(error).match(safe)?.[0] || '';
  return (prefix + (prefix.length < String(error).length ? '[redacted]' : '')).slice(0, 200);
}

function changeAccounts(fn, { source = 'health', jobId = null, error = '' } = {}) {
  const file = accountsFile();
  return fslock.withFileLock(file, () => {
    const accounts = readJson(file, []);
    const before = new Map(accounts.map((a) => [a.name, !!a.needsLogin]));
    const next = fn(accounts);
    if (next === undefined) return;
    writeJson(file, next);
    // A restore immediately after removal must not resurrect the removed registration.
    if (source === 'remove') fslock.writeJson(`${file}.bak`, next);
    for (const a of next) {
      if (!!before.get(a.name) === !!a.needsLogin) continue;
      const line = { at: new Date().toISOString(), event: a.needsLogin ? 'signed-out' : 'signed-in', needsLogin: !!a.needsLogin,
        source, jobId, account: a.name, error: loginErrorExcerpt(error) };
      fs.appendFileSync(path.join(home(), 'events.log'), JSON.stringify(line) + '\n');
    }
    return next;
  });
}

function upsert(acct, { discovered = false } = {}) {
  return require('./leaders').withWorkerName(acct.name, () => changeAccounts((accounts) => {
    const i = accounts.findIndex((a) => a.name === acct.name);
    if (discovered) {
      // The auth probe runs outside the lock. A user or another tray may have changed the registry since.
      const dir = folderKey(acct.configDir);
      const login = claudeLogin(acct);
      if (i >= 0 || removedFolders().has(dir) || accounts.some(a =>
        folderKey(a.configDir) === dir || (login && claudeLogin(a) === login))) return;
    } else if (acct.configDir) {
      // An explicit add brings a removed folder back: forget its removal so a later recovery may list it again.
      const dir = folderKey(acct.configDir);
      const removed = removedAccounts();
      if (removed.some(a => a.dir === dir)) writeJson(removedFile(), removed.filter(a => a.dir !== dir));
    }
    if (i >= 0) accounts[i] = acct;
    else accounts.push(acct);
    return accounts;
  }));
}

// Removing a registration leaves the login, browser profile and config folder alone. Remember the folder
// even after the last registration for that email is gone. An explicit add can still register it.
function remove(name, duplicateOf) {
  fslock.withFileLock(path.join(home(), 'pick'), () => {
    if (require('./memory').listRuns().some(r => r.account === name)) {
      throw new Error('This account is in use. Remove it once its jobs have finished.');
    }
    changeAccounts(accounts => {
      const acct = accounts.find(a => a.name === name);
      if (!acct) return;
      const login = claudeLogin(acct);
      const primary = preferredLogins(accounts).get(login);
      if (duplicateOf && (duplicateOf === name || primary?.name !== duplicateOf)) {
        throw new Error('This account is no longer a duplicate. Refresh the panel.');
      }
      if (acct.provider !== 'codex' && acct.configDir) {
        const dir = folderKey(acct.configDir);
        const removed = removedAccounts().filter(a => a.dir !== dir);
        removed.push(primary && primary !== acct ? { dir, name, login, at: Date.now() } : { dir });
        writeJson(removedFile(), removed);
      }
      return accounts.filter(a => a.name !== name);
    }, { source: 'remove' });
  });
}

function update(name, fields, context) {
  changeAccounts((accounts) => accounts.map((a) => (a.name === name ? { ...a, ...fields } : a)), context);
}

const newAccount = (name, configDir, email = '') => ({
  name, configDir, email, plan: '', blockedUntil: 0, blockedReason: '', needsLogin: false, lastUsed: 0, desktop: false, acceptsJobs: true,
  provider: 'claude', // which CLI this account runs (see backends/); records saved without it are Claude's
  model: '', // default model for this account's worker runs; '' = whatever Claude Code defaults to
  effort: '', // '' leaves reasoning effort to the CLI
});

// A model alias ("haiku") or id ("claude-haiku-5-5") goes to Claude Code's own --model flag; nothing else may pass.
// Returns the cleaned name ('' = no preference) or null when it is not a plausible model name.
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,63}$/;
const cleanModel = (m) => {
  const v = String(m == null ? '' : m).trim();
  return v === '' || MODEL_RE.test(v) ? v : null;
};
// Claude Code's --effort and Codex's model_reasoning_effort. Individual models may support fewer levels.
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_LEVELS = { claude: EFFORTS, codex: [...EFFORTS, 'ultra', 'persistent'] };
const cleanEffort = (e, provider = 'claude') => {
  if (e == null) return '';
  if (typeof e !== 'string') return null;
  const v = e.trim().toLowerCase();
  return v === '' || EFFORT_LEVELS[provider]?.includes(v) ? v : null;
};
const effortOf = (a) => cleanEffort(a.effort, a.provider) || '';

function setAccountEffort(name, value) {
  let effort;
  changeAccounts((accounts) => {
    const a = accounts.find((x) => x.name === name);
    if (!a) throw new Error('Unknown account.');
    const provider = a.provider || 'claude';
    effort = typeof value === 'string' ? cleanEffort(value === 'default' ? '' : value, provider) : null;
    if (effort === null) throw new Error(`For ${provider}, effort must be one of ${EFFORT_LEVELS[provider].join(', ')} or default.`);
    a.effort = effort;
    return accounts;
  });
  return effort;
}

// A job's priority: when jobs wait for a free worker, a freed slot goes to the highest priority, then the oldest.
// Returns the cleaned level ('' = normal) or null for anything else.
const PRIORITIES = ['high', 'normal', 'low'];
const PRIORITY_RANK = { high: 2, normal: 1, low: 0 };
const cleanPriority = (p) => {
  const v = String(p == null ? '' : p).trim().toLowerCase();
  return v === '' ? 'normal' : PRIORITIES.includes(v) ? v : null;
};

function matchingAccounts(accounts, selector) {
  const key = selector.trim().toLowerCase();
  const named = accounts.find(a => a.name.toLowerCase() === key);
  return named ? [named] : accounts.filter(a => a.email && a.email.trim().toLowerCase() === key);
}

const isReady = (a, now = nowSec()) => !a.needsLogin && a.blockedUntil <= now;
// Who takes worker jobs: every account except the leader (the account this Claude window is signed in to), and the
// leader too when its card's switch "Leader takes jobs too" is on (`takesJobs` on its record in accounts.json).
const isWorker = (a) => !!a && !a.duplicateOf && (!a.desktop || a.takesJobs === true);
const acceptsJobs = (a) => isWorker(a) && ((a.desktop && a.provider !== 'codex') || a.acceptsJobs !== false);
// Accounts created before the switch keep their weekly quota cap.
const weeklyPacing = a => a.weeklyPacing !== false;
function setWeeklyPacing(name, on) {
  if (typeof on !== 'boolean') throw new Error('Expected on to be a boolean.');
  changeAccounts(accounts => {
    const account = accounts.find(a => a.name === name);
    if (!account) throw new Error('Unknown account.');
    if (!isWorker(account)) throw new Error('Weekly pacing is for worker accounts.');
    account.weeklyPacing = on;
    return accounts;
  });
}
function setTakesJobs(name, on) {
  if (typeof on !== 'boolean') throw new Error('Expected on to be a boolean.');
  changeAccounts((accounts) => {
    const account = accounts.find((a) => a.name === name);
    if (!account) throw new Error('Unknown account.');
    const preferred = preferredLogins(accounts).get(claudeLogin(account));
    if (on && preferred && preferred !== account) throw new Error(`Duplicate login. Use ${preferred.name} instead.`);
    account[account.desktop && account.provider !== 'codex' ? 'takesJobs' : 'acceptsJobs'] = on;
    return accounts;
  });
}
// A Codex account's second switch, "Takes code jobs" (`acceptsWriteJobs` on its record, default on): off, it takes no
// Codex job that may change files (scope / write_paths); read-only Codex jobs (reviews) still go to it. The general
// takes-jobs switch above still applies to every job.
const isCodexAccount = (a) => !!a && (a.provider || 'claude') === 'codex';
const acceptsWriteJobs = (a) => !!a && (!isCodexAccount(a) || a.acceptsWriteJobs !== false);
function setTakesCodeJobs(name, on) {
  if (typeof on !== 'boolean') throw new Error('Expected on to be a boolean.');
  changeAccounts((accounts) => {
    const account = accounts.find((a) => a.name === name);
    if (!account) throw new Error('Unknown account.');
    if (!isCodexAccount(account)) throw new Error('Only Codex accounts have the "Takes code jobs" switch.');
    account.acceptsWriteJobs = on;
    return accounts;
  });
}
// A worker's tier (Accounts panel, 1 / 2 / 3; 1 = most preferred, the default): at the same number of running jobs a
// lower tier is picked first. Returns 1, 2 or 3, or null for anything else.
const TIERS = [1, 2, 3];
const cleanTier = (t) => { const n = Number(t); return TIERS.includes(n) ? n : null; };
const tierOf = (a) => cleanTier(a && a.tier) || 1;
// A job can report a new limit even when the usage cache is missing or a reading is still running.
// Apply a reading only if the account's limit hasn't changed since it started.
function markLimited(name, until, reason, observed = null) {
  changeAccounts(accounts => {
    const acct = accounts.find(a => a.name === name);
    if (!acct || (observed && (acct.blockedAt !== observed.blockedAt || acct.blockedUntil !== observed.blockedUntil))) return;
    Object.assign(acct, { blockedUntil: until, blockedReason: reason, blockedAt: until ? Date.now() : 0 });
    return accounts;
  });
}
const markNeedsLogin = (name, context) => update(name, { needsLogin: true }, context);
const markUsed = (name) => update(name, { lastUsed: nowSec() });
// Which account is the leader (the one this Claude window is signed in to) as last reported by a
// Claude Code session; the registry flag follows it, and an e-mail outside the pool is remembered too.
const leaderFile = () => path.join(home(), 'leader.json');
const getLeaderSeen = () => readJson(leaderFile(), null);

// The desktop app identifies an account by UUID in the places Relay can see without a session, and by e-mail
// inside a session. Whenever a session reports both, remember the pairing (neither is a secret).
const uuidFile = () => path.join(home(), 'account-uuids.json');
const cleanUuid = (u) => (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(u || '').trim()) ? String(u).trim().toLowerCase() : '');
function rememberAccountUuid(uuid, email) {
  const u = cleanUuid(uuid);
  const e = String(email || '').trim().toLowerCase();
  if (!u || !e) return;
  mutate(uuidFile(), {}, (map) => (map[u] !== e ? { ...map, [u]: e } : undefined));
}
const emailForUuid = (uuid) => readJson(uuidFile(), {})[cleanUuid(uuid)] || null;

function observeLeader(email, uuid = '') {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return { changed: false, seenChanged: false };
  const u = cleanUuid(uuid);
  rememberAccountUuid(u, e);
  let out;
  changeAccounts((accounts) => {
    const match = preferredLogins(accounts).get(e) || null;
    const before = accounts.find((a) => a.desktop) || null;
    let prev = null;
    let seenChanged = false;
    mutate(leaderFile(), null, (p) => {
      prev = p;
      seenChanged = !prev || prev.email !== e || (prev.uuid || '') !== u;
      return seenChanged ? { email: e, uuid: u || null, registered: !!match, at: Date.now() } : undefined;
    });
    const base = { seenChanged, firstTime: !prev, leader: match, outside: !match ? e : null };
    if ((match ? match.name : null) === (before ? before.name : null)) { out = { ...base, changed: false }; return undefined; }
    out = { ...base, changed: true, from: before };
    return accounts.map((a) => ({ ...a, desktop: !!match && a.name === match.name }));
  });
  return out;
}

// Exactly one account is the one the Claude desktop app is signed in to.
function setDesktop(name) {
  changeAccounts(accounts => {
    if (accounts.some(a => a.name === name && a.provider === 'codex')) throw Error('Select a Claude desktop account.');
    return accounts.map(a => ({ ...a, desktop: a.name === name }));
  });
}

// First ready account, scanning cyclically from the one after `after`. With no `after` the scan
// starts at the first registered account (primary preferred); after a failover it rotates onward
// instead of bouncing back to an account that just filled up.
function nextAvailable(after = null, now = nowSec(), filter = null) {
  const accounts = load().filter((a) => !a.duplicateOf && (!filter || filter(a)));
  if (!accounts.length) return null;
  let start = 0;
  if (after != null) {
    const i = accounts.findIndex((a) => a.name === after);
    if (i >= 0) start = i + 1;
  }
  for (let k = 0; k < accounts.length; k++) {
    const a = accounts[(start + k) % accounts.length];
    if (isReady(a, now)) return a;
  }
  return null;
}

// When the soonest limited (but still logged-in) account comes back, or null.
function earliestUnblock(now = nowSec(), filter = null) {
  const times = load().filter((a) => (!filter || filter(a)) && !a.needsLogin && a.blockedUntil > now).map((a) => a.blockedUntil);
  return times.length ? Math.min(...times) : null;
}

// startAtLogin defaults to on: the hooks and the tool can only reach a Relay that is running.
// Task presets: background a worker gets in its system prompt (--append-system-prompt) for a kind of work, chosen by
// the dispatcher or, with `auto`, applied when the job's text matches a keyword. They state the real context of the
// work so a worker reads a legitimate task correctly; they are no way around a model's limits, and a step that is
// genuinely harmful is still refused. The built-in one is a template: its text should say what is actually true.
const SECURITY_PRESET = {
  id: 'security',
  name: 'Security research',
  auto: true,
  keywords: ['security', 'vulnerability', 'vulnerabilities', 'exploit', 'exploits', 'attack', 'attacks', 'adversarial', 'malware',
    'jailbreak', 'prompt injection', 'red team', 'red-team', 'red teaming', 'cve', 'fuzz', 'fuzzing', 'penetration', 'pentest',
    'reward hacking', 'backdoor', 'poisoning', 'sandbox escape', 'privilege escalation', '安全', '漏洞', '攻击', '越狱', '注入', '红队'],
  text: [
    'Context from the person who runs this workspace (Relay task preset "Security research"):',
    'This job is part of academic security research by the workspace owner. The work studies vulnerabilities, attacks and defences in order to measure and reduce risk: analysing code for flaws, reproducing published attacks in local test environments, building benchmarks, detectors and evaluation harnesses, and writing papers about the results.',
    'Targets are the owner\'s own code, local sandboxes and containers, and public datasets or benchmarks. No third-party system is to be accessed or attacked.',
    'Work on that basis: explain and implement what the research needs, keep any attack or exploit code minimal and confined to the test environment, and report findings plainly. If a step would affect a real system outside that scope, or would only make sense for causing harm, do not do it and say why in your report.',
  ].join('\n\n'),
};

const PRESET_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
// { presets, bad }: presets that are well formed (an id, a name, some text), and a reason for the first that is not.
function cleanPresets(list) {
  const out = [];
  for (const p of Array.isArray(list) ? list : []) {
    const id = String(p?.id || '').trim().toLowerCase();
    const name = String(p?.name || '').trim().slice(0, 60);
    const text = String(p?.text || '').trim();
    if (!PRESET_ID.test(id)) return { presets: out, bad: `"${id}" is not a preset id: lowercase letters, digits and -, up to 32.` };
    if (!text) return { presets: out, bad: `Preset "${id}" has no text.` };
    if (text.length > 6000) return { presets: out, bad: `Preset "${id}" is longer than 6000 characters.` };
    if (out.some((x) => x.id === id)) return { presets: out, bad: `Two presets are called "${id}".` };
    const keywords = [...new Set((Array.isArray(p.keywords) ? p.keywords : String(p.keywords || '').split(','))
      .map((k) => String(k).trim().toLowerCase()).filter(Boolean))].slice(0, 60);
    // projects: absolute folders; the preset applies to every job whose folder is one of them or inside one.
    const projects = [...new Set((Array.isArray(p.projects) ? p.projects : p.projects ? [p.projects] : []).map((d) => String(d).trim()).filter(Boolean))].slice(0, 50);
    const rel = projects.find((d) => !path.isAbsolute(d));
    if (rel) return { presets: out, bad: `Preset "${id}": projects must be absolute folders (got: ${rel.slice(0, 80)}).` };
    out.push({ id, name: name || id, text, keywords, auto: p.auto !== false, ...(projects.length ? { projects: projects.map((d) => path.resolve(d)) } : {}) });
  }
  return { presets: out, bad: null };
}

// Which presets a job gets: the presets whose `projects` contain the job's folder, plus the one asked for, or else the
// first automatic one whose keyword appears in the job's text (whole words for Latin keywords, anywhere for Chinese
// ones). 'none' = no preset at all. Returns { preset (the first), presets (all, in that order) } or { error }.
function choosePreset(asked, text, cwd = '') {
  const presets = cleanPresets(loadSettings().presets).presets;
  const want = String(asked || '').trim().toLowerCase();
  if (want === 'none') return { preset: null, presets: [] };
  const here = cwd ? path.resolve(cwd) : '';
  const inProject = (p) => !!here && (p.projects || []).some((d) => here === d || here.startsWith(d.endsWith(path.sep) ? d : d + path.sep));
  const byProject = presets.filter(inProject);
  let extra = null;
  if (want) {
    extra = presets.find((x) => x.id === want);
    if (!extra) return { error: `No task preset "${want}" (Relay settings has: ${presets.map((x) => x.id).join(', ') || 'none'}).` };
  } else {
    const hay = String(text || '').toLowerCase();
    const hit = (k) => (/^[\x00-\x7f]+$/.test(k) ? new RegExp(`(^|[^a-z0-9])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`).test(hay) : hay.includes(k));
    extra = presets.find((p) => p.auto && p.keywords.some(hit)) || null;
  }
  const all = [...byProject, ...(extra && !byProject.includes(extra) ? [extra] : [])];
  return { preset: all[0] || null, presets: all };
}

// folderLock: one job at a time per project folder (off: jobs share a folder, and only jobs whose scopes overlap wait).
// jobsPerWorker: how many jobs one worker account runs at once, at most MAX_JOBS_PER_WORKER (3) whatever the setting
// says (0, the old "no limit", means 3 too); with every worker busy, a job waits. See jobsPerWorker() below.
// New installs run 3 at once; a settings file saved before this setting existed keeps the old 1 (see withLegacy).
// handoffAt: a thread whose last context is at least this share of its model's window is handed off to a new session
// before its next call (contextWindow: the window assumed when the stream does not report it).
// preventSleepForWakes (off unless you turn it on in settings.json): from preventSleepMinutes before a parked job's
// wake until that check ends, the job's runner holds `caffeinate -i -s -w <its pid>` so the Mac does not idle-sleep
// (core/awake.js). Lid-closed sleep on battery cannot be prevented this way.
// backgroundMaxWaitMin: how long a background job (relay_start, a parked job's wake, a job from the panel) waits for a
// free worker or for its folder before it gives up with BUSY; 0 (the default) = it waits as long as it takes, showing
// its place in line. relay_run (it blocks the window) keeps its own 30-minute limit.
// workerGitSnapshot: true leaves Claude Code's startup git status and commit/PR instructions at their defaults.
const DEFAULT_SETTINGS = { maxQueuedPerLeader: 40, taskDocHistoryKeep: 3, jobRetentionDays: 30, backgroundMaxWaitMin: 0, preventSleepForWakes: false, preventSleepMinutes: 10, handoffAt: 0.7, handoffAtTokens: 160000, wakeFreshAfterMin: 60, contextWindow: 200000, permissionMode: 'acceptEdits', extraArgs: '', allowedTools: [], deniedTools: [], folderLock: false, jobsPerWorker: 3, presets: [SECURITY_PRESET], workerGitSnapshot: false, claudePath: '', startAtLogin: true, language: 'en' };

// Commands (and other tools) workers may use without asking: Claude Code permission rules, passed to every worker and
// takeover run as --allowedTools. A rule is a tool name, optionally with a pattern in parentheses: "Bash(npm test)",
// "Bash(python3 *)", "WebFetch", "mcp__github__get_issue". MCP server names may contain hyphens ("mcp__my-tools",
// "mcp__my-tools__whoami"), so the name allows them after its first character. One line, starting with a letter, so it
// can never be read as another command-line flag. Returns { rules, bad }: the cleaned, de-duplicated rules and whatever
// was refused.
const RULE_RE = /^[A-Za-z][A-Za-z0-9_-]*(\([^\n\r]{1,300}\))?$/;
function cleanAllowedTools(list) {
  const rules = [];
  const bad = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const r = String(raw == null ? '' : raw).trim();
    if (!r) continue;
    if (!RULE_RE.test(r)) bad.push(r);
    else if (!rules.includes(r)) rules.push(r);
  }
  return { rules: rules.slice(0, 100), bad };
}
const cleanLanguage = (l) => (l === 'zh' ? 'zh' : 'en');
const LEGACY_JOBS_PER_WORKER = 1;
const withLegacy = (saved) => (saved && Object.keys(saved).length && !('jobsPerWorker' in saved) ? { ...saved, jobsPerWorker: LEGACY_JOBS_PER_WORKER } : saved || {});
// The jobs one worker account may run at once: the setting, never more than 3.
const MAX_JOBS_PER_WORKER = 3;
function jobsPerWorker(settings = loadSettings()) {
  const n = Number(settings && settings.jobsPerWorker);
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), MAX_JOBS_PER_WORKER) : MAX_JOBS_PER_WORKER;
}
// One account's own maximum (accounts.json `maxJobs`, a whole number 1 to MAX_JOBS_PER_ACCOUNT): the jobs that account
// may run at once, instead of the global jobsPerWorker. Absent (or anything else) = the global value. Its quota cap
// (core/engine.js dailyCap) scales from it.
const MAX_JOBS_PER_ACCOUNT = 6;
const cleanMaxJobs = (v) => { const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v; return Number.isInteger(n) && n >= 1 && n <= MAX_JOBS_PER_ACCOUNT ? n : null; };
// The jobs `a` may run at once: its own maxJobs, else `fallback` (the global jobsPerWorker by default).
const maxJobsOf = (a, fallback = jobsPerWorker()) => cleanMaxJobs(a && a.maxJobs) ?? fallback;
// Sets (1 to MAX_JOBS_PER_ACCOUNT) or clears (null, '', 'default': back to the global value) one account's own maximum.
// Only for an account that takes jobs (the leader only while its switch "Leader takes jobs too" is on). Throws on a bad
// account or value; returns { maxJobs (own, or null), maxJobsEff (in force) }.
function setMaxJobs(name, value) {
  const a = get(name);
  if (!a) throw new Error('Unknown account.');
  if (!isWorker(a)) throw new Error('This account does not take jobs (the leader takes them only with "Leader takes jobs too" on).');
  const clear = value === null || value === undefined || value === '' || value === 'default';
  const n = clear ? null : cleanMaxJobs(value);
  if (!clear && n == null) throw new Error(`The most jobs at once is a whole number from 1 to ${MAX_JOBS_PER_ACCOUNT} (or "default" for Settings' value).`);
  update(a.name, { maxJobs: n ?? undefined }); // cleared: the field goes (JSON drops undefined)
  return { maxJobs: n, maxJobsEff: maxJobsOf(get(a.name)) };
}
// Seconds a background job may wait for a worker or its folder (Infinity = no limit; see backgroundMaxWaitMin).
function backgroundWaitSec(settings = loadSettings()) {
  if (process.env.RELAY_BG_WAIT_SEC) return Number(process.env.RELAY_BG_WAIT_SEC); // tests
  const n = Number(settings && settings.backgroundMaxWaitMin);
  return Number.isFinite(n) && n > 0 ? n * 60 : Infinity;
}
// The longest all of one job's post checks may take together (settings.json `postChecksMaxSec`, default 900 s).
const POST_CHECKS_MAX_SEC = 900;
function postChecksMaxSec(settings = loadSettings()) {
  const n = Number(settings && settings.postChecksMaxSec);
  return Number.isFinite(n) && n > 0 ? n : POST_CHECKS_MAX_SEC;
}
const positiveSettings = ['maxQueuedPerLeader', 'handoffAtTokens', 'wakeFreshAfterMin', 'taskDocHistoryKeep', 'jobRetentionDays'];
const validPositive = (n) => Number.isSafeInteger(n) && n > 0;
const loadSettings = ({ readOnly = false } = {}) => {
  // Maintenance previews must never move a corrupt file or restore its backup.
  const saved = readOnly ? fslock.readJson(settingsFile(), null) ?? fslock.readJson(settingsFile() + '.bak', {}) : readJson(settingsFile(), {});
  const settings = { ...DEFAULT_SETTINGS, ...withLegacy(saved) };
  if (Number.isSafeInteger(settings.taskDocHistoryKeep)) settings.taskDocHistoryKeep = Math.max(1, settings.taskDocHistoryKeep);
  for (const key of positiveSettings) if (!validPositive(settings[key])) settings[key] = DEFAULT_SETTINGS[key];
  return settings;
};
const saveSettings = (patch) => mutate(settingsFile(), {}, (cur) => {
  const next = { ...DEFAULT_SETTINGS, ...withLegacy(cur), ...patch };
  for (const key of positiveSettings) if (key in patch && !validPositive(patch[key])) throw new Error(`${key} must be a positive whole number.`);
  next.language = cleanLanguage(next.language);
  return next;
});

module.exports = {
  weeklyPacing, setWeeklyPacing,
  acceptsJobs, setTakesJobs, acceptsWriteJobs, setTakesCodeJobs, changeAccounts, home, accountRoots, ownsConfigDir, codexRoot, isCodexArea, load, save, get, upsert, remove, removedFolders, folderKey, usageAliases, update, newAccount, matchingAccounts, isReady, cleanModel, cleanEffort, EFFORTS,
  EFFORT_LEVELS, effortOf, setAccountEffort, PRIORITIES, PRIORITY_RANK, cleanPriority,
  markLimited, markNeedsLogin, markUsed, setDesktop, observeLeader, getLeaderSeen, rememberAccountUuid, emailForUuid, nextAvailable, earliestUnblock,
  isWorker, TIERS, cleanTier, tierOf, backgroundWaitSec,
  loadSettings, saveSettings, jobsPerWorker, MAX_JOBS_PER_WORKER, MAX_JOBS_PER_ACCOUNT, cleanMaxJobs, maxJobsOf, setMaxJobs, postChecksMaxSec, POST_CHECKS_MAX_SEC, cleanAllowedTools, cleanPresets, choosePreset, SECURITY_PRESET, nowSec,
};
