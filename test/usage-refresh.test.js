'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { ms, until } = require('./helpers/timing');
const store = require('../src/core/store');
const usage = require('../src/core/usage');
const claude = require('../src/core/backends/claude');
const codex = require('../src/core/backends/codex');

const minute = 60_000;
const reading = (pct = 12) => ({ week: { pct, resetsAt: store.nowSec() + 4 * 86400 } });
const entry = (age, data = reading()) => ({ at: Date.now() - age, okAt: Date.now() - age, data });
const cache = entries => fs.writeFileSync(path.join(store.home(), 'usage.json'), JSON.stringify(entries));

function sandbox(t, names) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-usage-refresh-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10 }));
  Object.assign(process.env, {
    RELAY_HOME: path.join(root, 'home'), RELAY_HUB: path.join(root, 'hub'), RELAY_DESKTOP_DIR: path.join(root, 'desktop'),
    RELAY_LOCAL_COMPUTE: 'off', RELAY_CLAUDE_CMD: JSON.stringify([process.execPath, path.join(__dirname, 'fake-claude.js')]),
    RELAY_CODEX_CMD: JSON.stringify([process.execPath, path.join(__dirname, 'fake-codex.js')]),
    FAKE_STATE: path.join(root, 'state'), FAKE_PLAN: '{}',
  });
  for (const dir of [process.env.RELAY_HUB, process.env.FAKE_STATE, path.join(root, 'project')]) fs.mkdirSync(dir);
  store.save(names.map(n => store.newAccount(n, path.join(root, n))));
  return root;
}

test('polling intervals double only when the one-minute load exceeds the CPU count', t => {
  t.mock.method(os, 'cpus', () => Array(8));
  let load = 8;
  t.mock.method(os, 'loadavg', () => [load, 40, 40]);
  assert.equal(usage.refreshInterval(true), 5 * minute);
  assert.equal(usage.refreshInterval(false), 15 * minute);
  load = 8.01;
  assert.equal(usage.refreshInterval(true), 10 * minute);
  assert.equal(usage.refreshInterval(false), 30 * minute);
});

test('full windows wait through reset plus 30 s or one hour since the last attempt', async t => {
  sandbox(t, ['soon', 'later', 'unknown', 'new']);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const soon = (now + minute) / 1000;
  cache({
    soon: entry(20 * minute, { session: { pct: 99, resetsAt: soon } }),
    later: { ...entry(58 * minute, { session: { pct: 100, resetsAt: soon }, week: reading(100).week }), error: 'timeout', okAt: now - 90 * minute },
    unknown: entry(20 * minute, { week: { pct: 100 } }),
  });
  const calls = [];
  t.mock.method(claude, 'readUsage', async a => { calls.push(a.name); return { data: reading() }; });
  assert.deepEqual(usage.stale(15 * minute), ['unknown', 'new']);
  await usage.refresh('later');
  assert.deepEqual(calls, []);
  now += minute + 29_999;
  assert.deepEqual(usage.stale(5 * minute, ['soon', 'later']), []);
  now++;
  assert.deepEqual(usage.stale(5 * minute, ['soon', 'later']), ['soon']);
  now += 30_000;
  assert.deepEqual(usage.stale(5 * minute, ['later']), ['later']);
  await usage.refresh('later');
  store.markLimited('later', soon + 5000, 'seven_day');
  await usage.refresh('later', { recheck: true });
  assert.equal(store.get('later').blockedUntil, 0, 'a manual reading catches an early reset immediately');
  assert.deepEqual(calls, ['later', 'later']);
});

