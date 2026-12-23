'use strict';
// LOCAL_HEAVY_COMPUTE: the tray's sampler with a fake `ps` / `lsof` (a process table the test controls) and real job
// records: which processes belong to a job (below its worker, and re-parented to launchd: by process group, by
// command line, by working folder), the limits, the record, the "Needs action:" line, relay_ack, a parked job,
// processes left behind after the job ended, the project config and the workers' instructions.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { killRunners } = require('./helpers/runners');

const SRC = path.join(__dirname, '..', 'src');
const FAKE = path.join(__dirname, 'fake-claude.js');
const RELAY_ROOT = path.resolve(__dirname, '..');
const homes = [];
test.after(() => { for (const h of homes) killRunners(h); });

function sandbox() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-localcompute-test-')));
  Object.assign(process.env, {
    RELAY_HOME: path.join(root, 'home'), RELAY_HUB: path.join(root, 'hub'), FAKE_STATE: path.join(root, 'state'), FAKE_PLAN: '{}',
    RELAY_CLAUDE_CMD: JSON.stringify([process.execPath, FAKE]), RELAY_TICK: '0.05', RELAY_SLACK: '0',
  });
  homes.push(process.env.RELAY_HOME);
  fs.mkdirSync(process.env.FAKE_STATE, { recursive: true });
  fs.mkdirSync(process.env.RELAY_HUB, { recursive: true });
  for (const k of Object.keys(require.cache)) if (k.startsWith(SRC)) delete require.cache[k];
  const jobs = require(`${SRC}/core/jobs`);
  const memory = require(`${SRC}/core/memory`);
  const lc = require(`${SRC}/core/localcompute`);
  const fslock = require(`${SRC}/core/fslock`);
  const cwd = path.join(root, 'proj');
  fs.mkdirSync(cwd, { recursive: true });
  const T0 = Date.parse('2026-11-23T10:00:00Z');
  let clock = T0;
  // the process table: { pid, ppid, pgid, cpu, start (ms), cmd }
  let procs = [];
  const psCalls = [];
  const lsofCalls = [];
  const cwds = new Map();
  const lstart = (ms) => new Date(ms).toString().replace(/^(\w{3}) (\w{3}) (\d{2}) (\d{4}) ([\d:]{8}).*$/, '$1 $2 $3 $5 $4');
  const runPs = async (args) => {
    psCalls.push(args);
    if (args[0] === '-Ao') return procs.map((p) => `${p.pid} ${p.ppid} ${p.pgid} ${p.cpu}`).join('\n');
    const want = new Set(args[args.length - 1].split(',').map(Number));
    return procs.filter((p) => want.has(p.pid)).map((p) => `${p.pid} ${lstart(p.start)} ${p.cmd}`).join('\n');
  };
  const runLsof = async (pids) => { lsofCalls.push(pids); return new Map(pids.filter((p) => cwds.has(p)).map((p) => [p, cwds.get(p)])); };
  let runs = [];
  const sampler = lc.createSampler({ runPs, runLsof, listRuns: () => runs, now: () => clock });
  const writeJob = (rec) => { fs.mkdirSync(jobs.dir(), { recursive: true }); fslock.writeJson(jobs.jobFile(rec.id), { cwd, title: 'sim job', project: 'proj', request: { task: 'x', cwd, thread: 'sim' }, createdAt: T0 - 60000, ...rec }); };
  // a sample every 30 s
  const step = async (n = 1) => { let r; for (let i = 0; i < n; i++) { clock += 30000; r = await sampler.sample(); } return r; };
  return {
    root, cwd, jobs, memory, lc, sampler, writeJob, step, T0,
    set procs(v) { procs = v; }, get procs() { return procs; },
    set runs(v) { runs = v; }, cwds, psCalls, lsofCalls, now: () => clock,
    ledger: () => memory.readLedger(cwd),
  };
}
// processes of a running job: its runner (Relay), the model client below it, an MCP server of Relay's below that
const RUNNER = 100;
const CLI = 200;
const base = (s, extra = []) => [
  { pid: 1, ppid: 0, pgid: 1, cpu: 0.1, start: s.T0 - 864e5, cmd: '/sbin/launchd' },
  { pid: RUNNER, ppid: 1, pgid: RUNNER, cpu: 0.5, start: s.T0 - 50000, cmd: `node ${RELAY_ROOT}/src/job-runner.js job-1` },
  { pid: CLI, ppid: RUNNER, pgid: CLI, cpu: 45, start: s.T0 - 40000, cmd: '/usr/local/bin/claude -p --output-format stream-json' },
  { pid: 210, ppid: CLI, pgid: CLI, cpu: 60, start: s.T0 - 39000, cmd: `node ${RELAY_ROOT}/src/mcp.js` },
  ...extra,
];
const sim = (s, n, cpu, { ppid = 300, pgid = 300, from = 301 } = {}) => Array.from({ length: n }, (_, i) => ({ pid: from + i, ppid, pgid, cpu, start: s.T0 - 20000, cmd: `python3 sim.py --worker ${i} --api_key=abc123` }));

