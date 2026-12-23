'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('../src/core/store');
const jobs = require('../src/core/jobs');
const scheduler = require('../src/core/scheduler');
const memory = require('../src/core/memory');
const workers = require('../src/core/workers');
const lock = require('../src/core/fslock');

function sandbox(t, settings = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-scheduler-'));
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  process.env.RELAY_HOME = path.join(root, 'home');
  process.env.RELAY_HUB = path.join(root, 'hub');
  delete process.env.RELAY_TAKEOVER;
  delete process.env.RELAY_LEADER;
  store.save(['a', 'b'].map(n => store.newAccount(n, path.join(root, n), n + '@example.com')));
  store.saveSettings({ jobsPerWorker: 1, ...settings });
  require('../src/core/leaders').change({ name: 'editor', provider: 'openai' });
  t.mock.method(require('../src/core/retention'), 'schedule', () => {});
  t.mock.method(require('../src/core/task-doc'), 'event', () => {});
  const timers = [];
  t.mock.method(require('child_process'), 'spawn', (node, args) => {
    timers.push(args);
    return { pid: process.pid, on() {}, unref() {} };
  });
  const launches = [];
  t.mock.method(jobs, 'spawnRunner', id => { launches.push(id); return { pid: process.pid }; });
  const kick = () => scheduler.kick({ tray: true });
  kick();
  const start = (args = {}, ownerLeader = 'claude') => jobs.start({ task: 'item', cwd, account: 'a', ...args }, { ownerLeader });
  const submit = async (...args) => {
    const result = await start(...args);
    assert.ok(result.job, result.text);
    return result.job.id;
  };
  const finish = id => {
    jobs.update(id, j => ({ ...j, state: 'done', finishedAt: Date.now() }));
    kick();
  };
  return { cwd, start, submit, kick, launches, finish, timers };
}

test('150 queued jobs have no polling runners and a launch holds a slot before its run file exists', async t => {
  const { submit, kick, launches } = sandbox(t, { maxQueuedPerLeader: 200 });
  for (const account of ['a', 'b']) memory.writeRun('busy-' + account, { pid: process.ppid, account, status: 'running', updatedAt: Date.now() });
  for (let i = 0; i < 150; i++) await submit({ account: i % 2 ? 'a' : 'b', priority: 'low' });
  assert.equal(launches.length, 0);
  assert.equal(jobs.listQueued().filter(j => !j.pid).length, 150);
  assert.equal(memory.listRuns({ includeQueued: false }).length, 2, 'only the two blockers');
  assert.equal(fs.existsSync(require('../src/core/engine').ticketsDir()), false);
  assert.match(workers.statusText(), /Queued jobs per leader: claude 150\nLive runner processes: 0/);
  memory.removeRun('busy-a');
  memory.removeRun('busy-b');
  for (let i = 0; i < 5; i++) kick();
  assert.equal(launches.length, 2);
  assert.deepEqual(launches.map(id => jobs.read(id).dispatchAccount).sort(), ['a', 'b']);
  assert.equal(jobs.listQueued().filter(j => !j.pid).length, 148);
});

