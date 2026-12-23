'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const jobs = require('../src/core/jobs');
const memory = require('../src/core/memory');
const docs = require('../src/core/task-doc');
const store = require('../src/core/store');
const lock = require('../src/core/fslock');
const retention = require('../src/core/retention');

const DAY = 86400e3;
const now = Date.now();
const old = now - 31 * DAY;
const read = file => fs.readFileSync(file, 'utf8');
function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-retention-')));
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const env = {
    RELAY_HOME: path.join(root, 'home'), RELAY_HUB: path.join(root, 'hub'), RELAY_TAKEOVER: '', RELAY_LEADER: '',
    RELAY_CODEX_CMD: JSON.stringify([process.execPath, path.join(__dirname, 'fake-codex.js')]),
  };
  const previous = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const k of Object.keys(env)) {
      if (previous[k] === undefined) delete process.env[k];
      else process.env[k] = previous[k];
    }
    return fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10 });
  });
  const job = (id, extra = {}) => {
    const j = { id, cwd, state: 'done', title: 'Fix parser', ownerLeader: 'claude', provider: 'codex', model: 'm1',
      account: 'worker', createdAt: old - 500, finishedAt: old, request: { thread: 'parser', task: 'Add tests' },
      report: 'Result here. ' + 'A'.repeat(5000), ...extra };
    lock.writeJson(jobs.jobFile(id), j);
    fs.writeFileSync(jobs.logFile(id), 'log');
    return j;
  };
  return { cwd, job, home: store.home() };
}

