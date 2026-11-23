'use strict';
// Waiting for a worker when accounts are limited or full:
//   - a parked job's wake goes to its own account only while that account is ready and under its cap; otherwise it
//     takes another account at once (it never waits for one specific limited or full account);
//   - a job's place in line counts from before its own preparation (the folder snapshot), so a job that starts later
//     cannot take the free slot first;
//   - with every account limited, a background run waits (its place in line kept), looks again every few seconds and
//     starts on whichever account is back first; relay_start never fails with NO_WORKER_AVAILABLE for it;
//   - a run waiting for a worker names no account: job views say "no worker yet (last ran on …)", and the panel card
//     and relay_status count the same running jobs, from every project.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { killRunners } = require('./helpers/runners');

const FAKE = path.join(__dirname, 'fake-claude.js');
const SRC = path.join(__dirname, '..', 'src');
const H = 3600;

const homes = [];
const engines = [];
const cleanup = () => {
  for (const e of engines.splice(0)) { try { e.stop(); e._unreserve(); } catch { /* gone */ } }
  for (const h of homes) killRunners(h);
};
test.afterEach(cleanup);
test.after(cleanup);

function sandbox(names = ['a', 'b'], plan = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-limits-test-')));
  homes.push(path.join(root, 'home'));
  Object.assign(process.env, {
    RELAY_HOME: path.join(root, 'home'), RELAY_HUB: path.join(root, 'hub'), FAKE_STATE: path.join(root, 'state'),
    FAKE_PLAN: JSON.stringify(plan), RELAY_CLAUDE_CMD: JSON.stringify([process.execPath, FAKE]), RELAY_TICK: '0.05', RELAY_SLACK: '0',
    RELAY_PARK_MINUTE_MS: '200', RELAY_PARK_STEP_MS: '100', RELAY_BUSY_POLL_MS: '100',
  });
  for (const k of ['RELAY_TAKEOVER', 'FAKE_DELAY_MS', 'FAKE_REPORT', 'RELAY_MAX_WAIT', 'RELAY_BG_WAIT_SEC', 'RELAY_LIMIT_RECHECK_MS']) delete process.env[k];
  fs.mkdirSync(process.env.FAKE_STATE, { recursive: true });
  fs.mkdirSync(process.env.RELAY_HUB, { recursive: true });
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const store = require(`${SRC}/core/store`);
  store.save([{ ...store.newAccount('lead', path.join(root, 'home', 'accounts', 'lead'), 'lead@x.com'), desktop: true },
    ...names.map((n) => store.newAccount(n, path.join(root, 'home', 'accounts', n), `${n}@x.com`))]);
  store.saveSettings({ jobsPerWorker: 3 });
  const now = store.nowSec();
  // every account: a quiet week (cap 3)
  const cache = {};
  for (const n of names) cache[n] = { at: Date.now(), okAt: Date.now(), data: { session: { label: 'Current session', pct: 5, resetsAt: now + 2 * H }, week: { label: 'Current week (all models)', pct: 5, resetsAt: now + 3 * 24 * H }, others: [] } };
  fs.mkdirSync(process.env.RELAY_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.RELAY_HOME, 'usage.json'), JSON.stringify(cache));
  const { Engine } = require(`${SRC}/core/engine`);
  const engine = ({ wake = false, priority = 'normal', max = 3 } = {}) => {
    const e = new Engine();
    e.filter = (x) => !x.desktop;
    e.maxPerAccount = max;
    e.priority = priority;
    if (wake) e.wakeAffinity = true;
    engines.push(e);
    return e;
  };
  const pick = (e, pref = null) => { const a = e._pick(pref); return typeof a === 'symbol' ? 'BUSY' : a ? a.name : null; };
  const memory = require(`${SRC}/core/memory`);
  let seq = 0;
  // n runs on an account in another window (another live pid: this process's own run files are not counted)
  const busy = (name, n, extra = {}) => { for (let i = 0; i < n; i++) memory.writeRun(`busy-${name}-${seq++}`, { pid: process.ppid, account: name, status: 'running', kind: 'worker', ...extra }); };
  const invocations = () => {
    const f = path.join(process.env.FAKE_STATE, 'invocations.jsonl');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  return { root, project, store, now, engine, pick, busy, memory, invocations };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 20000) {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await sleep(25);
  }
}
function toolCall(name, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(SRC, 'tool-call.js')], { env: process.env, stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '';
    let result = null;
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (m.result) result = m.result;
      }
    });
    child.on('error', reject);
    child.on('close', () => (result ? resolve(result) : reject(new Error('no result'))));
    child.stdin.write(`${JSON.stringify({ name, args })}\n`);
  });
}
const jobId = (text) => text.match(/(?:Started job|job id) ([a-z0-9-]+)/)[1];

