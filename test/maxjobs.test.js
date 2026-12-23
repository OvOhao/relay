'use strict';
// One worker account's own maximum of jobs at once (accounts.json `maxJobs`, 1 to 6; absent = Settings' jobsPerWorker,
// which stays at most 3): honoured by the pick (fill-first spread included), scaled by the quota cap, by a pinned
// account, shown by relay_status and the panel, set through the panel's API (validated) or `relay max-jobs`.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');

const FAKE = path.join(__dirname, 'fake-claude.js');
const SRC = path.join(__dirname, '..', 'src');
const H = 3600;
const D = 24 * H;

let release = () => {};
test.afterEach(() => release());

// accounts: [[name, extra]]; usage: { name: [week % used, week resets in s] } (default: a quiet week, cap = its max)
function sandbox(accounts, usage = {}, { jobsPerWorker = 3 } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-maxjobs-test-')));
  Object.assign(process.env, {
    RELAY_HOME: path.join(root, 'home'), RELAY_HUB: path.join(root, 'hub'), FAKE_STATE: path.join(root, 'state'),
    FAKE_PLAN: '{}', RELAY_CLAUDE_CMD: JSON.stringify([process.execPath, FAKE]), RELAY_TICK: '0.05', RELAY_SLACK: '0',
  });
  delete process.env.RELAY_TAKEOVER;
  fs.mkdirSync(process.env.FAKE_STATE, { recursive: true });
  fs.mkdirSync(process.env.RELAY_HUB, { recursive: true });
  const store = require(`${SRC}/core/store`);
  store.save([['lead', { desktop: true }], ...accounts].map(([n, extra = {}]) => ({ ...store.newAccount(n, path.join(root, 'home', 'accounts', n), `${n}@x.com`), ...extra })));
  store.saveSettings({ jobsPerWorker });
  const now = store.nowSec();
  const cache = {};
  for (const [n] of accounts) {
    const [pct, inSec] = usage[n] || [10, 3 * D];
    cache[n] = { at: Date.now(), okAt: Date.now(), data: { session: { label: 'Current session', pct: 10, resetsAt: now + 2 * H }, week: { label: 'Current week (all models)', pct, resetsAt: now + inSec }, others: [] } };
  }
  fs.mkdirSync(process.env.RELAY_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.RELAY_HOME, 'usage.json'), JSON.stringify(cache));
  const { Engine } = require(`${SRC}/core/engine`);
  const engines = [];
  // a job's pick that keeps its reservation (as a running job would), so picks add up
  const job = ({ pinned = null, provider = 'claude' } = {}) => {
    const e = new Engine();
    e.provider = provider;
    e.filter = (x) => store.isWorker(x);
    e.maxPerAccount = store.jobsPerWorker();
    if (pinned) e.pinned = pinned;
    engines.push(e);
    const a = e._pick(pinned);
    return typeof a === 'symbol' ? 'BUSY' : a ? a.name : null;
  };
  release = () => { for (const e of engines.splice(0)) e._unreserve(); };
  return { root, store, now, job };
}

test('accounts.json maxJobs: 1 to 6, else the global jobsPerWorker (still at most 3)', () => {
  const s = sandbox([['a', { maxJobs: 4 }], ['b'], ['c', { maxJobs: 9 }], ['d', { maxJobs: '5' }], ['e', { maxJobs: 0 }]], {}, { jobsPerWorker: 2 });
  const st = s.store;
  assert.equal(st.MAX_JOBS_PER_ACCOUNT, 6);
  assert.equal(st.MAX_JOBS_PER_WORKER, 3, 'the global default keeps its limit');
  st.saveSettings({ jobsPerWorker: 5 });
  assert.equal(st.jobsPerWorker(), 3);
  st.saveSettings({ jobsPerWorker: 2 });
  assert.deepEqual(['a', 'b', 'c', 'd', 'e'].map((n) => st.maxJobsOf(st.get(n))), [4, 2, 2, 5, 2]);
  assert.deepEqual([1, 6, 7, 2.5, 'x', null].map(st.cleanMaxJobs), [1, 6, null, null, null, null]);
});