function run(script, args, input) {
  const child = spawnSync(process.execPath, [path.resolve(__dirname, '../src', script), ...args], { input, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  return child.stdout;
}

test('real task archives keep the newest three versions per document and preserve current overflow', t => {
  const { job } = sandbox(t);
  const files = [];
  for (const thread of ['alpha', '非英文']) {
    const j = job(jobs.newId(), { request: { thread, task: 'Keep this goal' } });
    for (let i = 0; i < 26; i++) docs.event(j, 'done', '', {}, 'event-' + i);
    const file = docs.location(j);
    const history = file.slice(0, -3) + '.history.md';
    assert.match(read(history), /event-0/);
    const overflow = '\n## 完整条目\n- current question\n- current decision\n';
    fs.appendFileSync(history, overflow);
    files.push({ file, history, overflow, current: read(file), metadata: read(file.slice(0, -3) + '.json') });
  }
  const r = jobs.prune(now);
  assert.equal(r.histories, 2);
  for (const { file, history, overflow, current, metadata } of files) {
    assert.deepEqual(read(history).match(/event-\d+/g), ['event-3', 'event-4', 'event-5']);
    assert.ok(docs.read(file, true).endsWith(overflow));
    assert.equal(read(file), current);
    assert.equal(read(file.slice(0, -3) + '.json'), metadata);
  }
});

test('a multi-line update counts once when new versions follow a legacy archive', () => {
  const legacy = '- first\n- second\n- third\n';
  const version = '### 2026-01-01T00:00:00.000Z\n- log item\n- index item\n';
  const next = '### 2026-01-02T00:00:00.000Z\n- new log item\n';
  assert.equal(docs.trimHistory(legacy + version + next, 3), '- third\n' + version + next);
  assert.equal(docs.trimHistory(legacy + version + next, 1), next);
});

test('settings override both defaults, enforce a history minimum and keep newer failures intact', t => {
  const { home, job } = sandbox(t);
  assert.equal(store.loadSettings().taskDocHistoryKeep, 3);
  assert.equal(store.loadSettings().jobRetentionDays, 30);
  lock.writeJson(path.join(home, 'settings.json'), { taskDocHistoryKeep: 0 });
  assert.equal(store.loadSettings().taskDocHistoryKeep, 1);
  assert.throws(() => store.saveSettings({ jobRetentionDays: -1 }), /positive/);
  store.saveSettings({ taskDocHistoryKeep: 2, jobRetentionDays: 5 });
  const j = job('expired', { state: 'cancelled', finishedAt: now - 6 * DAY });
  const active = job('recent', { state: 'failed', finishedAt: now - 4 * DAY });
  docs.event(j, 'cancelled');
  const file = docs.location(j).slice(0, -3) + '.history.md';
  fs.writeFileSync(file, '- a\n- b\n- c\n- d\n');
  jobs.prune(now);
  assert.equal(read(file), '- c\n- d\n');
  assert.equal(jobs.read(j.id).pruned, true);
  assert.deepEqual(jobs.read(active.id), active);
  assert.ok(fs.existsSync(jobs.logFile(active.id)));
});

test('old finished reports shrink, while task lookup, overview, flags, poll and relay_ledger still work', t => {
  const { cwd, job } = sandbox(t);
  const j = job('complete', {
    state: 'failed', flags: ['CHECKS_FAILED'], changes: [{ path: 'a.js', kind: 'changed' }], files: ['a.js'],
    request: { task: 'Fix parser', thread: 'parser', context: 'z'.repeat(9000) },
    history: [{ report: 'long' }], commandResults: [{ tail: 'output' }], checks: [{ tail: 'output' }],
    relaySummary: { status: 'partial', key_files: ['a.js'], next_step: 'Rerun tests' },
  });
  docs.event(j, 'failed', '', j.relaySummary);
  memory.appendLedger(cwd, { jobId: j.id, thread: 'parser', title: j.title, summary: 'Updated the parser', files: j.files });
  const ledger = () => JSON.parse(run('tool-call.js', [], JSON.stringify({ name: 'relay_ledger', args: { cwd } }) + '\n')).result.text;
  const before = ledger();
  const doc = docs.resolve('claude', { job_id: j.id });
  const current = read(doc);
  const transcript = path.join(jobs.dir(), j.id + '.transcript.jsonl');
  fs.writeFileSync(transcript, 'events');
  fs.writeFileSync(jobs.cancelFile(j.id), 'cancel');
  const result = jobs.prune(now);
  assert.equal(result.jobs, 1);
  assert.equal(result.files, 3);
  assert.equal(result.errors, 0);
  for (const file of [jobs.logFile(j.id), jobs.cancelFile(j.id), transcript]) assert.ok(!fs.existsSync(file));
  const small = jobs.read(j.id);
  for (const k of ['id', 'state', 'title', 'provider', 'model', 'account', 'createdAt', 'finishedAt', 'relaySummary', 'files', 'changes']) assert.deepEqual(small[k], j[k]);
  assert.deepEqual(small.request, { thread: 'parser' });
  for (const k of ['report', 'history', 'commandResults', 'checks']) assert.equal(small[k], undefined);
  assert.ok(fs.statSync(jobs.jobFile(j.id)).size < 1500);
  assert.match(jobs.poll({ job_ids: [j.id], detail: 'full' }).text, /Rerun tests[\s\S]*Full report expired/);
  assert.equal(docs.resolve('claude', { job_id: j.id }), doc);
  assert.equal(read(doc), current);
  assert.match(docs.overviewTool('claude', { all: true }), /parser/);
  assert.deepEqual(jobs.needsAction(small), j.flags);
  assert.match(before, /Updated the parser[\s\S]*a.js/);
  assert.equal(ledger(), before);
  assert.equal(jobs.prune(now + retention.INTERVAL).bytesFreed, 0);
});

test('unfinished jobs, chains, dialogues and live resume sources keep their records and sidecars', t => {
  const { cwd, job } = sandbox(t);
  const protectedJobs = [
    job('parked', { state: 'parked', sessionId: 'park-session', resumeJobId: 'resumed' }),
    job('resumed'), job('session', { sessionId: 'park-session' }),
    job('running', { state: 'running' }), job('queued', { state: 'queued' }),
    job('first', { followUp: { id: 'second' } }), job('second', { followUp: { id: 'third' } }),
    job('third', { state: 'queued' }),
    job('dialogue'), job('reply', { parentId: 'dialogue', state: 'parked', request: { dialogue: { turn: 1 } } }),
    job('latest', { sessionId: 'still-live' }),
    job('legacy', { request: { thread: 'other' }, context: { sessionId: 'other-session' } }),
  ];
  memory.putThread(cwd, 'parser', { jobId: 'latest', sessionId: 'still-live' });
  memory.putThread(cwd, 'other', { sessionId: 'other-session' });
  job('earlier', { sessionId: 'still-live' });
  job('all-done', { followUp: { id: 'last' } });
  job('last', { parentId: 'all-done' });
  const r = jobs.prune(now);
  assert.equal(r.jobs, 3);
  for (const j of protectedJobs) {
    assert.deepEqual(jobs.read(j.id), j, j.id);
    assert.equal(read(jobs.logFile(j.id)), 'log');
  }
  for (const id of ['earlier', 'all-done', 'last']) assert.equal(jobs.read(id).pruned, true, id);
});

test('dry run lists exactly the savings without changing records, settings, cursor or throttle; health reports the last pass', async t => {
  const { cwd, home, job } = sandbox(t);
  const j = job('preview');
  const file = jobs.jobFile(j.id);
  const history = docs.location(j).slice(0, -3) + '.history.md';
  lock.writeFileAtomic(history, '- 旧\n- abc\n- def\n- ghi\n');
  const config = path.join(home, 'settings.json');
  fs.writeFileSync(config, '{');
  const snapshot = () => fs.readdirSync(home, { recursive: true }).sort().map(f => {
    const p = path.join(home, f);
    return [f, fs.statSync(p).isFile() ? read(p) : null];
  });
  const before = snapshot();
  const output = run('cli.js', ['prune', '--dry-run']);
  assert.deepEqual(snapshot(), before);
  assert.match(output, /Trim .*parser.history.md/);
  assert.match(output, /Remove .*preview.log/);
  assert.match(output, /Trim .*preview.json/);
  const bytes = () => [file, jobs.logFile(j.id), history].reduce((n, f) => n + (fs.statSync(f, { throwIfNoEntry: false })?.size || 0), 0);
  const size = bytes();
  const result = jobs.prune(now);
  assert.equal(result.bytesFreed, size - bytes());
  assert.ok(output.includes(`1 archive to trim · 1 job to summarize · 1 file to remove · ${result.bytesFreed} bytes saved`), output);
  fs.unlinkSync(config);
  const health = (await require('../src/core/health').run({ cwd })).text;
  assert.ok(health.includes(`last prune ${new Date(now).toISOString()} · ${result.bytesFreed} bytes freed`), health);
});

test('the hourly throttle is shared across processes, while dry runs are always available', t => {
  const { job } = sandbox(t);
  job('first');
  assert.equal(jobs.prune(now).jobs, 1);
  const next = job('second');
  const script = 'const jobs = require("./src/core/jobs"); console.log(jobs.prune(' + (now + retention.INTERVAL - 1) + ').skipped)';
  const other = spawnSync(process.execPath, ['-e', script], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' });
  assert.equal(other.status, 0, other.stderr);
  assert.equal(other.stdout.trim(), 'true');
  assert.equal(jobs.prune(now, { dryRun: true }).jobs, 1);
  assert.deepEqual(jobs.read(next.id), next);
  assert.equal(jobs.prune(now + retention.INTERVAL).jobs, 1);
});

test('pruning stays inside Relay storage and never overwrites a concurrent acknowledgement', t => {
  const { cwd, job } = sandbox(t);
  const external = path.join(cwd, 'transcript.jsonl');
  fs.writeFileSync(external, 'provider session');
  const j = job('guarded', { log: external, sessions: [{ transcripts: [external] }], outputFile: external });
  const file = jobs.jobFile(j.id);
  const unknown = path.join(jobs.dir(), j.id + '.notes');
  fs.writeFileSync(unknown, 'keep');
  const original = lock.withFileLock;
  let raced = false;
  t.mock.method(lock, 'withFileLock', (target, fn, opts) => {
    if (target === file && !raced) {
      raced = true;
      lock.writeJson(file, { ...j, acks: [{ resolution: 'fixed' }] });
    }
    return original(target, fn, opts);
  });
  const first = jobs.prune(now);
  assert.equal(first.errors, 1);
  assert.equal(jobs.read(j.id).acks[0].resolution, 'fixed');
  assert.equal(jobs.read(j.id).report, j.report);
  assert.equal(jobs.prune(now + retention.INTERVAL).jobs, 1);
  assert.equal(jobs.read(j.id).acks[0].resolution, 'fixed');
  assert.equal(read(external), 'provider session');
  assert.equal(read(unknown), 'keep');
});

test('bounded passes resume across projects and files, including a later unfinished child', t => {
  const { home, job } = sandbox(t);
  const files = [];
  for (const project of ['one', 'two']) for (const thread of ['first', 'second', 'third']) {
    const file = path.join(home, 'projects', project, 'tasks', thread + '.history.md');
    lock.writeFileAtomic(file, '- a\n- b\n- c\n- d\n');
    files.push(file);
  }
  const first = job('aaaa');
  for (let i = 0; i < 6; i++) job('test-' + i);
  job('zzzz', { state: 'parked', parentId: first.id });
  let pass = 0;
  let r;
  do {
    r = jobs.prune(now + pass++ * retention.INTERVAL, { limit: 2 });
    assert.ok(r.scanned <= 2);
    assert.ok(r.histories + r.jobs + r.files <= 2);
    assert.equal(r.errors, 0);
    assert.ok(pass < 30);
  } while (r.more);
  assert.ok(pass > 1);
  assert.deepEqual(jobs.read(first.id), first);
  for (const file of files) assert.equal(read(file), '- b\n- c\n- d\n');
  for (let i = 0; i < 6; i++) {
    assert.equal(jobs.read('test-' + i).pruned, true);
    assert.ok(!fs.existsSync(jobs.logFile('test-' + i)));
  }
});