test('drain respects priority then age, skips blocked pins and does not oversubscribe', async t => {
  const { submit, kick, launches, finish } = sandbox(t);
  memory.writeRun('busy', { pid: process.ppid, account: 'a', status: 'running', updatedAt: Date.now() });
  const low = await submit({ priority: 'low' });
  const first = await submit();
  const high = await submit({ priority: 'high', account: 'a@example.com' });
  const last = await submit();
  const other = await submit({ account: 'b', priority: 'low' });
  assert.deepEqual(launches, [other]);
  assert.match(jobs.poll({ job_ids: [high] }).text, /WAITING FOR WORKER[\s\S]*#1 in line/);
  memory.removeRun('busy');
  kick();
  assert.deepEqual(launches, [other, high]);
  for (const id of [high, first, last, low]) finish(id);
  assert.deepEqual(launches, [other, high, first, last, low]);
});

test('an already queued job rechecks weekly pacing and waits for a real limit to reset', async t => {
  const { submit, launches, kick } = sandbox(t, { jobsPerWorker: 3 });
  store.setTakesJobs('b', false);
  const reset = store.nowSec() + 86400;
  lock.writeJson(path.join(store.home(), 'usage.json'), { a: { data: { week: { pct: 95, resetsAt: reset } } } });
  memory.writeRun('busy', { pid: process.ppid, account: 'a', status: 'running', updatedAt: Date.now() });
  const id = await submit({ account: '', read_only: true });
  assert.deepEqual(launches, []);
  assert.match(scheduler.waiting()[0].waitReason, /weekly pacing/);
  store.markLimited('a', reset, 'seven_day');
  store.setWeeklyPacing('a', false);
  kick();
  assert.deepEqual(launches, []);
  assert.match(scheduler.waiting()[0].waitReason, /usage limit/);
  assert.equal(scheduler.waiting()[0].waitingUntil, reset);
  store.markLimited('a', 0, '');
  kick();
  assert.deepEqual(launches, [id]);
  assert.equal(jobs.read(id).dispatchAccount, 'a');
});

test('the four shared Codex slots include runners that have not claimed their records yet', async t => {
  const { submit, launches, finish } = sandbox(t, { jobsPerWorker: 3 });
  for (const name of ['a', 'b']) store.update(name, { provider: 'codex', model: 'gpt-test' });
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(await submit({ agent: 'codex', read_only: true, account: i % 2 ? 'a' : 'b' }));
  assert.deepEqual(launches, ids.slice(0, 4));
  finish(ids[0]);
  assert.deepEqual(launches, ids);
});

test('leader limits are independent, exclude running work and do not discard an existing backlog', async t => {
  const { submit, start, launches } = sandbox(t);
  assert.equal(store.loadSettings().maxQueuedPerLeader, 40);
  assert.throws(() => store.saveSettings({ maxQueuedPerLeader: 0 }), /positive whole number/);
  const running = await submit({ account: 'b' });
  memory.writeRun('running', { jobId: running, account: 'b', status: 'running', updatedAt: Date.now() });
  store.setTakesJobs('a', false);
  for (let i = 0; i < 40; i++) await submit();
  const refused = await start({ thread: 'refused' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /40 queued jobs.*maxQueuedPerLeader.*Batch work into fewer jobs.*many items per job.*wait/);
  store.saveSettings({ maxQueuedPerLeader: 1 });
  assert.equal((await start()).isError, true);
  await submit({}, 'editor');
  assert.equal((await start({}, 'editor')).isError, true);
  assert.equal(jobs.listQueued().length, 42);
  assert.equal(launches.length, 1);
  const status = workers.statusText();
  assert.match(status, /claude 40/);
  assert.match(status, /editor 1/);
  assert.match(status, /Live runner processes: 1/);
});

test('a fresh scheduler rebuilds from the job alone and recovers an unclaimed launch', async t => {
  const { submit, launches } = sandbox(t);
  store.setTakesJobs('a', false);
  const id = await submit();
  assert.equal(jobs.read(id).pid, null);
  fs.unlinkSync(path.join(store.home(), 'queue.json'));
  store.setTakesJobs('a', true);
  const script = `
    const jobs = require('./src/core/jobs');
    jobs.spawnRunner = () => ({ pid: process.pid });
    require('./src/core/scheduler').kick({ tray: true });
    if (jobs.read(process.argv[1]).pid !== process.pid) process.exitCode = 1;
  `;
  const child = require('child_process').spawnSync(process.execPath, ['-e', script, id], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(jobs.read(id).pid, child.pid);
  scheduler.kick({ tray: true });
  assert.deepEqual(launches, [id]);
  assert.equal(jobs.read(id).pid, process.pid);
});

test('cancel, wait, flag and cancel deadlines all work without a runner', async t => {
  const { submit, launches, kick } = sandbox(t);
  store.setTakesJobs('a', false);
  const cancelled = await submit();
  const flagged = await submit({ deadline_min: 10 });
  const expired = await submit({ deadline_min: 10, on_deadline: 'cancel' });
  const waiting = jobs.wait({ job_ids: [cancelled] }, { pollMs: 10 });
  const stopped = await jobs.cancel({ job_ids: [cancelled] });
  assert.match(stopped.text, /cancelled while queued/i);
  assert.match((await waiting).text, /CANCELLED/);
  for (const id of [flagged, expired]) jobs.update(id, j => ({ ...j, deadlineAt: Date.now() - 1 }));
  kick();
  assert.ok(jobs.read(flagged).deadlinePassedAt);
  assert.equal(jobs.read(expired).state, 'cancelled');
  assert.ok(jobs.read(expired).deadlineCancelled);
  assert.deepEqual(jobs.needsAction(jobs.read(expired)), ['deadline passed']);
  store.setTakesJobs('a', true);
  kick();
  assert.deepEqual(launches, [flagged]);
});

test('a due park waits on disk and gets its original priority and wake tie-break', async t => {
  const { submit, launches, kick, cwd } = sandbox(t);
  store.setTakesJobs('a', false);
  await submit();
  const id = 'parked-job';
  lock.writeJson(jobs.jobFile(id), { id, state: 'parked', pid: process.pid, sessionId: 'original', provider: 'claude',
    request: { cwd, task: 'watch', account: 'a' }, cwd, wakeAt: Date.now(), createdAt: Date.now() });
  assert.equal(scheduler.queueWake(id), false);
  assert.equal(jobs.read(id).pid, null);
  store.setTakesJobs('a', true);
  kick();
  assert.deepEqual(launches, [id]);
  assert.equal(jobs.read(id).sessionId, 'original');
  assert.ok(jobs.read(id).pendingWake);
});

test('one fallback timer covers all waiting jobs until the tray takes over', async t => {
  const { timers, submit, kick, launches } = sandbox(t);
  store.setTakesJobs('a', false);
  scheduler.kick({ leaving: true });
  for (let i = 0; i < 5; i++) await submit();
  assert.equal(timers.length, 1);
  assert.equal(timers[0][0], require.resolve('../src/core/scheduler'));
  assert.equal(scheduler.kick({ timer: true }), true);
  kick();
  assert.equal(scheduler.kick({ timer: true }), false);
  assert.deepEqual(launches, []);
});

test('a folder conflict does not use a worker slot or delay unrelated work', async t => {
  const { submit, launches, kick, cwd } = sandbox(t);
  const held = memory.acquireScopes(cwd, [path.join(cwd, 'src')], { thread: 'writer' }, { legacy: false });
  t.after(held.release);
  const conflict = await submit({ write_paths: ['src/lib/**'] });
  const other = await submit({ scope: 'docs', account: 'b' });
  assert.deepEqual(launches, [other]);
  assert.equal(jobs.view(jobs.read(conflict)).state, 'waiting for folder');
  held.release();
  kick();
  assert.deepEqual(launches, [other, conflict]);
});

test('a launching job keeps its place in the folder queue before its runner starts', async t => {
  const { submit, cwd } = sandbox(t);
  jobs.spawnRunner.mock.mockImplementation(() => ({ pid: process.ppid }));
  const id = await submit({ scope: 'src', thread: 'first' });
  const at = jobs.read(id).createdAt;
  const later = memory.joinQueue(cwd, { thread: 'later', scopes: [path.join(cwd, 'src')], at: at + 1 });
  t.after(later.release);
  const line = memory.queue(cwd);
  assert.deepEqual(line.map(q => q.thread), ['first', 'later']);
  assert.equal(line[0].at, at);
  assert.equal(line[0].pid, process.ppid);
});

test('a new job is launched by its own submitter (with its environment), not by another pass', async t => {
  const { cwd, kick, launches } = sandbox(t);
  const id = jobs.newId();
  const createdAt = Date.now();
  fs.mkdirSync(jobs.dir(), { recursive: true });
  lock.writeJson(jobs.jobFile(id), { id, state: 'queued', fresh: true, pid: null, provider: 'claude', priority: 'normal',
    request: { cwd, task: 'item', account: 'a' }, cwd, createdAt });
  kick();
  assert.deepEqual(launches, [], 'another pass leaves it to its submitter');
  scheduler.kick({ own: id });
  assert.deepEqual(launches, [id]);
});
