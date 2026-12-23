'use strict';
// Watch probes and park plans (core/probe.js, core/park.js): the park line's runs:/watch: segments, refusing commands
// that could write, reading probe output into states and comparing them, the park length (fallback x3, 55-minute
// cache cap, backoff, 24 h cap), the project's watch_probe, running a probe (timeout, output cap, failures, the macOS
// write sandbox), per-project queue waits, and wakes ahead of new jobs in the worker queue.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');

function home() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-probe-test-')));
  process.env.RELAY_HOME = path.join(root, 'home');
  delete process.env.RELAY_PARK_MINUTE_MS;
  fs.mkdirSync(process.env.RELAY_HOME, { recursive: true });
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, '.relay'), { recursive: true });
  return { root, project };
}
const probe = () => require(`${SRC}/core/probe`);
const park = () => require(`${SRC}/core/park`);

test('park line: runs: and watch: segments (the watch command keeps its pipes); old lines unchanged', () => {
  const p = park();
  assert.deepEqual(p.parseParkLine('x\nRELAY_PARK: 30 | check out.txt').park, { minutes: 30, asked: 30, check: 'check out.txt', line: 'RELAY_PARK: 30 | check out.txt' });
  const w = p.parseParkLine('report\nRELAY_PARK: 240 | check the runs | runs: r1 r2 | watch: qstat -f r1 | grep job_state').park;
  assert.equal(w.check, 'check the runs');
  assert.deepEqual(w.runs, ['r1', 'r2']);
  assert.equal(w.watch, 'qstat -f r1 | grep job_state');
  assert.equal(p.parseParkLine('RELAY_PARK: 90 | see | watch: `test -f done.flag`').park.watch, 'test -f done.flag');
  assert.ok(p.parseParkLine('RELAY_PARK: 90 | c | watch:').malformed, 'an empty watch command is malformed');
  assert.equal(p.stripParkLine('a\nRELAY_PARK: 5 | x | watch: y'), 'a');
  assert.ok(p.needsWrite('done\n\nRELAY_NEED_WRITE'));
  assert.ok(!p.needsWrite('RELAY_NEED_WRITE\nthen more text'));
  // the worker instructions and the wake prompt teach the new segments
  assert.match(p.INSTRUCTIONS, /runs: <run ids> \| watch: <status command>/);
  assert.match(p.INSTRUCTIONS, /read-only/);
  assert.match(p.INSTRUCTIONS, probe().sandboxed() ? /sandbox where files and databases are read-only/ : /no filesystem sandbox/);
  const wp = p.wakePrompt(3, { why: 'run r1 ended (running → done)', probeOut: '{"state":"done"}', lockFree: true });
  assert.match(wp, /Woken because: run r1 ended/);
  assert.match(wp, /"state":"done"/);
  assert.match(wp, /RELAY_NEED_WRITE/);
});

test('refused probe commands: writes, deletes, submits, background jobs; read-only queries pass', () => {
  const { refusal } = probe();
  for (const ok of ['test -f /tmp/x/flag', 'bin/runs status a b --json 2>/dev/null', 'qstat -f 123 2>&1 | grep state', 'jq ".[] | select(.x > 3)" f.json',
    'git status --porcelain', 'ssh gpu-box "squeue -j 1"', 'curl -s https://example.com/api/runs', 'scontrol show job 1', 'a && b', 'cmd &>/dev/null']) {
    assert.equal(refusal(ok), '', ok);
  }
  for (const bad of ['echo hi > f', 'cat a >> b', 'rm -rf x', 'mv a b', 'git push', 'git commit -m x', 'sed -i s/a/b/ f', 'curl -X POST https://x', 'curl -d x=1 https://x',
    'qsub job.pbs', 'qdel 1', 'scancel 1', 'sbatch x', 'sleep 9 &', 'eval "$X"', 'kill 1', 'touch f', 'tee out.txt', 'pip install x', 'docker run img', 'a\nb', '']) {
    assert.notEqual(refusal(bad), '', `should refuse: ${JSON.stringify(bad)}`);
  }
});

