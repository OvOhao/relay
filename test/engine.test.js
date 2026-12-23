'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('./helpers/timing');
const fs = require('fs');
const os = require('os');
const path = require('path');

const FAKE = path.join(__dirname, 'fake-claude.js');

function sandbox(plan, accountNames = ['a', 'b']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-'));
  process.env.RELAY_HOME = path.join(root, 'home');
  process.env.RELAY_HUB = path.join(root, 'hub');
  process.env.FAKE_STATE = path.join(root, 'state');
  process.env.FAKE_PLAN = JSON.stringify(plan);
  process.env.RELAY_CLAUDE_CMD = JSON.stringify([process.execPath, FAKE]);
  process.env.RELAY_TICK = '0.05';
  process.env.RELAY_SLACK = '0';
  fs.mkdirSync(process.env.FAKE_STATE, { recursive: true });
  fs.mkdirSync(process.env.RELAY_HUB, { recursive: true });
  const store = require('../src/core/store');
  store.save(accountNames.map((n) => store.newAccount(n, path.join(root, 'home', 'accounts', n))));
  const { Engine } = require('../src/core/engine');
  const invocations = () =>
    fs.readFileSync(path.join(process.env.FAKE_STATE, 'invocations.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { store, engine: new Engine(), invocations, root };
}

test('limit on the first account: same session continues on the next one', async () => {
  const { store, engine, invocations } = sandbox({ a: ['limit:3600'], b: ['ok'] });
  await engine.send({ prompt: 'refactor the parser' });
  const [first, second] = invocations();
  assert.equal(first.account, 'a');
  assert.equal(first.resume, null);
  assert.equal(first.prompt, 'refactor the parser');
  assert.equal(second.account, 'b');
  assert.ok(second.resume, 'second attempt must resume the first one\'s session');
  assert.match(second.prompt, /Continue exactly where you left off/);
  const a = store.get('a');
  assert.ok(a.blockedUntil > store.nowSec() + 3500, 'a is parked until its reset time');
  assert.equal(a.blockedReason, 'five_hour');
  assert.equal(engine.status, 'idle');
  assert.equal(engine.account, 'b');
  assert.ok(engine.items.some((i) => i.kind === 'notice' && i.level === 'switch'));
});

test('limit message without a structured event (legacy text) is still recognised', async () => {
  const { store, engine, invocations } = sandbox({ a: ['limit-text:3600'], b: ['ok'] });
  await engine.send({ prompt: 'go' });
  assert.deepEqual(invocations().map((i) => i.account), ['a', 'b']);
  assert.ok(store.get('a').blockedUntil > store.nowSec() + 3500);
});

test('every account limited: waits for the earliest reset, then resumes on it', async () => {
  const { engine, invocations } = sandbox({ a: ['limit:2', 'ok'], b: ['limit:4'] });
  const t0 = Date.now();
  await engine.send({ prompt: 'long job' });
  assert.deepEqual(invocations().map((i) => i.account), ['a', 'b', 'a']);
  assert.ok(Date.now() - t0 >= 1000, 'it really waited for a to reset');
  assert.equal(invocations()[2].resume, invocations()[1].resume);
  assert.equal(engine.status, 'idle');
});

test('expired login on one account: marked needs-login, next account takes over', async (t) => {
  process.env.FAKE_SIGNED_OUT = 'a';
  t.after(() => { delete process.env.FAKE_SIGNED_OUT; });
  const { store, engine, invocations } = sandbox({ a: ['auth'], b: ['ok'] });
  await engine.send({ prompt: 'x' });
  assert.equal(store.get('a').needsLogin, true);
  store.update('a', { needsLogin: false }, { source: 'recheck' });
  const events = fs.readFileSync(path.join(store.home(), 'events.log'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map((e) => [e.account, e.source, e.needsLogin]), [['a', 'job', true], ['a', 'recheck', false]]);
  assert.equal(events[0].error, 'authentication_failed · Not logged in');
  const context = { source: 'job', jobId: 'test-auth', error: '401 Unauthorized: Bearer fake-secret' };
  store.markNeedsLogin('a', context);
  store.markNeedsLogin('a', context);
  const after = fs.readFileSync(path.join(store.home(), 'events.log'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(after.length, 3);
  assert.equal(after[2].jobId, context.jobId);
  assert.equal(after[2].error, '401 Unauthorized: [redacted]');
  assert.deepEqual(invocations().map((i) => i.account), ['a', 'b']);
});

test('auth failure in a runner that outlived its login session marks no account and stops at once', async (t) => {
  process.env.FAKE_SIGNED_OUT = 'a'; // a login status read from here would say signed out: it must not be asked
  process.env.RELAY_TEST_SESSION_GONE = '1';
  t.after(() => { delete process.env.FAKE_SIGNED_OUT; delete process.env.RELAY_TEST_SESSION_GONE; });
  const { store, engine, invocations } = sandbox({ a: ['auth'], b: ['ok'] });
  let failed;
  engine.on('failed', (e) => { failed = e; });
  await engine.send({ prompt: 'x' });
  assert.equal(failed.code, 'runner_session_gone');
  assert.deepEqual(invocations().map((i) => i.account), ['a'], 'no other account is tried from a dead session');
  assert.ok(store.load().every((a) => !a.needsLogin));
  assert.equal(fs.existsSync(path.join(store.home(), 'events.log')), false, 'no flag change');
});

test('job auth on two signed-in accounts stops with an environment action', async () => {
  const { store, engine, invocations } = sandbox({ a: ['auth'], b: ['auth'] });
  let failed;
  engine.on('failed', (e) => { failed = e; });
  await engine.send({ prompt: 'x' });
  assert.deepEqual(invocations().map((i) => i.account), ['a', 'b']);
  assert.equal(failed.code, 'job_auth_env');
  assert.match(failed.message, /account login OK/);
  assert.ok(store.load().every((a) => !a.needsLogin));
  assert.match(require('../src/core/jobs').needsAction({ code: failed.code })[0], /check its environment/);
});

test('a restarted job stops on its third failure on the same account before setting another flag', async (t) => {
  const { store, engine, invocations } = sandbox({ a: ['auth'] }, ['a']);
  process.env.FAKE_SIGNED_OUT = 'a';
  t.after(() => { delete process.env.FAKE_SIGNED_OUT; });
  const jobs = require('../src/core/jobs');
  engine.jobId = 'test-auth';
  const file = path.join(store.home(), 'jobs', engine.jobId + '.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const previous = { account: 'a', signedOut: true, reason: 'login status confirmed signed out' };
  fs.writeFileSync(file, JSON.stringify({ id: engine.jobId, state: 'running', authFailures: [previous, previous] }));
  await engine.send({ prompt: 'retry' });
  assert.equal(engine.lastError.code, 'job_auth_env');
  assert.equal(jobs.read(engine.jobId).authFailures.length, 3);
  await engine.send({ prompt: 'retry' });
  assert.equal(invocations().length, 1);
  assert.equal(store.get('a').needsLogin, false);
});

test('tool output reporting not logged in does not start account failover', async () => {
  const { store, engine, invocations } = sandbox({ a: ['auth-tool'] });
  await engine.send({ prompt: 'x' });
  assert.equal(invocations().length, 1);
  assert.equal(store.get('a').needsLogin, false);
  assert.ok(!engine.items.some((item) => item.code === 'job_auth_env'));
});

test('a context-length error is not mistaken for an account limit', async () => {
  const { store, engine, invocations } = sandbox({ a: ['context-limit'], b: ['ok'] });
  await engine.send({ prompt: 'x' });
  assert.equal(invocations().length, 1);
  assert.equal(engine.status, 'error');
  assert.equal(store.get('a').blockedUntil, 0);
});

test('follow-up message sticks to the account that is working', async () => {
  const { engine, invocations } = sandbox({ a: ['limit:3600'], b: ['ok', 'ok'] });
  await engine.send({ prompt: 'one' });
  await engine.send({ prompt: 'two' });
  assert.deepEqual(invocations().map((i) => i.account), ['a', 'b', 'b']);
  assert.equal(invocations()[2].prompt, 'two');
  assert.equal(invocations()[2].resume, invocations()[1].resume);
});

test('no usable account is a clear error, not a hang', async () => {
  const { engine } = sandbox({}, []);
  await engine.send({ prompt: 'x' });
  assert.equal(engine.status, 'error');
  assert.match(engine.items.at(-1).text, /No usable account/);
});

test('stop() kills a running attempt', async () => {
  const { engine, invocations } = sandbox({ a: ['hang'] });
  const p = engine.send({ prompt: 'x' });
  await T.until(() => { try { return engine.running && invocations().length; } catch { return false; } }).catch(() => {}); // the fake worker runs
  assert.equal(engine.running, true);
  engine.stop();
  await p;
  assert.equal(engine.status, 'idle');
  assert.equal(engine.running, false);
  assert.ok(engine.items.some((i) => i.text === 'Stopped.'));
});

test('parseReset handles the formats Claude Code prints', () => {
  const { parseReset, looksLikeLimit } = require('../src/core/parse');
  const now = new Date(2026, 9, 8, 10, 0, 0).getTime() / 1000; // Thu 8 Oct 2026 10:00 local
  assert.equal(parseReset('Claude AI usage limit reached|1760000000', now), 1760000000);
  const at = (s) => new Date(parseReset(s, now) * 1000);
  assert.equal(at("You've hit your session limit · resets 3pm").getHours(), 15);
  assert.equal(at("You've hit your session limit · resets 3pm").getDate(), 8);
  assert.equal(at('5-hour limit reached ∙ resets 9:30am').getDate(), 9); // 9:30am already passed today
  assert.equal(at('limit reached ∙ resets Oct 12, 4am').getDate(), 12);
  assert.equal(parseReset('no time in here', now), null);
  assert.ok(looksLikeLimit("You've hit your weekly limit"));
  assert.ok(!looksLikeLimit('Context limit reached · /compact'));
});

test('Claude worker selects shared context per invocation on the same account', async () => {
  const { store, engine, root, invocations } = sandbox({ a: ['ok'] }, ['a']);
  const setup = require('../src/core/setup');
  const project = require('../src/core/project');
  const hub = setup.hubDir();
  const dir = store.get('a').configDir;
  for (const skill of ['one', 'two']) {
    fs.mkdirSync(path.join(hub, 'skills', skill), { recursive: true });
    fs.writeFileSync(path.join(hub, 'skills', skill, 'SKILL.md'), skill);
  }
  fs.writeFileSync(path.join(hub, 'CLAUDE.md'), 'global');
  fs.writeFileSync(path.join(hub, 'settings.json'), JSON.stringify({ enabledPlugins: { 'one@market': true, 'two@market': true } }));
  setup.prepareConfigDir(dir);
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'global');
  fs.writeFileSync(path.join(root, 'CLAUDE.local.md'), 'additional project rule');
  fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ mcpServers: { allowed: {}, other: {} } }));
  fs.mkdirSync(path.join(root, '.relay'));
  fs.writeFileSync(path.join(root, '.relay', 'project.json'), JSON.stringify({ worker_skills: ['one'], worker_plugins: ['two@market'], worker_mcp: ['allowed'] }));
  const { config } = project.loadConfig(root);
  await engine.send({ prompt: 'go', cwd: root, workerConfig: config });
  await engine.send({ prompt: 'go', cwd: root });
  const [filtered, ordinary] = invocations();
  assert.deepEqual(filtered.settings.skillOverrides, { two: 'off' });
  assert.deepEqual(filtered.settings.enabledPlugins, { 'one@market': false });
  assert.deepEqual(filtered.settings.claudeMdExcludes, [hub, root].map(folder => path.join(folder, 'CLAUDE.md').split(path.sep).join('/')));
  assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), 'global');
  assert.equal(filtered.strictMcp, true);
  assert.deepEqual(filtered.mcpNames, ['allowed']);
  assert.equal(ordinary.strictMcp, false);
  assert.equal(ordinary.settings.skillOverrides, undefined);
  for (const field of ['worker_skills', 'worker_plugins', 'worker_mcp']) {
    assert.throws(() => require('../src/core/worker-context')({ configDir: dir }, { [field]: ['typo'] }, root), new RegExp(field + '.*typo'));
  }
  const empty = require('../src/core/worker-context')({ configDir: dir }, { worker_mcp: [] }, root);
  assert.deepEqual(JSON.parse(fs.readFileSync(empty.mcpFile)), { mcpServers: {} });
  empty.cleanup();
  assert.equal(fs.existsSync(empty.mcpFile), false);
  fs.writeFileSync(path.join(hub, 'CLAUDE.md'), 'revised');
  fs.utimesSync(path.join(hub, 'CLAUDE.md'), 1, 1);
  setup.syncSharedFiles(dir);
  assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), 'revised');
  fs.unlinkSync(path.join(hub, 'CLAUDE.md'));
  setup.syncSharedFiles(dir);
  assert.equal(fs.existsSync(path.join(dir, 'CLAUDE.md')), false);
  fs.writeFileSync(path.join(hub, 'CLAUDE.md'), 'hub rules');
  setup.syncSharedFiles(dir);
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'account rules');
  fs.unlinkSync(path.join(hub, 'CLAUDE.md'));
  setup.syncSharedFiles(dir);
  assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), 'account rules');
  fs.writeFileSync(path.join(root, '.relay', 'project.json'), '{"worker_skills":["../escape"]}');
  assert.match(project.loadConfig(root).error, /worker_skills must be a list of names/);
});