test('one queue for both providers, manual priority, deduplication and a fresh eligibility check', async t => {
  sandbox(t, ['a', 'b', 'cx', 'fresh', 'limited']);
  store.update('cx', { provider: 'codex' });
  const gate = Promise.withResolvers();
  const calls = [];
  const read = async a => {
    calls.push(a.name);
    if (a.name === 'a') await gate.promise;
    if (a.name === 'cx') throw new Error('reader failed');
    return { data: reading() };
  };
  t.mock.method(claude, 'readUsage', read);
  t.mock.method(codex, 'readUsage', read);
  const first = usage.refresh('a');
  const second = usage.refresh('b');
  const cx = usage.refresh('cx');
  const fresh = usage.refresh('fresh', { maxAgeMs: 5 * minute });
  const limited = usage.refresh('limited');
  assert.equal(usage.refresh('cx', { recheck: true }), cx, 'promote a queued request');
  assert.equal(usage.refresh('a'), first);
  assert.equal(usage.isBusy('b'), true);
  assert.deepEqual(calls, ['a']);
  cache({ fresh: entry(2 * minute) });
  store.markLimited('limited', store.nowSec() + 3600, 'five_hour');
  gate.resolve();
  await Promise.all([first, second, assert.rejects(cx, /reader failed/), fresh, limited]);
  assert.deepEqual(calls, ['a', 'cx', 'b']);
  assert.ok(store.get('limited').blockedUntil > store.nowSec());
  assert.equal(usage.isBusy('cx'), false);
  await usage.refresh('b');
  assert.deepEqual(calls, ['a', 'cx', 'b'], 'a repeat within 60 seconds uses the cache');
});

test('a reading already in progress cannot clear a newer limit from a job', async t => {
  sandbox(t, ['a']);
  store.markLimited('a', store.nowSec() + 600, 'seven_day');
  const later = store.nowSec() + 3600;
  t.mock.method(claude, 'readUsage', async () => {
    store.markLimited('a', later, 'five_hour');
    return { data: reading() };
  });
  await usage.refresh('a', { recheck: true });
  assert.equal(store.get('a').blockedUntil, later);
  assert.equal(store.get('a').blockedReason, 'five_hour');
});

test('automatic Codex recovery cannot use a cached success to clear a newer sign-out', async t => {
  sandbox(t, ['cx']);
  store.update('cx', { provider: 'codex', needsLogin: true });
  cache({ cx: entry(2 * minute) });
  const accounts = require('../src/core/codex-accounts');
  t.mock.method(codex, 'loginStatus', async () => ({ loggedIn: true }));
  const read = t.mock.method(codex, 'readUsage', async () => ({ data: reading() }));
  assert.equal(await accounts.recheck(false, true), false);
  assert.equal(store.get('cx').needsLogin, true);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(await accounts.recheck(true), true);
  assert.equal(read.mock.callCount(), 1);
});

test('a second Relay process waits for the reader and skips a just-completed account', async t => {
  sandbox(t, ['a', 'b']);
  const gate = Promise.withResolvers();
  t.mock.method(claude, 'readUsage', async () => { await gate.promise; return { data: reading(65) }; });
  const active = usage.refresh('a');
  const child = spawn(process.execPath, ['-e', `
    const usage = require('./src/core/usage');
    require('./src/core/backends/claude').readUsage = async acct => {
      process.send(acct.name);
      return { data: { week: { pct: 23 } } };
    };
    const reads = Promise.all([usage.refresh('a'), usage.refresh('b')]);
    process.send('queued');
    reads.then(() => process.disconnect());
  `], { cwd: path.join(__dirname, '..'), stdio: ['ignore', 'ignore', 'inherit', 'ipc'], timeout: ms(30_000) });
  const messages = [];
  child.on('message', m => messages.push(m));
  const closed = once(child, 'close');
  try {
    await until(() => messages.includes('queued') || child.exitCode !== null);
    assert.deepEqual(messages, ['queued']);
    gate.resolve();
    await active;
    assert.equal((await closed)[0], 0);
    assert.deepEqual(messages, ['queued', 'b']);
    assert.equal(usage.readCache().a.data.week.pct, 65);
    assert.equal(usage.readCache().b.data.week.pct, 23);
  } finally {
    gate.resolve();
    await active;
    if (child.exitCode === null) child.kill();
  }
});

