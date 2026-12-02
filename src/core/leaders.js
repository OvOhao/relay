'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { setTimeout: delay } = require('timers/promises');
const store = require('./store');
const lock = require('./fslock');

const registry = () => path.join(store.home(), 'leaders.json');
const legacyFile = () => path.join(store.home(), 'legacy-job-owner.json');
const providers = ['anthropic', 'google', 'openai'];
const desktop = () => store.load().find(a => a.desktop);
function list() {
  const saved = lock.readJson(registry(), []).filter(l => !l.removed);
  const account = desktop();
  if (account && !saved.some(l => l.provider === 'anthropic')) {
    return [...saved, { name: account.name, provider: 'anthropic', automatic: true }];
  }
  return saved;
}
const reviewTools = new Set(['relay_review_start', 'relay_review_respond', 'relay_review_status', 'relay_wait', 'relay_poll', 'relay_send_message', 'relay_inbox', 'relay_wait_message', 'relay_help']);
const reviewOnly = name => list().some(l => l.name === name && l.role === 'review');
function withWorkerName(name, fn) {
  return lock.withFileLock(registry(), () => {
    if (reviewOnly(name)) throw Error('A review leader cannot be a worker account.');
    return fn();
  });
}
function change({ name, provider, role = 'full' }, remove = false) {
  return lock.withFileLock(registry(), () => {
    const records = lock.readJson(registry(), []);
    const current = list();
    const found = current.find(l => l.name === name);
    if (remove) {
      if (!found || found.automatic) throw Error('Select a registered external leader to remove.');
    } else {
      if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name)) throw Error('Use a leader name of 1–64 letters, digits, dots, underscores or hyphens.');
      if (!['full', 'review'].includes(role)) throw Error('Unknown leader role.');
      if (!providers.includes(provider)) throw Error('Unknown leader provider.');
      const peer = current.find(l => l.provider === provider);
      if (peer) throw Error(provider + ' already has a leader: ' + peer.name);
      if (records.some(l => l.name === name && l.provider !== provider)) throw Error('This leader name belongs to another provider.');
      if (found || name === 'claude' || store.get(name)) throw Error('Leader name already in use or reserved.');
    }
    const saved = records.filter(l => l.name !== name);
    saved.push(remove ? { ...found, removed: true } : { name, provider, ...(role === 'review' ? { role } : {}) });
    if (!lock.readJson(legacyFile(), null)) lock.writeJson(legacyFile(), legacy());
    lock.writeJson(registry(), saved);
    known = null;
  });
}
function legacy() {
  return list().find(l => l.provider === 'anthropic')?.name || 'claude';
}
function resolve(env = process.env) {
  if (!env.RELAY_LEADER) return legacy();
  if (!list().some(l => l.name === env.RELAY_LEADER)) throw Error('Unknown RELAY_LEADER: ' + env.RELAY_LEADER + '. Register it in Relay Settings.');
  return env.RELAY_LEADER;
}
function resolveMcp(env = process.env) {
  if (env.RELAY_LEADER) return resolve(env);
  const registered = list();
  if (registered.every(l => l.automatic)) return legacy();
  const acct = registered.some(l => l.automatic) && desktop();
  const email = env.CLAUDE_CODE_USER_EMAIL;
  if (acct && email && acct.email?.toLowerCase() === email.toLowerCase()) return acct.name;
  if (acct && (env.CLAUDECODE === '1' || (env.CLAUDE_CODE_ENTRYPOINT && !env.CLAUDE_CODE_ENTRYPOINT.includes('${'))) && (!email || email.includes('${'))) return acct.name;
  throw Error('Set RELAY_LEADER to a registered name or connect from the current Claude leader account.');
}
// The Anthropic leader is the Claude desktop account, whose name changes when the desktop app signs in to another
// account. A recorded owner that was never a registered leader (an earlier desktop account name, or 'claude') is the
// Anthropic leader, so switching the desktop account does not turn the leader's own jobs into another leader's.
// A removed external leader keeps its name: its jobs still need force.
let known = null;
function knownLeaders() {
  const key = store.home();
  if (!known || known.key !== key || Date.now() - known.at > 1000) {
    known = { key, at: Date.now(), current: new Set(list().map(l => l.name)), ever: new Set(lock.readJson(registry(), []).map(l => l.name)) };
  }
  return known;
}
function owner(record) {
  const name = record.ownerLeader || lock.readJson(legacyFile(), null) || legacy();
  const k = knownLeaders();
  return k.current.has(name) || k.ever.has(name) ? name : legacy();
}
function authorize(record, caller, force, target, audit = true) {
  const name = owner(record);
  if (name === caller) return;
  if (force !== true) throw Error(target + ' belongs to ' + name + '. Pass force: true to override.');
  if (audit) append(path.join(store.home(), 'leader-overrides.jsonl'), { at: Date.now(), caller, owner: name, target });
}
function append(file, event) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(event) + '\n', { mode: 0o600 });
}
const fileFor = (name, suffix) => path.join(store.home(), 'leader-inboxes', crypto.createHash('sha256').update(name).digest('hex') + suffix);
function seen(name) { lock.writeJson(fileFor(name, '.seen'), Date.now()); }
function inbox(name, { unread_only = false, mark_read = false, from } = {}) {
  const file = fileFor(name, '.jsonl');
  return lock.withFileLock(file, () => {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    const messages = new Map();
    for (const line of raw.split('\n').filter(Boolean)) {
      const event = JSON.parse(line);
      if (event.read) { for (const id of event.read) if (messages.has(id)) messages.get(id).unread = false; }
      else messages.set(event.id, { ...event, unread: true });
    }
    const selected = [...messages.values()].filter(m => (!unread_only || m.unread) && (!from || from === m.from));
    const ids = selected.filter(m => m.unread).map(m => m.id);
    if (mark_read && ids.length) append(file, { read: ids });
    return selected;
  });
}
function send(from, { to, subject = '', body, ref_job_ids = [] }) {
  if (!list().some(l => l.name === to)) throw Error('Unknown recipient: ' + to);
  if (typeof body !== 'string' || !body.trim() || typeof subject !== 'string' || !Array.isArray(ref_job_ids) ||
      ref_job_ids.length > 100 || ref_job_ids.some(id => typeof id !== 'string' || id.length > 100) ||
      body.length + subject.length + ref_job_ids.join('').length > 20000) throw Error('Provide a body and at most 20000 characters per message.');
  const message = { id: crypto.randomUUID(), at: Date.now(), from, to, subject, body, ref_job_ids };
  const file = fileFor(to, '.jsonl');
  lock.withFileLock(file, () => append(file, message));
  return message.id;
}
async function wait(name, { timeout_sec = 60, from }, { signal, onProgress = () => {} } = {}) {
  if (!Number.isFinite(timeout_sec) || timeout_sec < 0 || timeout_sec > 1800) throw Error('timeout_sec must be between 0 and 1800.');
  const end = Date.now() + timeout_sec * 1000;
  while (true) {
    const messages = inbox(name, { unread_only: true, from });
    if (messages.length || Date.now() >= end) return messages;
    onProgress('Waiting for a leader message');
    await delay(Math.min(1000, Math.max(0, end - Date.now())), undefined, { signal: signal || undefined });
  }
}
function summary() {
  return list().map(l => ({ ...l, lastSeen: lock.readJson(fileFor(l.name, '.seen'), null), unread: inbox(l.name, { unread_only: true }).length }));
}
module.exports = { reviewOnly, reviewTools, withWorkerName, list, change, legacy, resolve, resolveMcp, owner, authorize, inbox, send, wait, seen, summary };