test('parsing: the cheap table, the details, lsof, and command lines kept without secrets', () => {
  const { lc } = sandbox();
  assert.deepEqual(lc.parseTable('  12   1  12  97.5\n bad line\n  13  12  12   0.0\n'), [{ pid: 12, ppid: 1, pgid: 12, cpu: 97.5 }, { pid: 13, ppid: 12, pgid: 12, cpu: 0 }]);
  const d = lc.parseDetail('  12 Mon Nov 23 02:14:05 2026     python3 run.py --x 1\n');
  assert.equal(d.get(12).cmd, 'python3 run.py --x 1');
  assert.equal(new Date(d.get(12).start).getHours(), 2);
  assert.deepEqual([...lc.parseLsof('p12\nfcwd\nn/tmp/a\np13\nn/b\n')], [[12, '/tmp/a'], [13, '/b']]);
  assert.equal(lc.cleanCmd('python x.py --token=s3cr3t API_KEY=zzz --password hunter2'), 'python x.py --token=*** API_KEY=*** --password hunter2');
  assert.ok(lc.cleanCmd('x'.repeat(500)).length <= 160);
  assert.ok(lc.isInterp('/opt/homebrew/bin/python3.12 a.py') && lc.isInterp('Rscript a.R') && lc.isInterp('julia a.jl') && !lc.isInterp('node a.js'));
});

test('a running job with 3 busy python processes below its worker is flagged at once; the model client and Relay are not counted', async () => {
  const s = sandbox();
  s.writeJob({ id: 'job-1', state: 'queued', pid: RUNNER });
  s.runs = [{ id: 'r1', pid: RUNNER, jobId: 'job-1', workerPid: CLI, status: 'running' }];
  s.procs = base(s, [{ pid: 300, ppid: CLI, pgid: 300, cpu: 0, start: s.T0 - 21000, cmd: 'bash -c python3 sim.py' }, ...sim(s, 3, 90)]);
  const r = await s.step();
  assert.equal(r.jobs['job-1'].procs, 4, 'bash + 3 python; not the model client, not the MCP server');
  assert.equal(r.jobs['job-1'].cores, 2.7);
  assert.equal(r.jobs['job-1'].raised, true);
  const rec = s.jobs.read('job-1');
  assert.ok(rec.flags.includes('LOCAL_HEAVY_COMPUTE'));
  assert.ok(rec.flagAt.LOCAL_HEAVY_COMPUTE);
  assert.equal(rec.localCompute.peakCores, 2.7);
  assert.equal(rec.localCompute.procCount, 4);
  assert.match(rec.localCompute.reason, /3 python\/R\/julia processes/);
  assert.equal(rec.localCompute.top.length, 4);
  assert.ok(rec.localCompute.top.every((p) => !/abc123/.test(p.cmd)), 'no secrets in the record');
  assert.ok(rec.localCompute.pgids.includes(300) && rec.localCompute.pgids.includes(CLI), 'the process groups are kept for later');
  const note = s.ledger().find((e) => e.kind === 'note');
  assert.ok(note && note.flags.includes('LOCAL_HEAVY_COMPUTE') && note.jobId === 'job-1');
  assert.equal(s.memory.recentRuns().length, 0, 'a note is not a run in the panel\'s Recent list');
  assert.match(s.memory.ledgerText(s.cwd), /Relay note · Local compute on job job-1/);
  assert.equal(s.psCalls.length, 2, 'one cheap table, one detail call');
  assert.equal(s.lsofCalls.length, 0);
});