test('probe output as states: JSON runs queued -> running -> done, text with run ids, exit codes; timestamps alone change nothing', () => {
  const { signature, compare } = probe();
  const j = (runs, extra = {}) => ({ exit: 0, out: JSON.stringify({ ok: true, at: Date.now(), runs, ...extra }) });
  const q = signature(j([{ id: 'r1', state: 'queued', updated_at: 1 }, { id: 'r2', state: 'queued' }]), { runIds: ['r1', 'r2'] });
  assert.deepEqual(q.counts, { queued: 2, running: 0, ended: 0, other: 0 });
  const q2 = signature(j([{ id: 'r1', state: 'queued', updated_at: 99 }, { id: 'r2', state: 'queued' }]));
  assert.equal(compare(q, q2).changed, false, 'a changed timestamp is no change');
  const r = signature(j([{ id: 'r1', state: 'running' }, { id: 'r2', state: 'queued' }]));
  const c1 = compare(q, r);
  assert.ok(c1.changed);
  assert.deepEqual(c1.started, ['r1']);
  assert.match(c1.why, /run r1 started \(queued → running\)/);
  const d = signature(j([{ id: 'r1', state: 'done', ended_at: '2026-01-01' }, { id: 'r2', state: 'running' }]));
  const c2 = compare(r, d);
  assert.deepEqual(c2.ended, ['r1']);
  assert.match(c2.why, /run r1 ended \(running → done\)/);
  assert.match(c2.why, /run r2 started/);
  // an ended_at that appears counts as the end even when the state word is unknown
  const e1 = signature({ exit: 0, out: JSON.stringify([{ run_id: 'x', status: 'weird', ended_at: null }]) });
  const e2 = signature({ exit: 0, out: JSON.stringify([{ run_id: 'x', status: 'weird', ended_at: 5 }]) });
  assert.deepEqual(compare(e1, e2).ended, ['x']);
  // scheduler text: the run id's line, whole-word codes (PBS "Q" / "R")
  const t1 = signature({ exit: 0, out: 'Job id  Name  S\n123.srv  train  Q\n124.srv  eval  R\n' }, { runIds: ['123.srv', '124.srv'] });
  assert.deepEqual(t1.states, { '123.srv': 'queued', '124.srv': 'running' }, 'a "Job id" table is read as a qstat table');
  const t2 = signature({ exit: 0, out: '124.srv  eval  R\n' }, { runIds: ['123.srv', '124.srv'] });
  assert.match(compare(t1, t2).why, /run 123\.srv no longer listed/);
  const t3 = signature({ exit: 0, out: 'r9 state: R (running since 10:00)\n' }, { runIds: ['r9'] });
  assert.deepEqual(t3.states, { r9: 'R' }, 'without a table: the state word on the run id\'s line');
  // exit code only (a file-existence probe)
  assert.match(compare(signature({ exit: 1, out: '' }), signature({ exit: 0, out: '' })).why, /probe exit code 1 → 0/);
  // project state_fields
  const sf = signature({ exit: 0, out: JSON.stringify({ jobs: [{ name: 'a', job_state: 'R' }] }) }, { stateFields: ['job_state'] });
  assert.deepEqual(sf.states, { a: 'R' });
});

test('park length: fallback x3 with a probe, 55-minute cap for short parks, backoff after 2 wakes without progress, 24 h at most', () => {
  const { planMinutes } = probe();
  const P = { fallbackFactor: 3 };
  assert.equal(planMinutes({ declared: 30 }).minutes, 30);
  assert.equal(planMinutes({ declared: 58 }).minutes, 55, 'under the cache window: capped at 55');
  assert.equal(planMinutes({ declared: 60 }).minutes, 55);
  assert.equal(planMinutes({ declared: 61 }).minutes, 61);
  assert.equal(planMinutes({ declared: 58, probe: P }).minutes, 55, 'a short park stays warm even with a probe');
  assert.equal(planMinutes({ declared: 120, probe: P }).minutes, 360);
  assert.equal(planMinutes({ declared: 600, probe: P }).minutes, 1440, 'at most 24 h');
  assert.equal(planMinutes({ declared: 100, noProgress: 1 }).minutes, 100);
  assert.equal(planMinutes({ declared: 100, noProgress: 2 }).minutes, 150);
  assert.equal(planMinutes({ declared: 100, noProgress: 3 }).minutes, 225);
  assert.equal(planMinutes({ declared: 1000, noProgress: 5 }).minutes, 1440);
  assert.match(planMinutes({ declared: 100, noProgress: 2 }).notes.join(';'), /2 wakes in a row without progress/);
});