test('a follow-up pinned by shared email waits for the first registered worker and only falls back by request', async () => {
  const { store, root } = sandbox({}, ['old', 'current', 'other']);
  const email = 'worker@example.com';
  for (const name of ['old', 'current']) {
    store.update(name, { email });
    store.markLimited(name, store.nowSec() + 3600, 'seven_day');
  }
  const workers = require('../src/core/workers');
  const { childRequest } = require('../src/core/followup');
  const run = opts => workers.runWorker(childRequest({ task: 'review', read_only: true, account: email, ...opts }, { cwd: root }));
  assert.match(workers.statusText(), /\(current\) \[duplicate of old\] no new jobs .*relay remove current/);
  const waiting = await run({});
  assert.equal(waiting.code, 'busy');
  assert.match(waiting.text, /waiting for worker@example\.com — limited until/);
  assert.equal((await run({ account_fallback: true })).accountName, 'other');
  store.markLimited('current', 0, '');
  assert.equal((await run({})).code, 'busy', 'a second folder cannot bypass the limit');
  store.markLimited('old', 0, '');
  assert.equal((await run({})).accountName, 'old');
  assert.match((await run({ account: 'current' })).text, /duplicate login.*old/);
  assert.deepEqual(store.matchingAccounts([{ name: 'alias', email }, { name: email }], email), [{ name: email }]);
});