test('the sustained limit: more than 1 core averaged over 3 min, judged only once 3 min are covered', async () => {
  const s = sandbox();
  s.writeJob({ id: 'job-1', state: 'queued', pid: RUNNER });
  s.runs = [{ id: 'r1', pid: RUNNER, jobId: 'job-1', workerPid: CLI }];
  s.procs = base(s, sim(s, 1, 150, { ppid: CLI, pgid: CLI }));
  for (let i = 0; i < 4; i++) assert.equal((await s.step()).jobs['job-1'].raised, false, `sample ${i + 1}: under 3 min of data`);
  const r = await s.step(2);
  assert.equal(r.jobs['job-1'].raised, true);
  assert.match(s.jobs.read('job-1').localCompute.reason, /1\.5 cores on average over 3 min \(limit 1\)/);
  // another job at 0.8 core is never flagged
  const t = sandbox();
  t.writeJob({ id: 'job-2', state: 'queued', pid: RUNNER });
  t.runs = [{ id: 'r2', pid: RUNNER, jobId: 'job-2', workerPid: CLI }];
  t.procs = base(t, sim(t, 2, 40, { ppid: CLI, pgid: CLI }));
  const q = await t.step(12);
  assert.equal(q.jobs['job-2'].over, false);
  assert.ok(!(t.jobs.read('job-2').flags || []).includes('LOCAL_HEAVY_COMPUTE'));
});

test('re-parented children: found by process group after their parent died, reported as LOCAL_ORPHANS once the job ended, gone when they stop', async () => {
  const s = sandbox();
  s.writeJob({ id: 'job-1', state: 'queued', pid: RUNNER });
  s.runs = [{ id: 'r1', pid: RUNNER, jobId: 'job-1', workerPid: CLI }];
  // the worker starts a shell that starts the simulation's parent, which starts 7 workers
  const parent = { pid: 400, ppid: 300, pgid: 300, cpu: 1, start: s.T0 - 20000, cmd: 'python3 sim.py' };
  s.procs = base(s, [{ pid: 300, ppid: CLI, pgid: 300, cpu: 0, start: s.T0 - 21000, cmd: 'bash' }, parent, ...sim(s, 7, 95, { ppid: 400, pgid: 300, from: 401 })]);
  await s.step();
  // the parent is killed and the job ends: the 7 workers now belong to launchd, in the same process group
  s.writeJob({ ...s.jobs.read('job-1'), state: 'done', finishedAt: s.now() });
  s.runs = [];
  s.procs = [base(s)[0], ...sim(s, 7, 95, { ppid: 1, pgid: 300, from: 401 })];
  const r = await s.step();
  assert.equal(r.jobs['job-1'].orphans, 7);
  const rec = s.jobs.read('job-1');
  assert.equal(rec.localCompute.orphans.length, 7);
  assert.deepEqual(s.jobs.needsAction(rec), ['LOCAL_HEAVY_COMPUTE', 'LOCAL_ORPHANS']);
  const text = s.jobs.describe(s.jobs.view(rec), { withReport: false });
  assert.match(text, /LOCAL_ORPHANS: still running on this computer after the job ended: pid 401 `python3 .*sim\.py --worker 0 --api_key=\*\*\*` \(95%\)/);
  assert.match(text, /kill 401 402 403 404 405 406 407/);
  assert.match(text, /LOCAL_HEAVY_COMPUTE: this job ran heavy computation on this computer/);
  assert.ok(s.ledger().some((e) => e.kind === 'note' && e.flags.includes('LOCAL_ORPHANS')));
  // they stop: the item leaves the line
  s.procs = [base(s)[0]];
  await s.step();
  assert.deepEqual(s.jobs.needsAction(s.jobs.read('job-1')), ['LOCAL_HEAVY_COMPUTE']);
});