test('the quota cap scales with the account\'s own maximum: >=10 %/day max, 5-10 max-1 (at least 1), <5 one, week >=95% none', () => {
  const { dailyCap } = require(`${SRC}/core/engine`);
  const now = 1_800_000_000;
  const cap = (pct, max) => dailyCap({ week: { pct, resetsAt: now + 2 * D } }, now, max).cap;
  // over 2 days: 80% used = 10 %/day, 85% = 7.5, 92% = 4
  assert.deepEqual([cap(80, 4), cap(85, 4), cap(92, 4), cap(96, 4)], [4, 3, 1, 0]);
  assert.deepEqual([cap(80, 6), cap(85, 6), cap(92, 6)], [6, 5, 1]);
  assert.deepEqual([cap(80, 3), cap(85, 3), cap(92, 3)], [3, 2, 1], 'the global 3: as before');
  assert.deepEqual([cap(80, 1), cap(85, 1), cap(92, 1)], [1, 1, 1]);
  assert.equal(dailyCap(null, now, 4).cap, 2, 'unknown usage: 2');
  assert.equal(dailyCap(null, now, 4).max, 4, 'the maximum it was worked out from');
});

test('the pick honours each account\'s own maximum and still fills first: everyone one job, then two, ...; a takes its 4th last', () => {
  const s = sandbox([['a', { maxJobs: 4 }], ['b']]);
  const got = [];
  for (let i = 0; i < 8; i++) got.push(s.job());
  assert.deepEqual(got.slice(0, 6).sort(), ['a', 'a', 'a', 'b', 'b', 'b'], 'one each, two each, three each');
  assert.equal(got[6], 'a', 'b is at the global 3: a takes its 4th');
  assert.equal(got[7], 'BUSY', 'and no 5th');
  const { activeRuns } = require(`${SRC}/core/engine`);
  assert.equal(activeRuns().get('a'), 4);
  assert.equal(activeRuns().get('b'), 3);
});

test('a quota that allows less lowers an own maximum too: 4 at 7.5 %/day runs 3', () => {
  const s = sandbox([['a', { maxJobs: 4 }]], { a: [85, 2 * D] });
  assert.deepEqual([s.job(), s.job(), s.job(), s.job()], ['a', 'a', 'a', 'BUSY']);
});

test('weekly pacing defaults on, applies per account, and off never overrides a provider limit', () => {
  const { store, job, now } = sandbox([['a', { maxJobs: 4 }], ['b']], { a: [95, 2 * D], b: [92, 2 * D] });
  const { workerCaps, ticketAccount } = require('../src/core/engine');
  const { statusText } = require('../src/core/workers');
  const options = { load: new Map(), parked: new Map(), cache: require('../src/core/usage').readCache(), now, max: 3 };
  const ready = () => store.load().filter(a => store.acceptsJobs(a) && store.isReady(a));
  const caps = () => Array.from(workerCaps(ready(), options).values(), c => c.cap);
  assert.deepEqual(caps(), [0, 1]);
  assert.equal(ticketAccount({}, ready(), options).name, 'b');
  store.setWeeklyPacing('a', false);
  assert.deepEqual(caps(), [4, 1]);
  assert.equal(ticketAccount({ preferred: 'a' }, ready(), options).name, 'a');
  assert.deepEqual(Array.from({ length: 5 }, () => job()).sort(), ['a', 'a', 'a', 'a', 'b']);
  assert.equal(job(), 'BUSY');
  const line = statusText().split('\n').find(l => l.includes('a@x.com'));
  assert.match(line, /weekly pacing off · full: 4 of 4 jobs/);
  assert.doesNotMatch(line, /daily spare|→ cap/);
  assert.match(statusText(), /b@x.com .*daily spare .* → cap 1/);
  release();
  store.markLimited('a', now + D, 'seven_day');
  assert.deepEqual(ready().map(a => a.name), ['b']);
  assert.deepEqual([job(), job()], ['b', 'BUSY']);
  assert.match(statusText(), /a@x.com .*limited until .*weekly pacing off/);
  store.markLimited('a', 0, '');
  release();
  assert.deepEqual(caps(), [4, 1]);
  store.setWeeklyPacing('a', true);
  assert.deepEqual(caps(), [0, 1]);
});