test('a login refresh reveals a duplicate mid-job: its slot stays occupied and its next turn stays on that folder', async () => {
  const { store, engine, root, invocations } = sandbox({}, ['legacy', 'local']);
  const { Engine } = require('../src/core/engine');
  store.update('legacy', { configDir: path.join(root, '.baton', 'accounts', 'legacy') });
  store.update('local', { email: 'user@example.com' });
  engine.filter = store.isWorker;
  engine.maxPerAccount = 1;
  engine.account = 'legacy';
  const next = new Engine();
  next.maxPerAccount = 1;
  engine.prepare = () => {
    store.update('legacy', { email: ' USER@EXAMPLE.com ' });
    assert.equal(store.get('legacy').duplicateOf, 'local');
    assert.deepEqual(store.load().filter(store.acceptsJobs).map(a => a.name), ['local']);
    try {
      assert.equal(next._pick('legacy')?.name, undefined, 'no free slot for the same login');
      assert.ok(next.ticket);
    } finally { next._unreserve(); }
  };
  await engine.send({ prompt: 'start' });
  assert.equal(engine.status, 'idle', engine.lastError?.message);
  const session = engine.sessionId;
  assert.ok(session);
  await engine.send({ prompt: 'finish' });
  assert.equal(engine.status, 'idle', engine.lastError?.message);
  next.account = 'legacy';
  await next.send({ prompt: 'new job' });
  assert.deepEqual(invocations().map(i => i.account), ['legacy', 'legacy', 'local']);
  assert.equal(invocations()[1].resume, session);
});