test('panel connections show cached values, queue only stale accounts and allow explicit refresh', async t => {
  sandbox(t, ['recent', 'a', 'b']);
  t.mock.method(os, 'loadavg', () => [0, 0, 0]);
  cache({ recent: entry(2 * minute), a: entry(6 * minute), b: entry(7 * minute), fake: entry(0) });
  const gate = Promise.withResolvers();
  const calls = [];
  t.mock.method(claude, 'readUsage', async a => {
    calls.push(a.name);
    if (a.name === 'a') await gate.promise;
    return { data: reading(45) };
  });
  const srv = await require('../src/server').createServer();
  const headers = { cookie: 'relay=' + new URL(srv.url).searchParams.get('t') };
  const ctl = new AbortController();
  const open = () => fetch(srv.origin + '/api/events', { headers, signal: ctl.signal });
  try {
    await srv.refreshUsage();
    assert.deepEqual(calls, [], 'closed panel uses the longer startup interval');
    assert.equal((await open()).status, 200);
    assert.equal((await open()).status, 200);
    const state = await (await fetch(srv.origin + '/api/state', { headers })).json();
    assert.deepEqual(state.accounts.map(a => a.usage.week.pct), [12, 12, 12]);
    assert.deepEqual(calls, ['a']);
    assert.equal(usage.isBusy('recent'), false);
    assert.ok(usage.isBusy('b'));
    const added = await fetch(srv.origin + '/api/accounts/import-current', { headers, method: 'POST', body: '{}' });
    assert.equal(added.status, 200);
    assert.ok(usage.isBusy('fake'), 'a new account gets a first reading even if an old registration reused its name');
    gate.resolve();
    await until(() => !usage.isBusy('b'));
    assert.deepEqual(calls, ['a', 'fake', 'b']);
    const res = await fetch(srv.origin + '/api/usage/refresh', { headers, method: 'POST', body: JSON.stringify({ name: 'a' }) });
    assert.equal(res.status, 200);
    await until(() => !usage.isBusy('a'));
    assert.deepEqual(calls, ['a', 'fake', 'b', 'a']);
  } finally {
    gate.resolve();
    ctl.abort();
    srv.close();
    await until(() => !usage.isBusy('b'));
  }
});

test('a completed job queues one cap update, a limit error takes effect without a read', async t => {
  const root = sandbox(t, ['a']);
  const { runWorker } = require('../src/core/workers');
  const { workerCaps } = require('../src/core/engine');
  const run = () => runWorker({ cwd: path.join(root, 'project'), task: 'test' });
  const cap = () => workerCaps(store.load()).get('a').cap;
  const calls = [];
  t.mock.method(claude, 'readUsage', async a => { calls.push(a.name); return { data: reading(86) }; });
  process.env.FAKE_PLAN = JSON.stringify({ a: ['ok', 'ok', 'limit-text:3600'] });
  cache({ a: entry(2 * minute) });
  assert.equal(cap(), 3);
  const done = await run();
  assert.equal(done.code, 'done', done.text);
  assert.deepEqual(calls, [], 'the short-lived runner starts no reader of its own');
  assert.deepEqual(usage.requested(), ['a']);
  usage.requestAfterJob('a');
  assert.deepEqual(usage.requested(), ['a']);
  assert.deepEqual(usage.requested(minute), [], 'give the tray first chance to handle it');
  // Drive the real tray callback without waiting 30 seconds.
  const interval = global.setInterval;
  let tick;
  t.mock.method(global, 'setInterval', (fn, ms, ...args) => {
    if (ms === 30_000) tick = fn;
    return interval(fn, ms, ...args);
  });
  const srv = await require('../src/server').createServer();
  try {
    tick();
    await until(() => !usage.isBusy('a'));
    assert.equal(cap(), 1, 'the next pick sees the new weekly usage');
    assert.deepEqual(usage.requested(), []);
  } finally {
    srv.close();
  }
  assert.equal((await run()).code, 'done');
  assert.deepEqual(usage.requested(), [], 'no repeat within a minute');
  cache({ a: entry(90 * minute) });
  assert.equal((await run()).code, 'workers_limited');
  assert.ok(store.get('a').blockedUntil > store.nowSec() + 3500);
  assert.deepEqual(usage.requested(), []);
  assert.deepEqual(usage.stale(5 * minute), [], 'a new limit beats an old successful reading');
  assert.deepEqual(calls, ['a']);
});
