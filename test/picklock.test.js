'use strict';
// The worker queue's lock (<home>/pick.lock) under contention: a job waiting for a worker never fails because other
// jobs hold the lock. It keeps its ticket (its place in line), says it is still waiting, tries again, and gets a
// worker once one is free. Any other error in a pick still fails the job. Slow picks are kept for forensics; the
// costly reads happen before the lock is taken.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const FAKE = path.join(__dirname, 'fake-claude.js');
const SRC = path.join(__dirname, '..', 'src');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const kids = [];
test.after(() => { for (const k of kids) { try { k.kill('SIGKILL'); } catch { /* gone */ } } });
// a live process that stands for another job (a lock holder, a running worker)
function other(script = 'setTimeout(() => {}, 120000)') {
  const k = spawn(process.execPath, ['-e', script], { stdio: 'ignore', env: { ...process.env } });
  kids.push(k);
  return k;
}

function sandbox(plan = { w1: ['ok'] }, env = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-picklock-test-')));
  Object.assign(process.env, {
    RELAY_HOME: path.join(root, 'home'), RELAY_HUB: path.join(root, 'hub'), FAKE_STATE: path.join(root, 'state'), FAKE_PLAN: JSON.stringify(plan),
    RELAY_CLAUDE_CMD: JSON.stringify([process.execPath, FAKE]), RELAY_TICK: '0.05', RELAY_SLACK: '0', RELAY_BUSY_POLL_MS: '50',
    RELAY_PICK_LOCK_TRY_MS: '300', RELAY_PICK_RETRY_MS: '50', ...env,
  });
  fs.mkdirSync(process.env.FAKE_STATE, { recursive: true });
  fs.mkdirSync(process.env.RELAY_HUB, { recursive: true });
  for (const k of Object.keys(require.cache)) if (k.startsWith(SRC)) delete require.cache[k];
  const store = require(`${SRC}/core/store`);
  store.save(Object.keys(plan).map((n) => store.newAccount(n, path.join(root, 'home', 'accounts', n), `${n}@x.com`)));
  const { Engine, ticketsDir } = require(`${SRC}/core/engine`);
  const engine = new Engine();
  engine.maxPerAccount = 1;
  const home = process.env.RELAY_HOME;
  const lockFile = path.join(home, 'pick.lock');
  const runsDir = path.join(home, 'runs');
  return {
    root, home, store, engine, lockFile, ticketsDir,
    // another job's process holds the pick lock (fresh, so it is not judged stale) / lets it go
    hold: (pid) => fs.writeFileSync(lockFile, JSON.stringify({ pid, token: 'other', at: Date.now() })),
    letGo: () => fs.rmSync(lockFile, { force: true }),
    // a worker busy with another job's run / free again
    busy: (name, pid) => { fs.mkdirSync(runsDir, { recursive: true }); fs.writeFileSync(path.join(runsDir, `other-${name}.json`), JSON.stringify({ id: `other-${name}`, pid, account: name, status: 'running', updatedAt: Date.now() })); },
    free: (name) => fs.rmSync(path.join(runsDir, `other-${name}.json`), { force: true }),
    tickets: () => { try { return fs.readdirSync(ticketsDir()).map((n) => JSON.parse(fs.readFileSync(path.join(ticketsDir(), n), 'utf8'))); } catch { return []; } },
    invocations: () => fs.readFileSync(path.join(process.env.FAKE_STATE, 'invocations.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
  };
}
const { until } = require('./helpers/timing'); // condition waits with generous, scaled ceilings

test('a queued job keeps waiting while another job holds the pick lock past its timeout, keeps its ticket fresh, and then gets the worker', async () => {
  const s = sandbox();
  const holder = other();
  const waits = [];
  s.engine.on('lockwait', (w) => waits.push(w));
  s.busy('w1', holder.pid); // the only worker runs another job
  s.hold(holder.pid); // and another job holds the queue's lock
  const done = s.engine.send({ prompt: 'x' });

  await until(() => s.engine.pickLock && s.engine.pickLock.timeouts >= 3); // three lock tries of 300 ms have timed out meanwhile
  assert.equal(s.engine.status, 'running', 'still waiting, not failed');
  assert.equal(waits.length, 1, 'said once that the queue is busy (at most once a minute)');
  s.letGo();

  // it gets in, finds the worker busy and takes a ticket (its place in line)
  const [ticket] = await until(() => { const t = s.tickets(); return t.length ? t : null; });
  assert.equal(s.engine.waitingFor, 'worker');

  // the lock is held again for longer than the ticket would last unrefreshed between picks: the beat goes on
  s.hold(holder.pid);
  const beat0 = ticket.beat;
  await sleep(700); // longer than an unrefreshed ticket would last
  await until(() => { const t = s.tickets(); return !t.length || t[0].token !== ticket.token || t[0].beat > beat0; }); // refreshed, or lost (asserted next)
  const now = s.tickets();
  assert.equal(now.length, 1, 'the ticket is kept');
  assert.equal(now[0].token, ticket.token, 'the same place in line');
  assert.ok(now[0].beat > beat0, 'refreshed without the lock');

  // the lock is free and the worker too: the job runs there
  s.letGo();
  s.free('w1');
  await done;
  assert.equal(s.engine.status, 'idle');
  assert.equal(s.engine.lastError, null);
  assert.deepEqual(s.invocations().map((i) => i.account), ['w1']);
  assert.deepEqual(s.tickets(), [], 'the ticket is gone once it has a worker');
  const rec = s.engine.pickLock;
  assert.ok(rec.timeouts >= 3, `lock timeouts recorded (${rec.timeouts})`);
  assert.ok(rec.last.length <= 10 && rec.last.every((x) => x.timeout || x.waitMs >= 2000 || x.holdMs >= 2000), 'only slow picks are kept');
});

test('several processes take turns holding the lock for 2.5 s: the waiting job is not failed, and the slow wait is recorded', async () => {
  const s = sandbox({ w1: ['ok'] }, { RELAY_PICK_LOCK_TRY_MS: '5000' });
  const script = (ms) => `const f = require(${JSON.stringify(`${SRC}/core/fslock`)}); f.withFileLock(${JSON.stringify(path.join(s.home, 'pick'))}, () => f.sleepSync(${ms}), { timeoutMs: 60000 });`;
  const a = other(script(2500));
  await until(() => fs.existsSync(s.lockFile));
  const b = other(script(2500)); // waits for a, then holds it in turn
  const t0 = Date.now();
  await s.engine.send({ prompt: 'x' });
  assert.equal(s.engine.status, 'idle');
  assert.deepEqual(s.invocations().map((i) => i.account), ['w1']);
  assert.ok(Date.now() - t0 >= 2000, 'it really waited for the holders');
  const rec = s.engine.pickLock;
  assert.ok(rec && rec.slow >= 1, 'the slow pick is kept');
  assert.ok(rec.maxWaitMs >= 2000, `the longest wait (${rec && rec.maxWaitMs} ms)`);
  await until(() => a.exitCode !== null && b.exitCode !== null);
});

test('any other error in a pick still fails the job', async () => {
  const s = sandbox();
  const memory = require(`${SRC}/core/memory`);
  memory.listRuns = () => { throw Object.assign(new Error('disk trouble'), { code: 'EIO' }); };
  await s.engine.send({ prompt: 'x' });
  assert.equal(s.engine.status, 'error');
  assert.equal(s.engine.lastError.code, 'EIO');
});

test('a quick pick keeps no record; the parked jobs and usage are read before the lock is taken; the hold time is measured', () => {
  const s = sandbox({ w1: ['ok'], w2: ['ok'] });
  const jobs = require(`${SRC}/core/jobs`);
  const usage = require(`${SRC}/core/usage`);
  const underLock = [];
  const lp = jobs.listParked;
  jobs.listParked = () => { underLock.push(['parked', fs.existsSync(s.lockFile)]); return lp(); };
  const rc = usage.readCache;
  usage.readCache = () => { underLock.push(['usage', fs.existsSync(s.lockFile)]); return rc(); };
  const stats = {};
  const a = s.engine._pick(null, { stats });
  s.engine._unreserve();
  assert.ok(a && a.name);
  assert.deepEqual(underLock, [['parked', false], ['usage', false]]);
  assert.equal(typeof stats.holdMs, 'number');
  assert.equal(typeof stats.waitMs, 'number');
  s.engine._noteLock(stats, false);
  assert.equal(s.engine.pickLock, undefined, 'nothing kept for a quick pick');
  s.engine._noteLock({ waitMs: 2500, holdMs: 10 }, false);
  assert.deepEqual({ ...s.engine.pickLock, last: s.engine.pickLock.last.length }, { slow: 1, timeouts: 0, maxWaitMs: 2500, maxHoldMs: 10, last: 1 });
});