test('a wake never waits for its own account while that one is limited or full: another account with room takes it at once', () => {
  const s = sandbox();
  // its own account (a) is at its 5-hour limit: b takes the wake
  s.store.markLimited('a', s.now + 2 * H, 'five_hour');
  assert.equal(s.pick(s.engine({ wake: true }), 'a'), 'b');
  for (const e of engines.splice(0)) e._unreserve();
  // a is ready but full (3 of 3): b takes it, it does not wait for a slot on a
  s.store.markLimited('a', 0, '');
  s.busy('a', 3);
  assert.equal(s.pick(s.engine({ wake: true }), 'a'), 'b');
  for (const e of engines.splice(0)) e._unreserve();
  // a ready and with room (and not 2+ jobs busier than b): the wake keeps its own account
  const t = sandbox();
  t.busy('a', 1);
  assert.equal(t.pick(t.engine({ wake: true }), 'a'), 'a');
});

test('a job takes its place in line before its own preparation: a job that starts later cannot take the free slot', () => {
  const s = sandbox(['a']);
  s.busy('a', 2); // one slot left on the only worker
  const woken = s.engine({ wake: true, priority: 'high' });
  woken.enqueue(); // the wake's runner, before its folder snapshot
  const ticket = require(`${SRC}/core/engine`).liveTickets().find((t) => t.pid === process.pid);
  assert.ok(ticket, 'its ticket is there from the start');
  assert.deepEqual(ticket.accepts, ['a']);
  const later = s.engine({ priority: 'high' }); // a new job, started after it, ready first
  assert.equal(s.pick(later), 'BUSY', 'the free slot is kept for the job ahead');
  assert.equal(s.pick(woken, 'a'), 'a', 'the woken job takes it once it is ready');
  assert.equal(woken.ticket, null, 'its ticket is gone with the pick');
  assert.equal(woken.ticketTimer, null);
});

test('every account limited: a background run waits with its place kept, follows a reset that moves, and starts on whichever account is back first', async () => {
  const s = sandbox(['a', 'b'], { a: ['ok'], b: ['ok'] });
  s.store.markLimited('a', s.now + 1 * H, 'five_hour'); // the earliest reset
  s.store.markLimited('b', s.now + 3 * H, 'seven_day');
  const e = s.engine();
  e.maxWait = null; // a background run (core/workers.js): no NO_WORKER_AVAILABLE
  const sending = e.send({ prompt: 'job', cwd: s.project });
  await until(() => e.status === 'waiting' && e.waitingUntil);
  assert.equal(e.waitingUntil, s.now + 1 * H, 'it shows the earliest real reset');
  assert.equal(e.waitingFor, 'reset');
  const mine = () => require(`${SRC}/core/engine`).liveTickets().find((t) => t.pid === process.pid);
  assert.ok(mine(), 'its place in line is kept while it waits');
  assert.deepEqual([...mine().accepts].sort(), ['a', 'b']);
  // a's limit turns out longer (a usage reading moved it): the time shown follows
  s.store.markLimited('a', s.now + 2 * H, 'five_hour');
  await until(() => e.waitingUntil === s.now + 2 * H);
  // b is back first (its limit cleared by a reading long before its reset): the run starts there at its next look
  s.store.markLimited('b', 0, '');
  await sending;
  assert.equal(e.status, 'idle');
  assert.equal(e.account, 'b');
  assert.deepEqual(s.invocations().map((i) => i.account), ['b']);
  assert.equal(mine(), undefined, 'no ticket left behind');
});