test('project watch_probe: checked when the config loads; resolves with run ids from the park line or the relay-summary', () => {
  const { project } = home();
  const cfgFile = path.join(project, '.relay', 'project.json');
  const load = () => require(`${SRC}/core/project`).loadConfig(project);
  fs.writeFileSync(cfgFile, JSON.stringify({ watch_probe: { cmd: 'bin/runs status {run_ids} --json', interval_sec: 600 } }));
  const cfg = load().config;
  assert.equal(cfg.watchProbe.cmd, 'bin/runs status {run_ids} --json');
  assert.equal(cfg.watchProbe.intervalSec, 600);
  const { resolve } = probe();
  // no run ids anywhere: the placeholder cannot be filled, no probe
  assert.ok(resolve({ park: { minutes: 60, check: 'c' }, config: cfg }).off);
  const r = resolve({ park: { minutes: 60, check: 'c', runs: ['r1'] }, config: cfg, summaryRunIds: ["r2'x", 'r3'] });
  assert.equal(r.probe.cmd, "bin/runs status 'r1' 'r3' --json", 'ids from both, unsafe ones dropped, shell-quoted');
  assert.equal(r.probe.source, 'project');
  // the worker's own watch command wins; watch: project / none
  const w = resolve({ park: { minutes: 60, check: 'c', watch: 'test -f x' }, config: cfg });
  assert.equal(w.probe.source, 'worker');
  assert.equal(w.probe.intervalSec, 600, "the project's interval_sec also paces the worker's command");
  assert.equal(resolve({ park: { minutes: 60, check: 'c', watch: 'none', runs: ['r1'] }, config: cfg }).off, true);
  assert.equal(resolve({ park: { minutes: 60, check: 'c', watch: 'project', runs: ['r1'] }, config: cfg }).probe.source, 'project');
  const refused = resolve({ park: { minutes: 60, check: 'c', watch: 'rm -rf out' }, config: cfg });
  assert.ok(refused.off && refused.refused);
  // a project probe that writes is refused when the config loads (nothing starts)
  fs.writeFileSync(cfgFile, JSON.stringify({ watch_probe: { cmd: 'bin/runs refresh > state.json' } }));
  assert.match(load().error, /watch_probe\.cmd is refused/);
  fs.writeFileSync(cfgFile, JSON.stringify({ watch_probe: { cmd: 'x', write_paths: ['../out'] } }));
  assert.match(load().error, /write_paths/);
});

test('running a probe: exit codes, a timeout, an output cap and a missing command; macOS denies writes inside the project', async () => {
  const { project } = home();
  const { run, OUTPUT_CAP } = probe();
  const ok = await run({ cmd: `node -e "console.log('hello'); process.exitCode=3"`, timeoutSec: 10 }, { cwd: project });
  assert.equal(ok.exit, 3);
  assert.equal(ok.failed, null);
  assert.match(ok.out, /hello/);
  const slow = await run({ cmd: 'node -e "setTimeout(() => {}, 5000)"', timeoutSec: 0.3 }, { cwd: project });
  assert.match(slow.failed, /timed out/);
  const big = await run({ cmd: `node -e "process.stdout.write('a'.repeat(${OUTPUT_CAP * 2}))"`, timeoutSec: 10 }, { cwd: project });
  assert.match(big.failed, /output over/);
  const missing = await run({ cmd: 'no-such-command-relay-test', timeoutSec: 10 }, { cwd: project });
  assert.match(missing.failed, /could not run \(exit 127\)/);
  const refused = await run({ cmd: 'rm -rf .', timeoutSec: 10 }, { cwd: project });
  assert.match(refused.failed, /^refused/);
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
    // the pattern check is the first guard; the sandbox is the second: a command that slips through cannot write here
    const w = await run({ cmd: 'python3 -c "open(\'sneaky.txt\',\'w\').write(\'x\')"', timeoutSec: 20 }, { cwd: project });
    assert.notEqual(w.exit, 0);
    assert.ok(!fs.existsSync(path.join(project, 'sneaky.txt')), 'the sandbox stopped the write');
    fs.mkdirSync(path.join(project, 'state'));
    const allowed = await run({ cmd: 'python3 -c "open(\'state/cache.txt\',\'w\').write(\'x\')"', timeoutSec: 20, writePaths: ['state'] }, { cwd: project });
    assert.equal(allowed.exit, 0, "the project's write_paths stay writable");
  }
});