test('a busy process started during the job with no group seen: by its command line, else by its working folder (lsof once per process)', async () => {
  const s = sandbox();
  s.writeJob({ id: 'job-1', state: 'done', pid: RUNNER, finishedAt: s.T0 - 5000 });
  s.procs = [
    base(s)[0],
    ...(process.platform === 'darwin' ? [{ pid: 444, ppid: 1, pgid: 444, cpu: 99, start: s.T0 - 30000, cmd: `/usr/libexec/contactsd ${s.cwd}` }] : []),
    // named a file in the project: no lsof needed
    { pid: 500, ppid: 1, pgid: 500, cpu: 99, start: s.T0 - 30000, cmd: `python3 ${s.cwd}/runs/a.py` },
    // its working folder is in the project
    { pid: 600, ppid: 1, pgid: 600, cpu: 99, start: s.T0 - 30000, cmd: 'python3 b.py' },
    { pid: 601, ppid: 600, pgid: 600, cpu: 99, start: s.T0 - 29000, cmd: 'python3 b.py' },
    // started before the job: not looked at
    { pid: 700, ppid: 1, pgid: 700, cpu: 99, start: s.T0 - 3600e3, cmd: 'python3 old.py' },
    // elsewhere
    { pid: 800, ppid: 1, pgid: 800, cpu: 99, start: s.T0 - 30000, cmd: 'python3 other.py' },
    // idle: not worth an lsof
    { pid: 900, ppid: 1, pgid: 900, cpu: 1, start: s.T0 - 30000, cmd: 'python3 idle.py' },
  ];
  s.cwds.set(600, path.join(s.cwd, 'exp')).set(800, '/somewhere/else');
  const r = await s.step();
  assert.equal(r.jobs['job-1'].orphans, 3, 'pid 500 (command), 600 (cwd) and its child 601');
  assert.deepEqual(s.lsofCalls, [[600, 800]]);
  assert.deepEqual(s.jobs.read('job-1').localCompute.orphans.map((p) => p.pid).sort(), [500, 600, 601]);
  await s.step();
  assert.equal(s.lsofCalls.length, 1, 'each process is looked at once');
  // later rounds keep them by pid, even when they go quiet
  s.procs = s.procs.map((p) => (p.pid === 600 ? { ...p, cpu: 0 } : p));
  assert.equal((await s.step()).jobs['job-1'].orphans, 3);
});

test('a parked job: its processes are found by the process groups kept in its record and flagged; Needs action, relay_ack', async () => {
  const s = sandbox();
  s.writeJob({ id: 'job-p', state: 'parked', pid: RUNNER, wakeAt: s.T0 + 3600e3, localCompute: { pgids: [300] } });
  s.procs = [base(s)[0], base(s)[1], ...sim(s, 2, 80, { ppid: 1, pgid: 300 })];
  await s.step(7);
  const rec = s.jobs.read('job-p');
  assert.ok(rec.flags.includes('LOCAL_HEAVY_COMPUTE'), 'parked jobs are watched too');
  assert.equal(rec.localCompute.peakCores, 1.6);
  assert.match(s.jobs.needsActionLine([rec]), /Needs action: job-p "sim job": LOCAL_HEAVY_COMPUTE/);
  assert.ok(!(rec.localCompute.orphans), 'a parked job has no orphans: its processes are its own');
  // the leader resolves it
  const ack = s.jobs.ack({ job_ids: ['job-p'], resolution: 'user approved a short local test' }, { env: {}, now: s.now() });
  assert.match(ack.text, /resolved LOCAL_HEAVY_COMPUTE/);
  assert.deepEqual(s.jobs.needsAction(s.jobs.read('job-p')), []);
  await s.step(3);
  assert.deepEqual(s.jobs.needsAction(s.jobs.read('job-p')), [], 'still running: not raised again');
});

test('relay_status and relay_poll show it in the Needs action line', async () => {
  const s = sandbox();
  require(`${SRC}/core/store`).save([]);
  s.writeJob({ id: 'job-1', state: 'queued', pid: RUNNER });
  s.runs = [{ id: 'r1', pid: RUNNER, jobId: 'job-1', workerPid: CLI }];
  s.procs = base(s, sim(s, 3, 90, { ppid: CLI, pgid: CLI }));
  await s.step();
  s.writeJob({ ...s.jobs.read('job-1'), state: 'done', finishedAt: Date.now(), report: 'done.' });
  const { statusText } = require(`${SRC}/core/workers`);
  assert.match(statusText(s.cwd), /Needs action: job-1 "sim job": LOCAL_HEAVY_COMPUTE/);
  const poll = s.jobs.poll({ job_ids: ['job-1'] });
  assert.match(poll.text, /Needs action: job-1 "sim job": LOCAL_HEAVY_COMPUTE/);
  assert.match(poll.text, /up to 2\.7 cores, 3 processes/);
});