test('a model rejection identifies the account and model and retries only by opt-in', async () => {
  for (const fallback of [false, true]) {
    const { engine, invocations } = sandbox({ a: ['model-denied'], b: ['ok'] });
    engine.pinned = 'a';
    engine.accountFallback = fallback;
    engine.model = 'new-model';
    await engine.send({ prompt: 'review' });
    if (!fallback) assert.equal(engine.lastError?.message, 'account a has no access to model new-model');
    assert.deepEqual(invocations().map(i => i.account), fallback ? ['a', 'b'] : ['a']);
  }
});

test('a background pin waits through sign-out and pause, then starts on the matching worker', async () => {
  const { engine, store, invocations } = sandbox({ b: ['ok'] });
  store.update('b', { needsLogin: true });
  engine.pinned = 'b';
  engine.maxPerAccount = 3;
  engine.busyPollMs = 10;
  const reasons = [];
  engine.on('state', state => {
    if (state.status !== 'waiting') return;
    reasons.push(engine.pinReason);
    if (engine.pinReason.endsWith('signed out')) store.update('b', { needsLogin: false, acceptsJobs: false });
    else store.setTakesJobs('b', true);
  });
  await engine.send({ prompt: 'review' });
  assert.deepEqual(reasons, ['waiting for b — signed out', 'waiting for b — paused']);
  assert.deepEqual(invocations().map(i => i.account), ['b']);
});