test('queue waits per project: recorded from probes, q75 over the last 7 days', () => {
  const { project } = home();
  const { recordQueueWaits, queueStats, queueLine } = probe();
  assert.deepEqual(queueStats(project), { n: 0 });
  recordQueueWaits(project, [10, 20, 30, 40].map((m) => ({ run: `r${m}`, waitMs: m * 60000 })));
  const s = queueStats(project);
  assert.equal(s.n, 4);
  assert.equal(s.medianMin, 25);
  assert.equal(s.q75Min, 33);
  assert.match(queueLine(s), /4 runs, median 25 min, q75 33 min/);
  // older than 7 days: dropped
  recordQueueWaits(project, [{ run: 'old', waitMs: 999 * 60000 }], Date.now() - 8 * 86400e3);
  assert.equal(queueStats(project).n, 4);
});

test('the worker queue: at the same priority a parked job\'s wake goes before a new job; a higher priority still wins', () => {
  home();
  const engine = require(`${SRC}/core/engine`);
  const dir = engine.ticketsDir();
  fs.mkdirSync(dir, { recursive: true });
  const t = (token, extra) => fs.writeFileSync(path.join(dir, `${token}.json`), JSON.stringify({ pid: process.pid, token, provider: 'claude', beat: Date.now(), priority: 'normal', ...extra }));
  t('new-old', { at: 1000 });
  t('wake-late', { at: 5000, wake: true });
  t('high-new', { at: 9000, priority: 'high' });
  t('new-later', { at: 2000 });
  assert.deepEqual(engine.liveTickets().map((x) => x.token), ['high-new', 'wake-late', 'new-old', 'new-later']);
});

test('parkedRecord: the plan is applied (cache cap, x3 with a probe), the probe is set up, no-progress counts and raises Needs action', () => {
  const { project } = home();
  process.env.RELAY_PARK_MINUTE_MS = '60000';
  const jobs = require(`${SRC}/core/jobs`);
  const base = { id: 'pr-test', state: 'queued', cwd: project, request: { cwd: project }, wakes: 0, title: 't' };
  const out = (minutes, extra = {}) => ({ ok: true, text: 'report', files: [], park: { minutes, check: 'c', ...extra }, sessionId: 's1', accountName: 'w1' });
  const a = jobs.parkedRecord(base, out(58));
  assert.equal(a.parkMinutes, 55);
  assert.equal(a.parkAsked, 58);
  assert.equal(a.probe, null);
  assert.match(a.report, /\[relay\] Park: woken by .*55 min; the worker asked for 58\): capped at 55 min/);
  const b = jobs.parkedRecord(base, out(120, { watch: 'test -f flag' }));
  assert.equal(b.parkMinutes, 360);
  assert.equal(b.probe.status, 'active');
  assert.equal(b.probe.cmd, 'test -f flag');
  assert.ok(Math.abs(b.probe.timerAt - (b.parkedAt + 120 * 60000)) < 1000, 'the timer the probe falls back to: the estimate itself');
  // the 6th wake in a row without progress (a timer wake, no files changed) raises the item once
  const after5 = { ...b, probe: null, wakes: 6, noProgress: 5, lastWake: { wake: 6, trigger: 'timer' } };
  const c = jobs.parkedRecord(after5, out(120));
  assert.equal(c.noProgress, 6);
  assert.ok(c.flagAt[probe().NO_PROGRESS_ITEM]);
  assert.deepEqual(jobs.needsAction(c), ['6 wakes without progress']);
  assert.ok(c.parkMinutes > 120 * 1.5 ** 4, 'the timer grew');
  // a wake the probe triggered is progress; a manual check counts neither way
  assert.equal(jobs.parkedRecord({ ...after5, lastWake: { wake: 6, trigger: 'probe' } }, out(120)).noProgress, 0);
  assert.equal(jobs.parkedRecord({ ...after5, lastWake: { wake: 6, manual: true } }, out(120)).noProgress, 5);
  // a probe that watched the whole park and saw nothing: no progress even if the timer woke it
  assert.equal(jobs.parkedRecord({ ...after5, noProgress: 0, probe: { status: 'active', last: { at: 1 } } }, { ...out(120), files: ['x'] }).noProgress, 1);
  delete process.env.RELAY_PARK_MINUTE_MS;
});