test('relay_start with every worker limited never fails with NO_WORKER_AVAILABLE: it waits and starts when one is back; relay_run still answers it', async () => {
  const s = sandbox(['w1'], { w1: ['ok'] });
  process.env.RELAY_MAX_WAIT = '1'; // relay_run's limit: not used by a background job
  s.store.markLimited('w1', s.now + 2 * H, 'five_hour');
  const fg = await toolCall('relay_run', { task: 'now', cwd: s.project });
  assert.match(fg.text, /^NO_WORKER_AVAILABLE: every worker account has reached its limit/m, 'relay_run reports it, as before');
  const id = jobId((await toolCall('relay_start', { task: 'later is fine', cwd: s.project, title: 'BG' })).text);
  const jobs = require(`${SRC}/core/jobs`);
  const run = await until(() => s.memory.listRuns().find((r) => r.jobId === id && r.status === 'waiting' && r.waitingUntil) || null);
  assert.equal(run.account, null, 'waiting, on no account');
  await sleep(2500); // well past RELAY_MAX_WAIT
  assert.equal(jobs.read(id).state, 'queued', 'still waiting, not failed');
  const poll = await toolCall('relay_poll', { job_ids: [id] });
  assert.match(poll.text, /WAITING FOR WORKER/);
  assert.doesNotMatch(poll.text, /NO_WORKER_AVAILABLE/);
  s.store.markLimited('w1', 0, '');
  const done = await until(() => (['done', 'failed'].includes(jobs.read(id).state) ? jobs.read(id) : null));
  assert.equal(done.state, 'done', done.report);
  assert.equal(done.account, 'w1');
  delete process.env.RELAY_MAX_WAIT;
});

test('a job without a worker names no account: "no worker yet (last ran on …)" in its view and relay_status, never "queued on" its old account', () => {
  const s = sandbox(['a', 'b']);
  const jobs = require(`${SRC}/core/jobs`);
  fs.mkdirSync(jobs.dir(), { recursive: true });
  const write = (id, extra) => fs.writeFileSync(jobs.jobFile(id), JSON.stringify({ id, state: 'queued', title: id, project: 'p', cwd: s.project, request: { task: 'x', cwd: s.project }, createdAt: Date.now(), provider: 'claude', ...extra }));
  // a parked job's wake whose runner is still preparing (no run file yet): the record names the session's old account
  write('wake-prep', { account: 'b', pid: process.pid });
  let v = jobs.view(jobs.read('wake-prep'), []);
  assert.equal(v.state, 'queued');
  assert.equal(v.account, null);
  assert.equal(v.lastAccount, 'b');
  assert.match(jobs.describe(v, { withReport: false }), /no worker yet \(last ran on b@x\.com\)/);
  // waiting for a worker: the run file names no account
  write('wake-wait', { account: 'b', pid: 4242 });
  v = jobs.view(jobs.read('wake-wait'), [{ pid: 4242, status: 'waiting', account: null, lastLine: 'Waiting for a free worker: every worker is busy with another job… #1 in line (priority high).', queuePos: 1 }]);
  assert.equal(v.state, 'waiting for worker');
  assert.equal(v.account, null);
  assert.equal(v.lastAccount, 'b');
  // running: the account it runs on
  v = jobs.view(jobs.read('wake-wait'), [{ pid: 4242, status: 'running', account: 'a' }]);
  assert.equal(v.state, 'running');
  assert.equal(v.account, 'a');
  assert.equal(v.lastAccount, undefined);
});

test('the panel card lists the running jobs of every project, the same ones relay_status counts; a waiting run counts on no account', async () => {
  const s = sandbox(['a', 'b']);
  s.busy('a', 1, { project: 'alpha', title: 'Alpha job', cwd: '/x/alpha' });
  s.busy('a', 1, { project: 'beta', title: 'Beta job', cwd: '/x/beta' });
  s.busy('b', 0);
  // a run waiting for a worker (as core/workers.js writes it now): no account, so no slot anywhere
  s.memory.writeRun('waiting-1', { pid: process.ppid, account: null, status: 'waiting', kind: 'worker', project: 'gamma', title: 'Gamma job' });
  const { createServer } = require(`${SRC}/server`);
  const srv = await createServer({ shell: {} });
  try {
    const token = new URL(srv.url).searchParams.get('t');
    const state = await (await fetch(`${srv.origin}/api/state`, { headers: { cookie: `relay=${token}` } })).json();
    const a = state.accounts.find((x) => x.name === 'a');
    const b = state.accounts.find((x) => x.name === 'b');
    assert.deepEqual(a.work.map((j) => j.title).sort(), ['Alpha job', 'Beta job']);
    assert.deepEqual(b.work, []);
    const { activeRuns } = require(`${SRC}/core/engine`);
    assert.equal(activeRuns().get('a'), a.work.length, 'the pick counts what the card shows');
    assert.equal(activeRuns().get('b') || 0, 0);
    assert.match(require(`${SRC}/core/workers`).statusText(), /a@x\.com \[worker\] ready .*· 2 running, 0 parked/);
  } finally {
    srv.close?.();
  }
});