test('nothing to watch: no ps at all; the project limit from local_compute; quiet jobs leave no trace', async () => {
  const s = sandbox();
  assert.equal((await s.step()).skipped, 'no jobs');
  assert.equal(s.psCalls.length, 0);
  fs.mkdirSync(path.join(s.cwd, '.relay'));
  fs.writeFileSync(path.join(s.cwd, '.relay', 'project.json'), JSON.stringify({ local_compute: { max_cores: 2, window_sec: 120 } }));
  s.writeJob({ id: 'job-1', state: 'queued', pid: RUNNER });
  s.runs = [{ id: 'r1', pid: RUNNER, jobId: 'job-1', workerPid: CLI }];
  s.procs = base(s, sim(s, 1, 150, { ppid: CLI, pgid: CLI }));
  assert.equal((await s.step(8)).jobs['job-1'].over, false, '1.5 cores is under this project\'s 2');
  const rec = s.jobs.read('job-1');
  assert.ok(!(rec.flags || []).length);
  assert.deepEqual(Object.keys(rec.localCompute).sort(), ['maxCores', 'pgids', 'pids', 'windowSec'], 'only what is needed to find its processes later');
  assert.equal(rec.localCompute.maxCores, 2);
});

test('a worker run records its job id and model client pid; a project with local_compute tells its Claude workers', async () => {
  const s = sandbox();
  const store = require(`${SRC}/core/store`);
  store.save([['lead', true], ['w1']].map(([n, desktop]) => ({ ...store.newAccount(n, path.join(s.root, 'home', 'accounts', n), `${n}@x.com`), desktop: !!desktop })));
  const seen = [];
  const writeRun = s.memory.writeRun;
  s.memory.writeRun = (id, data) => { seen.push(data); return writeRun(id, data); };
  const { runWorker } = require(`${SRC}/core/workers`);
  const runs = () => fs.readFileSync(path.join(s.root, 'state', 'invocations.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  await runWorker({ task: 'Fix the typo in the README', cwd: s.cwd, jobId: 'job-9' });
  assert.ok(seen.some((r) => r.jobId === 'job-9' && r.workerPid > 0), 'the run file names the job and its model client');
  assert.doesNotMatch(runs().at(-1).appendSystem || '', /servers/);
  fs.mkdirSync(path.join(s.cwd, '.relay'));
  fs.writeFileSync(path.join(s.cwd, '.relay', 'project.json'), JSON.stringify({ local_compute: {} }));
  await runWorker({ task: 'Fix the typo in the README', cwd: s.cwd });
  assert.match(runs().at(-1).appendSystem, process.platform === 'win32'
    ? /Run experiments and heavy computation on servers\. Relay cannot monitor local compute on Windows\./
    : /Run experiments and heavy computation on servers, not on this machine; Relay flags sustained local compute\./);
  s.memory.writeRun = writeRun;
});

test('project config: local_compute is checked', () => {
  const s = sandbox();
  const project = require(`${SRC}/core/project`);
  fs.mkdirSync(path.join(s.cwd, '.relay'));
  const cfg = (v) => { fs.writeFileSync(path.join(s.cwd, '.relay', 'project.json'), JSON.stringify({ local_compute: v })); return project.loadConfig(s.cwd); };
  assert.deepEqual(cfg({ max_cores: 0.5, window_sec: 600 }).config.localCompute, { maxCores: 0.5, windowSec: 600, action: 'flag' });
  assert.match(cfg({ action: 'kill' }).error, /local_compute\.action must be "flag"/);
  assert.match(cfg({ window_sec: 10 }).error, /window_sec must be whole seconds from 60 to 3600/);
  assert.match(cfg({ max_cores: -1 }).error, /max_cores must be a number/);
  assert.match(cfg({ cores: 1 }).error, /unknown keys: cores/);
  assert.match(cfg([1]).error, /local_compute must be an object/);
});