test('custom watch commands that print PBS qstat tables, qstat -f blocks or exit_code files are read as run states', () => {
  const { signature, compare, fromQstatTable, fromQstatFull, fromExitCodes, hasRunStates } = probe();
  const table = (a, b) => `Job id            Name             User              Time Use S Queue\n----------------  ---------------- ----------------  -------- - -----\n1234.srv          train            u1                00:01:02 ${a} gpu\n1235.srv          eval             u1                0        ${b} gpu\n`;
  assert.deepEqual(fromQstatTable(table('R', 'Q')), { '1234.srv': 'running', '1235.srv': 'queued' });
  assert.deepEqual(fromQstatTable(table('E', 'H')), { '1234.srv': 'exiting', '1235.srv': 'held' });
  const q = signature({ exit: 0, out: table('Q', 'W') });
  assert.equal(q.counts.queued, 2);
  assert.ok(hasRunStates(q));
  const r = signature({ exit: 0, out: table('R', 'W') });
  assert.match(compare(q, r).why, /run 1234\.srv started \(queued → running\)/);
  // qstat -x -f: F with Exit_status 0 = done, anything else failed
  const full = (s1, e1) => `Job Id: 1234.srv\n    Job_Name = train\n    job_state = ${s1}\n${e1 == null ? '' : `    Exit_status = ${e1}\n`}\nJob Id: 1235.srv\n    job_state = F\n    Exit_status = 271\n`;
  assert.deepEqual(fromQstatFull(full('F', 0)), { '1234.srv': 'done', '1235.srv': 'failed' });
  const c = compare(signature({ exit: 0, out: full('R') }), signature({ exit: 0, out: full('F', 0) }));
  assert.deepEqual(c.ended, ['1234.srv']);
  assert.match(c.why, /run 1234\.srv ended \(running → done\)/);
  // grep -H . <run>/exit_code: a run whose file appears has ended
  assert.deepEqual(fromExitCodes('/data/scratch/x/runs/r7/exit_code:0\nruns/r8/exit_code:1\nnot a match'), { r7: 'done', r8: 'failed' });
  const e = compare(signature({ exit: 0, out: 'runs/r7/exit_code:0\n' }), signature({ exit: 0, out: 'runs/r7/exit_code:0\nruns/r8/exit_code:0\n' }));
  assert.match(e.why, /run r8 appeared \(done\)/);
  assert.ok(!hasRunStates(signature({ exit: 0, out: 'hello world' })), 'plain text without run words: no run states');
});