test('a waiting runner retries its pick using the updated pacing setting', async () => {
  const { store, job, root } = sandbox([['a']], { a: [95, 2 * D] });
  assert.equal(job(), 'a'); // only worker, last resort
  const runner = new (require('../src/core/engine').Engine)();
  runner.filter = store.isWorker;
  runner.maxPerAccount = store.jobsPerWorker();
  runner.busyPollMs = 5;
  runner.busyWaitSec = 3;
  const reasons = [];
  runner.on('state', state => {
    if (state.status !== 'waiting') return;
    reasons.push(state.waitingFor);
    store.setWeeklyPacing('a', false);
  });
  await runner.send({ prompt: 'work', cwd: root, hidden: true });
  assert.deepEqual(reasons, ['pacing']);
  assert.equal(runner.account, 'a');
  assert.equal(runner.status, 'idle');
});

test('with pacing off a provider reading blocks an exhausted Codex worker until reset', async t => {
  const { store, job, now } = sandbox([['cx', { provider: 'codex', weeklyPacing: false }]]);
  const resetsAt = now + D;
  const codex = require('../src/core/backends/codex');
  t.mock.method(codex, 'readUsage', async () => ({ data: { week: { pct: 100, resetsAt } } }));
  await require('../src/core/usage').refresh('cx', { recheck: true });
  assert.equal(store.get('cx').blockedUntil, resetsAt);
  assert.equal(job({ provider: 'codex' }), null);
  t.mock.method(Date, 'now', () => (resetsAt + 1) * 1000);
  assert.equal(job({ provider: 'codex' }), 'cx');
});

test('weekly-pacing CLI persists Codex and Claude settings, including with no usage reading', () => {
  const { store } = sandbox([['cx', { provider: 'codex' }], ['a']]);
  const cli = (...args) => spawnSync(process.execPath, [path.join(SRC, 'cli.js'), ...args], { encoding: 'utf8' });
  for (const name of ['cx', 'a']) {
    assert.equal(cli('weekly-pacing', name, 'off').status, 0);
    assert.equal(store.get(name).weeklyPacing, false);
    assert.match(cli('list').stdout, new RegExp(name + ' .*weekly pacing off'));
    assert.equal(require('../src/core/engine').workerCaps([store.get(name)], { cache: {} }).get(name).cap, 3);
    assert.equal(cli('weekly-pacing', name, 'on').status, 0);
    assert.equal(store.get(name).weeklyPacing, true);
  }
  for (const args of [['a', 'no'], ['missing', 'on'], ['lead', 'off']]) assert.equal(cli('weekly-pacing', ...args).status, 1);
});

test('a pinned account goes up to its own maximum whatever its quota cap, and waits after that', () => {
  const s = sandbox([['a', { maxJobs: 4 }], ['b']], { a: [92, 2 * D] }); // a: 4 %/day, quota cap 1
  assert.deepEqual([1, 2, 3, 4, 5].map(() => s.job({ pinned: 'a' })), ['a', 'a', 'a', 'a', 'BUSY']);
  release();
  // without its own maximum: the global 3
  s.store.setMaxJobs('a', 'default');
  assert.equal(s.store.get('a').maxJobs, undefined, 'the field is gone from accounts.json');
  assert.deepEqual([1, 2, 3, 4].map(() => s.job({ pinned: 'a' })), ['a', 'a', 'a', 'BUSY']);
});

