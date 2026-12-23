'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { stripVTControlCharacters } = require('util');
const store = require('./store');
const usage = require('./usage');
const cli = require('./backends/codex');

function account(name) {
  const acct = store.get(name);
  if (acct?.provider !== 'codex') throw new Error('Choose a registered Codex account.');
  return acct;
}

function change(acct, edit, context) {
  store.changeAccounts((accounts) => {
    const current = accounts.find((a) => a.provider === 'codex' && a.name === acct.name && a.configDir === acct.configDir);
    if (current && edit(current)) return accounts;
  }, context);
}

function signedIn(acct, source = 'health') {
  change(acct, (a) => Object.assign(a, { needsLogin: false, authFails: 0 }), { source });
}

// A flagged account is cleared only when Codex's server accepts it again: `codex login status` only looks at the local
// auth file, which still says "logged in" for the token the server just rejected (the 401 that set the flag).
// Resolves to true when at least one account was cleared.
async function recheck(force = false, watching = false) {
  const flagged = store.load().filter(a => a.provider === 'codex' && a.needsLogin);
  if (!flagged.length) return false;
  const maxAgeMs = usage.refreshInterval(watching);
  const cleared = await Promise.all(flagged.map(async (acct) => {
    let claimed = false;
    change(acct, (a) => {
      if (!a.needsLogin || (!force && Date.now() - (a.loginCheckedAt || 0) < maxAgeMs)) return false;
      a.loginCheckedAt = Date.now();
      return (claimed = true);
    });
    if (!claimed || !(await cli.loginStatus(acct)).loggedIn) return false;
    const current = store.get(acct.name);
    if (!current?.needsLogin || current.provider !== 'codex' || current.configDir !== acct.configDir) return false;
    // Only a successful live reading clears needsLogin. A cached success predating the 401 cannot.
    await usage.refresh(acct.name, { recheck: true, force, maxAgeMs });
    return store.get(acct.name)?.needsLogin === false;
  }));
  return cleared.some(Boolean);
}

const cache = new Map();
async function models(acct, refresh = false) {
  const key = acct.configDir;
  if (!refresh && cache.has(key)) return cache.get(key);
  const result = await cli.appServer(acct, 20000, true);
  if (result.error) throw new Error(result.error);
  cache.set(key, result.models);
  return result.models;
}

async function saveModel(acct, raw, other = false) {
  const model = typeof raw === 'string' && store.cleanModel(raw);
  if (!model || cli.isClaudeModel(model)) throw new Error('Enter a valid Codex model ID.');
  if (!other && model !== acct.model && !(await models(acct)).includes(model)) throw new Error('Unknown model. Choose Other to enter a custom ID.');
  change(acct, (a) => Object.assign(a, { model }));
  return model;
}

// Every sign-in start, finish and cancel leaves a dated line in events.log with where it came from (panel, cli, api),
// because starting one signs the account out at once (see backends/codex.js loginGuard): a lost login can then be
// matched with whoever pressed the button.
function noteLogin(event, acct, extra = {}) {
  try {
    const file = path.join(store.home(), 'events.log');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), event, account: acct.name, configDir: acct.configDir, ...extra })}\n`);
  } catch { /* logging must never break a sign-in */ }
}

const SOURCES = new Set(['panel', 'cli', 'api']);
const SIGNED_IN_TEXT = 'This account is already signed in. Starting a new sign-in signs it out at once (Codex revokes the current login '
  + 'before it shows the sign-in page or code), so if you leave the sign-in unfinished the account stays signed out.';

function loginManager(notify = () => {}) {
  const sessions = new Map();
  // Starts a sign-in only when you asked for one: `source` says who (panel, cli or api). An account that is signed in
  // (and not flagged by a server 401) is refused unless `force`, because the start itself discards its login.
  async function start(acct, { device = false, force = false, source } = {}) {
    if (!SOURCES.has(source)) throw new Error('A Codex sign-in needs a source: panel, cli or api.');
    if (sessions.get(acct.configDir)?.active) throw new Error('Sign-in already running.');
    const fresh = store.get(acct.name) || acct;
    if (!force && !fresh.needsLogin && (await cli.loginStatus(acct)).loggedIn) {
      noteLogin('codex-login-refused', acct, { source, device, why: 'already signed in' });
      throw Object.assign(new Error(SIGNED_IN_TEXT), { code: 'already_signed_in' });
    }
    if (sessions.get(acct.configDir)?.active) throw new Error('Sign-in already running.');
    const session = { active: true, source, acct, state: { phase: 'starting' } };
    sessions.set(acct.configDir, session);
    noteLogin('codex-login-start', acct, { source, device, force: !!force });
    function report(phase, message = '') {
      session.state = { phase, message };
      notify(session.state);
    }
    report('starting');
    session.done = (async () => {
      try {
        if (device) {
          const help = await cli.runCmd(['login', '--help'], acct);
          if (!help.out.includes('--device-auth')) throw new Error('This Codex CLI does not support device sign-in.');
        }
        if (!session.active) return;
        const child = cli.spawn(['login', ...(device ? ['--device-auth'] : [])], {
          group: true, allowLogin: true, env: cli.env(acct), cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'pipe'],
        });
        session.child = child;
        let output = '';
        const read = (chunk) => {
          if (!session.active) return;
          output = stripVTControlCharacters((output + chunk).slice(-8192));
          if (device) report('waiting', output.trim().slice(-1500));
        };
        child.stdout.on('data', read);
        child.stderr.on('data', read);
        child.once('spawn', () => { if (session.active) report('waiting'); });
        const code = await new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('close', resolve);
        });
        if (!session.active) return;
        if (code !== 0) throw new Error(output.trim().split(/\r?\n/).pop()?.slice(0, 300) || 'Codex login failed.');
        const result = await cli.loginStatus(acct);
        if (!session.active) return;
        if (!result.loggedIn) throw new Error(result.error || 'Codex reports that this account is signed out.');
        signedIn(acct);
        cache.delete(acct.configDir);
        report('signedIn');
        noteLogin('codex-login-finish', acct, { source, result: 'signed in' });
      } catch (e) {
        if (session.active) {
          report('failed', e.message);
          noteLogin('codex-login-finish', acct, { source, result: 'failed', error: String(e.message).slice(0, 300) });
        }
      } finally {
        session.active = false;
      }
    })();
    return session;
  }
  function cancel(acct, source) {
    const session = sessions.get(acct.configDir);
    if (!session?.active) return;
    session.active = false;
    cli.killTree(session.child);
    session.state = { phase: 'cancelled' };
    noteLogin('codex-login-cancel', acct, { source: source || session.source, started: session.source });
    notify(session.state);
  }
  return { start, cancel, state: (acct) => sessions.get(acct.configDir)?.state || null,
    close: () => { for (const s of sessions.values()) if (s.active) cancel(s.acct, 'relay-exit'); } };
}

module.exports = { account, recheck, models, saveModel, loginManager, SIGNED_IN_TEXT };