test('run ids for the project probe: run_id_pattern in the report, projectFallback, the per-run state table for the wake prompt', () => {
  const { project } = home();
  const cfgFile = path.join(project, '.relay', 'project.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ watch_probe: { cmd: 'bin/runs peek {run_ids} --probe', interval_sec: 300, run_id_pattern: '\\b(alpha-r\\d+)\\b' } }));
  const cfg = require(`${SRC}/core/project`).loadConfig(project).config;
  assert.equal(cfg.watchProbe.runIdPattern, '\\b(alpha-r\\d+)\\b');
  const { idsFromText, projectFallback, stateTable, signature } = probe();
  assert.deepEqual(idsFromText('launched alpha-r12 and alpha-r13 (alpha-r12 again)', cfg.watchProbe.runIdPattern), ['alpha-r12', 'alpha-r13']);
  assert.equal(projectFallback({ config: cfg, runIds: [], report: 'runs alpha-r5 queued' }).probe.cmd, "bin/runs peek 'alpha-r5' --probe");
  assert.ok(projectFallback({ config: cfg, report: 'nothing' }).off);
  fs.writeFileSync(cfgFile, JSON.stringify({ watch_probe: { cmd: 'x', run_id_pattern: '(' } }));
  assert.match(require(`${SRC}/core/project`).loadConfig(project).error, /run_id_pattern is not a valid regular expression/);
  const sig = signature({ exit: 0, out: JSON.stringify([{ id: 'r1', state: 'running' }, { id: 'r2', state: 'done' }]) });
  const t = stateTable({ at: Date.now(), exit: 0, sig, out: 'raw tail here' });
  assert.match(t, /^Run states read by the watch probe at .* \(exit 0\):\n- r1: running\n- r2: done \(ended\)/);
  assert.match(t, /Raw output \(tail\):\n```\nraw tail here\n```/);
});

test('prompts in a project with a watch_probe: park with watch: project; a replaced command and the allowed probe are named', () => {
  const p = park();
  const { buildPrompt } = require(`${SRC}/core/workers`);
  assert.match(buildPrompt({ task: 't', watchProject: true }), /runs: <run ids> \| watch: project\. .*Do not write your own ssh \/ qstat \/ grep watch command/);
  assert.match(buildPrompt({ task: 't', resumed: true, watchProject: true }), /watch: project/);
  assert.doesNotMatch(buildPrompt({ task: 't' }), /This project has its own status probe/);
  const wp = p.wakePrompt(2, { watchProject: true, probeSwitch: { from: "ssh h 'qstat -x 1'", to: "bin/runs peek 'r1' --probe", why: '2 readings of the worker\'s watch command found no run states' }, allowCmds: ["bin/runs peek 'r1' --probe"] });
  assert.match(wp, /Relay replaced your watch command \(`ssh h 'qstat -x 1'`\) with the project's probe \(`bin\/runs peek 'r1' --probe`\): 2 readings/);
  assert.match(wp, /you may run exactly: `bin\/runs peek 'r1' --probe`/);
  assert.match(wp, /ending with `\| runs: <run ids> \| watch: project`/);
});

test('watch: project without any run id: no probe, a park note and the Needs action item; ids from run_id_pattern count', () => {
  const { project } = home();
  process.env.RELAY_PARK_MINUTE_MS = '60000';
  fs.writeFileSync(path.join(project, '.relay', 'project.json'), JSON.stringify({ watch_probe: { cmd: 'bin/runs peek {run_ids} --probe', run_id_pattern: '\\b(alpha-r\\d+)\\b' } }));
  const jobs = require(`${SRC}/core/jobs`);
  const base = { id: 'ni-test', state: 'queued', cwd: project, request: { cwd: project }, wakes: 0, title: 't' };
  const a = jobs.parkedRecord(base, { ok: true, text: 'launched something', files: [], park: { minutes: 120, check: 'c', watch: 'project' }, sessionId: 's' });
  assert.equal(a.probe, null);
  assert.equal(a.noRunIds, true);
  assert.match(a.parkNote, /not watching: the project's watch_probe needs run ids/);
  assert.deepEqual(jobs.needsAction(a), ['parked without run ids — probe cannot watch']);
  const b = jobs.parkedRecord(base, { ok: true, text: 'launched alpha-r7', files: [], park: { minutes: 120, check: 'c', watch: 'project' }, sessionId: 's' });
  assert.equal(b.probe.cmd, "bin/runs peek 'alpha-r7' --probe");
  assert.deepEqual(jobs.needsAction(b), []);
  delete process.env.RELAY_PARK_MINUTE_MS;
});

test('probe failures: any non-zero exit fails; ssh / connection errors are transient, command and read-only errors are not', async () => {
  const { failureOf, errorLine } = probe();
  assert.equal(failureOf({ exit: 0, out: 'error: whatever', failed: null }), null, 'exit 0 is a reading, whatever it prints');
  const ro = failureOf({ exit: 1, out: 'Traceback (most recent call last):\n  File "x.py"\nsqlite3.OperationalError: attempt to write a readonly database\n', failed: null });
  assert.equal(ro.kind, 'command');
  assert.equal(ro.readOnly, true);
  assert.equal(ro.line, 'sqlite3.OperationalError: attempt to write a readonly database');
  assert.equal(failureOf({ exit: 1, out: 'still going', failed: null }).kind, 'command', 'exit 1 with the same output every time');
  assert.equal(failureOf({ exit: 2, out: '', failed: null }).reason, 'exit 2');
  assert.equal(failureOf({ exit: 255, out: '', failed: null }).kind, 'transient', 'ssh exit 255');
  assert.equal(failureOf({ exit: 1, out: 'ssh: connect to host h port 22: Connection timed out', failed: null }).kind, 'transient');
  assert.equal(failureOf({ exit: 255, out: 'Connection timed out during banner exchange\nConnection to UNKNOWN port 65535 timed out', failed: null }).kind, 'transient');
  assert.equal(failureOf({ exit: 255, out: 'Permission denied (publickey).', failed: null }).kind, 'command', 'a refused login is not a passing network problem');
  assert.equal(failureOf({ exit: null, code: 127, out: 'sh: x: command not found', failed: 'the command could not run (exit 127): sh: x: command not found' }).kind, 'command');
  assert.equal(failureOf({ exit: null, code: 127, out: '', failed: 'the command could not run (exit 127): x' }).exit, 127);
  assert.equal(failureOf({ exit: null, out: '', failed: 'timed out after 60 s' }).kind, 'transient');
  assert.equal(failureOf({ exit: null, out: '', failed: 'output over 128 KB' }).kind, 'command');
  assert.equal(failureOf({ exit: null, out: '', failed: 'refused: a background job (&)' }).kind, 'command');
  assert.equal(failureOf({ exit: null, out: '', failed: 'cancelled' }), null);
  assert.equal(errorLine('a\nb\n'), 'b', 'no error line: the last line');
  // a real run: the probe's exit code and output make the failure
  const { project } = home();
  const r = await probe().run({ cmd: `node -e "console.error('attempt to write a readonly database'); process.exitCode=1"`, timeoutSec: 10 }, { cwd: project });
  assert.equal(r.exit, 1);
  assert.equal(failureOf(r).kind, 'command');
});

test('connection retries back off from 1 min to max(interval, 15 min); slept time is not counted; blind over 2 h is Needs action', () => {
  home();
  process.env.RELAY_PARK_MINUTE_MS = '60000';
  const p = probe();
  const min = 60000;
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((k) => p.retryDelayMs(k, 5 * min) / min), [1, 2, 4, 8, 15, 15]);
  assert.equal(p.retryDelayMs(9, 60 * min) / min, 60, 'a longer interval is the cap');
  const t = 1e12;
  assert.equal(p.sleptSince([{ from: t - 10 * min, gapMs: 15 * min }, { from: t + 20 * min, gapMs: 30 * min }, { from: t - 60 * min, gapMs: min }], t), 35 * min);
  const jobs = require(`${SRC}/core/jobs`);
  const now = Date.now();
  const blind = (sinceMin) => ({ id: 'b1', state: 'parked', parkedAt: now - 5 * min, wakeAt: now + 60 * min, cwd: '/tmp', probeBlind: { since: now - sinceMin * min, parkedAt: now - 5 * min, kind: 'command', reason: 'the watch command failed 3 times in a row (exit 1: boom)', cmd: 'x', source: 'worker' }, flagAt: { [p.PROBE_BLIND_ITEM]: now - sinceMin * min } });
  assert.deepEqual(jobs.needsAction(blind(90)), [], 'blind for 90 min: a note, not Needs action');
  assert.deepEqual(jobs.needsAction(blind(130)), ['probe blind for over 2 h']);
  assert.deepEqual(jobs.needsAction({ ...blind(130), parkedAt: now }), [], 'a blind state from an earlier park does not count');
  assert.deepEqual(jobs.needsAction({ ...blind(130), acks: [{ at: now, flags: ['probe blind for over 2 h'], resolution: 'checked' }] }), [], 'relay_ack resolves it');
  const text = jobs.describe(blind(90), { withReport: false });
  assert.match(text, /Probe blind: the watch command failed 3 times in a row \(exit 1: boom\) \(since .*\); the timer wakes it at .*No project watch_probe took over/);
  delete process.env.RELAY_PARK_MINUTE_MS;
});

test('steering: a worker command that failed in the sandbox is named in the wake prompt, with watch: project when the project has a probe', () => {
  const p = probe();
  const fail = { kind: 'command', exit: 1, line: 'sqlite3.OperationalError: attempt to write a readonly database', reason: 'exit 1: …' };
  const withProject = p.steerLine(fail, { cmd: 'bin/runs status r1', sandboxed: true, hasProject: true });
  assert.equal(withProject, 'Your watch command (`bin/runs status r1`) failed in the read-only probe sandbox: sqlite3.OperationalError: attempt to write a readonly database; use `watch: project` or a read-only command. A watch command must only read (it may not write files, ledgers or databases) and must exit 0 whenever it could read the status.');
  assert.match(p.steerLine(fail, { cmd: 'x', sandboxed: false, hasProject: false }), /failed when Relay ran it as a watch probe: .*; use a read-only command\./);
  assert.equal(p.steerLine({ ...fail, kind: 'transient' }, { cmd: 'x' }), '', 'a connection problem is not the worker\'s to fix');
  const wp = park().wakePrompt(3, { why: 'timer', probeFail: withProject });
  assert.match(wp, /Woken because: timer\.\nYour watch command \(`bin\/runs status r1`\) failed in the read-only probe sandbox/);
});