test('relay_status: each worker\'s maximum and where it comes from; full at its own number', () => {
  const s = sandbox([['a', { maxJobs: 4 }], ['b']]);
  for (let i = 0; i < 7; i++) s.job();
  const text = require(`${SRC}/core/workers`).statusText();
  assert.match(text, /a@x\.com \[worker\] ready .*· 4 running, 0 parked · daily spare .* → cap 4 .*· full: 4 of 4 jobs · max 4 at once \(its own setting\) · tier 1/);
  assert.match(text, /b@x\.com \[worker\] ready .*· 3 running, 0 parked · .*· full: 3 of 3 jobs · max 3 at once \(Settings\) · tier 1/);
  // a limited account still shows its maximum
  s.store.markLimited('a', s.now + H, 'five_hour');
  assert.match(require(`${SRC}/core/workers`).statusText(), /a@x\.com \[worker\] limited until .* \(up to 4 at once\) · max 4 at once \(its own setting\)/);
});

test('the panel API: max-jobs 1 to 6 or default, refused for a bad value and for the leader while it takes no jobs; the panel state shows it', async () => {
  const s = sandbox([['w1'], ['w2', { maxJobs: 5 }]]);
  const { createServer } = require(`${SRC}/server`);
  const srv = await createServer({ shell: {} });
  const token = new URL(srv.url).searchParams.get('t');
  const api = async (p, body) => {
    const res = await fetch(`${srv.origin}${p}`, body === undefined ? { headers: { cookie: `relay=${token}` } } : { method: 'POST', headers: { cookie: `relay=${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, ...(await res.json()) };
  };
  try {
    const r = await api('/api/accounts/max-jobs', { name: 'w1', maxJobs: 4 });
    assert.equal(r.status, 200);
    assert.deepEqual([r.maxJobs, r.maxJobsEff], [4, 4]);
    assert.equal(s.store.get('w1').maxJobs, 4, 'stored on the account in accounts.json');
    for (const bad of [0, 7, 2.5, 'many', -1]) assert.equal((await api('/api/accounts/max-jobs', { name: 'w1', maxJobs: bad })).status, 400, `refused: ${bad}`);
    assert.equal(s.store.get('w1').maxJobs, 4, 'a refused value changes nothing');
    assert.equal((await api('/api/accounts/max-jobs', { name: 'nobody', maxJobs: 2 })).status, 400);
    const lead = await api('/api/accounts/max-jobs', { name: 'lead', maxJobs: 2 });
    assert.equal(lead.status, 400, 'the leader takes no jobs while its switch is off');
    assert.match(lead.error || JSON.stringify(lead), /Leader takes jobs too/);
    await api('/api/accounts/takes-jobs', { name: 'lead', on: true });
    assert.equal((await api('/api/accounts/max-jobs', { name: 'lead', maxJobs: 2 })).maxJobs, 2, 'with it on, the leader has one too');

    const state = await api('/api/state');
    const by = (n) => state.accounts.find((a) => a.name === n);
    assert.deepEqual([by('w1').maxJobs, by('w1').maxJobsEff, by('w1').cap.max, by('w1').cap.cap], [4, 4, 4, 4]);
    assert.deepEqual([by('w2').maxJobs, by('w2').maxJobsEff], [5, 5]);
    const toggle = (name, on) => api('/api/accounts/takes-jobs', { name, on });
    assert.equal((await toggle('w2', 'false')).status, 400);
    assert.equal((await toggle('unknown', false)).status, 400);
    assert.equal((await toggle('w2', false)).status, 200);
    assert.equal(s.store.get('w2').acceptsJobs, false);
    const cleared = await api('/api/accounts/max-jobs', { name: 'w2', maxJobs: null });
    assert.deepEqual([cleared.maxJobs, cleared.maxJobsEff], [null, 3], 'back to Settings');
    assert.equal(s.store.get('w2').maxJobs, undefined);
  } finally {
    srv.close?.();
  }
});

test('the panel control: "Up to N jobs" between − and + on each worker card (next to the tier), bounded 1 to 6, its own value marked', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'app.js'), 'utf8');
  const from = src.indexOf('const MAX_JOBS = 6;');
  const to = src.indexOf('function workerControls(a)');
  assert.ok(from > 0 && to > from, 'the control is defined before the worker controls');
  assert.match(src.slice(to, src.indexOf('function leaderSwitch')), /tierSeg\(a\), maxJobsCtl\(a\)/, 'right after the tier buttons');
  const h = (tag, attrs, ...kids) => ({ tag, attrs: attrs || {}, kids: kids.flat().filter((k) => k != null) });
  const ctx = { h, t: (k, ...a) => (k === 'max_jobs' ? `最多 ${a[0]} 个任务` : k), out: null };
  vm.runInNewContext(`${src.slice(from, to)}\nout = { maxJobsCtl, MAX_JOBS };`, ctx);
  const { maxJobsCtl } = ctx.out;
  const btns = (el) => el.kids.filter((k) => k.tag === 'button');
  const text = (el) => el.kids.find((k) => k.tag === 'span').kids[0];
  const four = maxJobsCtl({ name: 'w1', maxJobs: 4, maxJobsEff: 4 });
  assert.equal(text(four), '最多 4 个任务');
  assert.match(four.attrs.class, /\bown\b/);
  assert.deepEqual(btns(four).map((b) => [b.attrs['data-act'], b.attrs['data-n'], !!b.attrs.disabled]), [['max-jobs', '3', false], ['max-jobs', '5', false]]);
  const global = maxJobsCtl({ name: 'w2', maxJobs: null, maxJobsEff: 3 });
  assert.doesNotMatch(global.attrs.class, /\bown\b/);
  assert.equal(text(global), '最多 3 个任务');
  assert.deepEqual(btns(maxJobsCtl({ name: 'x', maxJobs: 1, maxJobsEff: 1 })).map((b) => !!b.attrs.disabled), [true, false], 'no fewer than 1');
  assert.deepEqual(btns(maxJobsCtl({ name: 'x', maxJobs: 6, maxJobsEff: 6 })).map((b) => !!b.attrs.disabled), [false, true], 'no more than 6');
  // both languages, and the action posts to the API
  assert.equal((src.match(/max_jobs: \(n\) =>/g) || []).length, 2);
  assert.match(src, /'max-jobs': guard\(async \(el\) => \{[\s\S]*?api\('\/api\/accounts\/max-jobs', \{ name: a\.name, maxJobs: n \}\)/);
});

test('relay max-jobs <name> <n|default> sets it from the terminal; a bad value is refused', () => {
  const s = sandbox([['w1']]);
  const run = (...args) => spawnSync(process.execPath, [path.join(SRC, 'cli.js'), 'max-jobs', ...args], { env: process.env, encoding: 'utf8' });
  const ok = run('w1', '4');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /w1: up to 4 jobs at once \(its own setting\)/);
  assert.equal(s.store.get('w1').maxJobs, 4);
  const bad = run('w1', '8');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /whole number from 1 to 6/);
  assert.equal(s.store.get('w1').maxJobs, 4);
  const back = run('w1', 'default');
  assert.match(back.stdout, /w1: up to 3 jobs at once \(Settings' value\)/);
  assert.equal(s.store.get('w1').maxJobs, undefined);
});

test('a job waits for its paused pinned worker, and the CLI validates changes', () => {
  const s = sandbox([['a'], ['b']]);
  const run = (...args) => spawnSync(process.execPath, [path.join(SRC, 'cli.js'), 'takes-jobs', ...args], { encoding: 'utf8' }).status;
  assert.equal(run('a', 'off'), 0);
  assert.equal(s.job({ pinned: 'a' }), 'BUSY');
  assert.match(require(`${SRC}/core/workers`).statusText(), /a@x.com \[worker\] paused \(takes no jobs\)/);
  for (const args of [['a'], ['a', 'false'], ['a', 'on', 'extra'], ['unknown', 'on']]) assert.equal(run(...args), 1);
  assert.equal(run('a', 'on'), 0);
  assert.equal(s.job({ pinned: 'a' }), 'a');
});

test('a pause stops new jobs only: a run already on the account keeps it for its later sends, even with every worker paused', async () => {
  const s = sandbox([['a'], ['b']]);
  const { Engine } = require(`${SRC}/core/engine`);
  const e = new Engine();
  e.filter = (x) => s.store.isWorker(x);
  e.maxPerAccount = s.store.jobsPerWorker();
  await e.send({ prompt: 'work', cwd: s.root, hidden: true });
  const first = e.account;
  assert.ok(['a', 'b'].includes(first), 'the first send ran on a worker');
  const other = first === 'a' ? 'b' : 'a';
  s.store.setTakesJobs(first, false);
  assert.equal(s.job(), other, 'a new job goes to the other worker');
  release();
  await e.send({ prompt: 'note', cwd: s.root, hidden: true });
  assert.equal(e.account, first, 'the running job\'s next send stays on its paused account');
  s.store.setTakesJobs(other, false);
  assert.equal(s.job(), 'BUSY', 'every worker paused: a new job waits');
  release();
  await e.send({ prompt: 'again', cwd: s.root, hidden: true });
  assert.equal(e.account, first, 'and the running job still continues there');
  assert.equal(e.allPaused, false);
  const fresh = new Engine();
  fresh.filter = (x) => s.store.isWorker(x);
  fresh.maxPerAccount = s.store.jobsPerWorker();
  fresh.account = first; // a wake that would prefer it: a new engine holds nothing
  assert.equal(typeof fresh._pick(first), 'symbol', 'BUSY: it waits as paused');
  assert.equal(fresh.allPaused, true);
  fresh._unreserve();
});

test('a limited worker card has an accessible takes-jobs switch and leaves the reset time to the status line and usage bar', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'app.js'), 'utf8');
  const ctx = {
    h: (tag, attrs, ...kids) => ({ tag, attrs, kids }), t: (key, value) => value || key,
    tierSeg: () => null, maxJobsCtl: () => null, icon: () => null, fmtTime: String,
  };
  vm.runInNewContext(src.slice(src.indexOf('function switchBtn('), src.indexOf('\n}', src.indexOf('function switchBtn(')) + 2), ctx);
  vm.runInNewContext(src.slice(src.indexOf('function workerControls('), src.indexOf('function leaderSwitch(')), ctx);
  const card = ctx.workerControls({ worker: true, name: 'worker', status: 'limited', acceptsJobs: false, blockedUntil: 12345 });
  const toggle = card.kids.find(k => k?.attrs?.['data-act'] === 'takes-jobs');
  assert.equal(toggle.attrs.role, 'switch');
  assert.equal(String(toggle.attrs['aria-checked']), 'false');
  assert.equal(toggle.attrs['data-name'], 'worker');
  assert.ok(!JSON.stringify(card).includes('12345'), 'not repeated beside the switches');
});

test('Codex workers share four reservations across accounts', () => {
  const s = sandbox([['cx1', { provider: 'codex', maxJobs: 3, weeklyPacing: false }], ['cx2', { provider: 'codex', maxJobs: 3 }]], { cx1: [97, 3 * D] });
  const picks = Array.from({ length: 5 }, () => s.job({ provider: 'codex' }));
  assert.deepEqual(picks.slice(0, 4).sort(), ['cx1', 'cx1', 'cx2', 'cx2']);
  assert.equal(picks[4], 'BUSY');
});
