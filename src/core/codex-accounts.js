'use strict';

const os = require('os');
const { stripVTControlCharacters } = require('util');
const store = require('./store');
const cli = require('./backends/codex');

function account(name) {
  const acct = store.get(name);
  if (acct?.provider !== 'codex') throw new Error('Choose a registered Codex account.');
  return acct;
}

function change(acct, edit) {
  store.changeAccounts((accounts) => {
    const current = accounts.find((a) => a.provider === 'codex' && a.name === acct.name && a.configDir === acct.configDir);
    if (current && edit(current)) return accounts;
  });
}

function signedIn(acct) {
  change(acct, (a) => Object.assign(a, { needsLogin: false, authFails: 0 }));
}

// A flagged account is cleared only when Codex's server accepts it again: `codex login status` only looks at the local
// auth file, which still says "logged in" for the token the server just rejected (the 401 that set the flag).
async function serverAccepts(acct) {
  if (!(await cli.loginStatus(acct)).loggedIn) return false;
  return !!(await cli.readUsage(acct)).data;
}

// Resolves to true when at least one account was cleared.
async function recheck(force = false) {
  const cleared = await Promise.all(store.load().filter((a) => a.provider === 'codex' && a.needsLogin).map(async (acct) => {
    let claimed = false;
    change(acct, (a) => {
      if (!a.needsLogin || (!force && Date.now() - (a.loginCheckedAt || 0) < 60000)) return false;
      a.loginCheckedAt = Date.now();
      return (claimed = true);
    });
    if (!claimed || !(await serverAccepts(acct))) return false;
    signedIn(acct);
    return true;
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

function loginManager(notify = () => {}) {
  const sessions = new Map();
  function start(acct, device = false) {
    if (sessions.get(acct.configDir)?.active) throw new Error('Sign-in already running.');
    const session = { active: true, state: { phase: 'starting' } };
    sessions.set(acct.configDir, session);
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
          group: true, env: cli.env(acct), cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'pipe'],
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
      } catch (e) {
        if (session.active) report('failed', e.message);
      } finally {
        session.active = false;
      }
    })();
    return session;
  }
  function cancel(acct) {
    const session = sessions.get(acct.configDir);
    if (!session?.active) return;
    session.active = false;
    cli.killTree(session.child);
    session.state = { phase: 'cancelled' };
    notify(session.state);
  }
  return { start, cancel, state: (acct) => sessions.get(acct.configDir)?.state || null,
    close: () => { for (const configDir of sessions.keys()) cancel({ configDir }); } };
}

module.exports = { account, recheck, models, saveModel, loginManager };