test('a usage limit during a pinned background turn waits for reset unless fallback was requested', async () => {
  for (const fallback of [false, true]) {
    const { engine, store, invocations } = sandbox({ a: ['limit:3600', 'ok'], b: ['ok'] });
    engine.pinned = 'a';
    engine.accountFallback = fallback;
    engine.busyPollMs = 10;
    const reasons = [];
    engine.on('state', state => {
      if (state.status === 'waiting') {
        reasons.push(engine.pinReason);
        store.markLimited('a', 0, '');
      }
    });
    await engine.send({ prompt: 'check parser' });
    assert.deepEqual(invocations().map(i => i.account), ['a', fallback ? 'b' : 'a']);
    if (!fallback) assert.match(reasons[0], /limited until/);
  }
});

test('a pinned job holds on its account with the reported authentication error', async () => {
  for (const [failure, reason] of [['auth', /auth error/]]) {
    const { engine, invocations } = sandbox({ a: [failure], b: ['ok'] });
    engine.pinned = 'a';
    engine.model = 'sonnet';
    let waiting;
    engine.on('state', state => {
      if (state.status === 'waiting' && !waiting) {
        waiting = engine.pinReason;
        queueMicrotask(() => engine.stop());
      }
    });
    await engine.send({ prompt: 'review' });
    assert.match(waiting, reason);
    assert.deepEqual(invocations().map(i => i.account), ['a']);
  }
});

test('a pinned job stops retrying its account after the third authentication error', async () => {
  const { store, engine, invocations } = sandbox({ a: ['auth'], b: ['ok'] });
  engine.pinned = 'a';
  engine.jobId = 'test-pinned-auth';
  const file = path.join(store.home(), 'jobs', engine.jobId + '.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const previous = { account: 'a', signedOut: false, reason: 'auth error in job environment, account login OK' };
  fs.writeFileSync(file, JSON.stringify({ id: engine.jobId, state: 'running', authFailures: [previous, previous] }));
  await engine.send({ prompt: 'review' });
  assert.equal(engine.lastError?.code, 'job_auth_env');
  assert.deepEqual(invocations().map(i => i.account), ['a']);
});
