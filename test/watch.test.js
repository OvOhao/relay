'use strict';
process.env.RELAY_TEST = '1'; // refuse `codex login` / `logout` for any CODEX_HOME outside the temp folder (backends/codex.js loginGuard)
// Watch probes end to end: a parked job's runner runs the worker's (or the project's) read-only status command without
// any model call and wakes the job as soon as its output changes; the park's minutes are only a fallback. Queue waits
// the probe sees raise the fallback for queued runs; a failing probe hands back to the timer; wakes without progress
// back off and end in Needs action; a watched wake starts without the folder lock and takes it only to write; a
// read-only check moves to another provider when its own is limited; old parked jobs without a probe keep working.
// Driven through the real tool-call process, the detached job runner and the fake Claude / Codex CLIs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const FAKE_CLAUDE = path.join(__dirname, 'fake-claude.js');
const FAKE_CODEX = path.join(__dirname, 'fake-codex.js');
const SRC = path.join(__dirname, '..', 'src');

function sandbox(plan, { minuteMs = 200, accounts = [['lead', { desktop: true }], ['w1']], tail = '', settings = {} } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-watch-test-')));
  Object.assign(process.env, {
    RELAY_HOME: path.join(root, 'home'), RELAY_HUB: path.join(root, 'hub'), FAKE_STATE: path.join(root, 'state'),
    FAKE_PLAN: JSON.stringify(plan), RELAY_CLAUDE_CMD: JSON.stringify([process.execPath, FAKE_CLAUDE]), RELAY_CODEX_CMD: JSON.stringify([process.execPath, FAKE_CODEX]),
    RELAY_TICK: '0.05', RELAY_SLACK: '0', RELAY_PARK_MINUTE_MS: String(minuteMs), RELAY_PARK_STEP_MS: '100', FAKE_PARK_TAIL: tail,
  });
  for (const k of ['RELAY_TAKEOVER', 'FAKE_DELAY_MS', 'FAKE_REPORT_CHARS', 'RELAY_MAX_WAKES', 'FAKE_REPORT', 'RELAY_MAX_WAIT']) delete process.env[k];
  fs.mkdirSync(process.env.FAKE_STATE, { recursive: true });
  fs.mkdirSync(process.env.RELAY_HUB, { recursive: true });
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  const store = require(`${SRC}/core/store`);
  store.save(accounts.map(([n, extra = {}]) => {
    const codex = extra.provider === 'codex';
    const dir = codex ? path.join(root, 'home', 'codex', n) : path.join(root, 'home', 'accounts', n);
    if (codex) fs.mkdirSync(dir, { recursive: true });
    return { ...store.newAccount(n, dir, codex ? '' : `${n}@x.com`), ...(codex ? { model: 'gpt-test' } : {}), ...extra };
  }));
  store.saveSettings({ jobsPerWorker: 1, ...settings });
  const invocations = () => {
    const f = path.join(process.env.FAKE_STATE, 'invocations.jsonl');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  };
  return { root, project, store, invocations };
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T = require('./helpers/timing');
const { until } = T; // condition waits with generous, scaled ceilings
const jobsMod = () => require(`${SRC}/core/jobs`);
const rec = (id) => jobsMod().read(id);
const readFile = file => `node -e "process.stdout.write(require('fs').readFileSync('${file}'))"`;
const statusProbe = readFile('status.json') + ' {run_ids}';
const expandedProbe = readFile('status.json') + " 'r1'";
const parkedNo = (id, n) => { const r = rec(id); return r && r.state === 'parked' && (r.wakes || 0) === n ? r : null; };

test('a watch probe that flips wakes the job within one probe interval, long before the fallback timer', async () => {
  // park 120 min with a probe: fallback 360 min (72 s here); the worker's command is probed every 300 "s" (1 s here)
  const cmd = `node -e "console.log(require('fs').existsSync('done.flag')?'done':'pending')"`;
  const s = sandbox({ w1: ['park:120', 'ok'] }, { tail: ' | watch: ' + cmd });
  const id = jobId((await toolCall('relay_start', { task: 'launch', cwd: s.project, title: 'Flip' })).text);
  const p = await until(() => { const r = parkedNo(id, 0); return r && r.probe && r.probe.last ? r : null; });
  assert.equal(p.parkMinutes, 360);
  assert.equal(p.probe.source, 'worker');
  assert.equal(p.probeLog[0].decision, 'baseline');
  assert.equal(p.probeLog[0].exit, 0);
  await until(() => (rec(id).probeLog || []).some((e) => e.decision === 'unchanged'));
  const poll = await toolCall('relay_poll', { detail: 'full', job_ids: [id] });
  assert.ok(poll.text.includes('Watch probe (watching): `' + cmd + '`'));
  assert.match(poll.text, /Park plan: woken by .*360 min; the worker asked for 120\): fallback timer 3× the estimate; watching/);
  const flipAt = Date.now();
  fs.writeFileSync(path.join(s.project, 'done.flag'), '');
  const done = await until(() => (['done', 'failed'].includes(rec(id).state) ? rec(id) : null));
  assert.equal(done.state, 'done');
  const w = done.wakeLog[0];
  assert.equal(w.trigger, 'probe');
  assert.match(w.why, /"done" count 0 → 1/);
  assert.ok(w.wokeAt - flipAt < 1000 + T.ms(3000), `woke ${w.wokeAt - flipAt} ms after the flip (interval 1000 ms)`);
  assert.ok(w.wokeAt < done.parkedAt + Math.min(T.ms(36000), 60000), 'nowhere near the 72 s fallback');
  assert.equal(done.probeLog[done.probeLog.length - 1].decision, 'wake');
  const inv = s.invocations();
  assert.match(inv[1].prompt, /Woken because: .*"done" count 0 → 1/);
  assert.doesNotMatch(inv[1].prompt, /Your watch command/, 'nothing to fix');
  assert.match(fs.readFileSync(jobsMod().logFile(id), 'utf8'), /handing over to a fresh runner .*the watch probe saw a change: .*"done" count 0 → 1/);
});

test('a file existence probe exits 1 until the file appears: those exits are failures, but 1 → 0 before the limit still wakes the job', async () => {
  const s = sandbox({ w1: ['park:120', 'ok'] }, { tail: ` | watch: node -e "process.exitCode=require('fs').existsSync('done.flag')?0:1"` });
  const id = jobId((await toolCall('relay_start', { task: 'launch', cwd: s.project, title: 'TestF' })).text);
  const p = await until(() => { const r = parkedNo(id, 0); return r && (r.probeLog || []).length ? r : null; });
  assert.equal(p.probeLog[0].decision, 'failed', 'a non-zero exit is not a reading');
  assert.equal(p.probeLog[0].kind, 'command');
  assert.equal(p.probe.last, null);
  fs.writeFileSync(path.join(s.project, 'done.flag'), '');
  const done = await until(() => (['done', 'failed'].includes(rec(id).state) ? rec(id) : null));
  assert.equal(done.wakeLog[0].trigger, 'probe');
  assert.equal(done.wakeLog[0].why, 'probe exit code 1 → 0');
});

test('queued -> running -> done: the queue raises the fallback while queued, each start and end wakes the job, queue waits are kept', async () => {
  const s = sandbox({ w1: ['park:20', 'park:20', 'ok'] }, { tail: ' | runs: r1 | watch: ' + readFile('status.json') });
  const status = (st) => fs.writeFileSync(path.join(s.project, 'status.json'), JSON.stringify({ runs: [{ id: 'r1', state: st, updated: Date.now() }] }));
  status('queued');
  // this project's earlier queue waits: q75 of 90 min
  require(`${SRC}/core/probe`).recordQueueWaits(s.project, [40, 60, 80, 120].map((m) => ({ run: `old${m}`, waitMs: m * 200 })));
  const id = jobId((await toolCall('relay_start', { task: 'submit r1', cwd: s.project, title: 'Queue' })).text);
  const p = await until(() => { const r = parkedNo(id, 0); return r && r.probe && r.probe.last ? r : null; });
  assert.equal(p.parkMinutes, 20, 'the worker asked for 20 min (under the cache window: no ×3)');
  assert.equal(p.probe.last.counts.queued, 1);
  assert.ok(p.wakeAt - p.parkedAt >= 90 * 200 - 50, `queued: the fallback is at least the q75 queue wait (got ${p.wakeAt - p.parkedAt} ms)`);
  assert.match(p.probeLog[0].why, /runs queued: fallback raised to q75 90 min/);
  assert.match(p.parkNote, /Runs are queued: the fallback was raised/);
  await sleep(600);
  status('running');
  const second = await until(() => { const r = parkedNo(id, 1); return r && r.probe && r.probe.last ? r : null; });
  assert.equal(second.lastWake.trigger, 'probe');
  assert.match(second.lastWake.why, /run r1 started \(queued → running\)/);
  assert.equal(second.noProgress, 0);
  assert.equal(second.wakeAt - second.parkedAt <= 20 * 200 + 300, true, 'running: the worker\'s own estimate again');
  status('done');
  const done = await until(() => (['done', 'failed'].includes(rec(id).state) ? rec(id) : null));
  assert.match(done.wakeLog[1].why, /run r1 ended \(running → done\)/);
  const qs = require(`${SRC}/core/probe`).queueStats(s.project);
  assert.equal(qs.n, 5, 'the queued -> running wait was recorded');
  const st = await toolCall('relay_status', { cwd: s.project });
  assert.match(st.text, /Queue waits \(from watch probes\):\n  - project: queue waits seen by watch probes in the last 7 days: 5 runs/);
});

test('a probe that keeps failing stops after 3 tries: the timer (the worker\'s own estimate) wakes the job, and the wake says why', async () => {
  // 400 ms a minute: the timer wakes it 24 s after the park, room for the poll and status calls that look at the blind
  // park on a loaded machine (at 100 ms the 6 s park could end before relay_status ran)
  const minuteMs = 400;
  const s = sandbox({ w1: ['park:61', 'ok'] }, { minuteMs, tail: ' | watch: no-such-status-command --json' });
  const id = jobId((await toolCall('relay_start', { task: 'launch', cwd: s.project, title: 'Failing' })).text);
  const p = await until(() => parkedNo(id, 0));
  assert.equal(p.parkMinutes, 183, 'with the probe: 3× 61');
  const stopped = await until(() => { const r = rec(id); return r.probe && r.probe.status === 'failed' ? r : null; });
  assert.equal(stopped.probeLog.length, 3);
  assert.match(stopped.probe.stopWhy, /3 failures in a row, last: the command could not run \(exit 127\)/);
  assert.ok(Math.abs(stopped.wakeAt - (stopped.parkedAt + 61 * minuteMs)) < 300, 'back to the 61-minute timer');
  const poll = await toolCall('relay_poll', { detail: 'full', job_ids: [id] });
  assert.match(poll.text, /Probe blind: the watch command failed 3 times in a row \(exit 127: .*\) \(since .*\); the timer wakes it at/);
  assert.doesNotMatch(poll.text, /Needs action/, 'blind for minutes only: a note, not Needs action');
  assert.match((await toolCall('relay_status', { cwd: s.project })).text, /PARKED.*probe blind: the watch command failed 3 times in a row/);
  const done = await until(() => (rec(id).state === 'done' ? rec(id) : null));
  assert.equal(done.wakeLog[0].trigger, 'timer');
  assert.match(done.wakeLog[0].why, /^timer \(the watch probe stopped: 3 failures in a row/);
  assert.match(fs.readFileSync(jobsMod().logFile(id), 'utf8'), /the watch probe is blind: the watch command failed 3 times in a row \(exit 127: .*command not found\)/);
  // blind, without a project probe: the record, the wake log and the next wake prompt say so
  assert.equal(stopped.probeBlind.kind, 'command');
  assert.equal(stopped.probeBlind.source, 'worker');
  assert.match(done.wakeLog[0].probeBlind.reason, /failed 3 times in a row \(exit 127/);
  assert.match(s.invocations()[1].prompt, /Your watch command \(`no-such-status-command --json`\) failed (in the read-only probe sandbox|when Relay ran it as a watch probe): .*command not found; use a read-only command\./);
});

test('wakes without progress back off from the 2nd and put the job into Needs action at the 6th; progress resets it', async () => {
  const s = sandbox({ w1: ['park:5', 'park:5', 'park:5', 'park:5', 'park:5', 'park:5', 'park:5', 'ok'] }, { minuteMs: 40 });
  const id = jobId((await toolCall('relay_start', { task: 'launch', cwd: s.project, title: 'Stuck' })).text);
  const six = await until(() => parkedNo(id, 6));
  assert.deepEqual(six.history.filter((h) => h.state === 'parked').map((h) => h.noProgress), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(six.history.filter((h) => h.state === 'parked').map((h) => h.minutes), [5, 5, 8, 11, 17, 25, 38]);
  assert.deepEqual(jobsMod().needsAction(six), ['6 wakes without progress']);
  const poll = await toolCall('relay_poll', { detail: 'full', job_ids: [id] });
  assert.match(poll.text, new RegExp(`Needs action: ${id} "Stuck": 6 wakes without progress`));
  assert.match(poll.text, /Wakes in a row without progress: 6 \(the timer grows 1\.5× per wake from the 2nd\)/);
  assert.match(fs.readFileSync(jobsMod().logFile(id), 'utf8'), /needs action: 6 wakes without progress/);
  // the leader can acknowledge it like any other item
  const ack = await toolCall('relay_ack', { job_ids: [id], resolution: 'the queue is just long', flags: ['6 wakes without progress'] });
  assert.doesNotMatch(ack.text, /error/i);
  assert.deepEqual(jobsMod().needsAction(rec(id)), []);
  await toolCall('relay_cancel', { job_ids: [id] });
});

test('a scoped timer wake starts read-only on contention and a write request before the summary resumes the same job', async () => {
  const s = sandbox({ w1: ['park:5', 'park:5', 'needwrite', 'park:5', 'needwrite', 'ok'] }, { settings: { permissionMode: 'auto' } });
  const memory = require(`${SRC}/core/memory`);
  const id = jobId((await toolCall('relay_start', { task: 'launch', cwd: s.project, title: 'Scoped', scope: ['src'] })).text);
  await until(() => parkedNo(id, 0));
  // another job holds src/ while the parked job wakes
  const held = memory.acquireScopes(s.project, [path.join(s.project, 'src')], { thread: 'other-writer' }, { legacy: false });
  assert.ok(held.release, 'the test holds the scope');
  const again = await until(() => parkedNo(id, 1));
  const w1 = again.wakeLog[0];
  assert.equal(w1.lockFree, true);
  assert.equal(w1.needWrite, false);
  assert.ok(w1.lockWaitMs < 500, `no folder wait (${w1.lockWaitMs} ms)`);
  for (const k of ['snapshotMs', 'workerWaitMs']) assert.equal(typeof w1[k], 'number', k);
  const inv1 = s.invocations()[1];
  assert.equal(inv1.permissionMode, 'default', 'read-only phase');
  assert.ok(inv1.disallowedTools.includes('Edit') && inv1.disallowedTools.includes('Write'));
  assert.match(inv1.prompt, /starts read-only and without the folder lock/);
  // the second wake asks to write: it waits for the folder, then the same session continues with write access
  const waiting = await until(() => { const r = jobsMod().view(rec(id)); return r.state === 'waiting for folder' ? r : null; });
  assert.equal(waiting.id, id);
  assert.equal(s.invocations().length, 3, 'the write turn waits for lock release');
  await sleep(400);
  held.release();
  const done = await until(() => (rec(id).state === 'done' ? rec(id) : null));
  const w2 = done.wakeLog[1];
  assert.equal(w2.needWrite, true);
  assert.ok(w2.writeLockWaitMs >= 300, `waited for the folder (${w2.writeLockWaitMs} ms)`);
  const inv = s.invocations();
  assert.equal(inv[3].prompt, require(`${SRC}/core/park`).WRITE_GRANTED);
  assert.equal(inv[3].resume, inv[2].resume || done.sessionId, 'the same session');
  assert.equal(inv[3].permissionMode, 'auto', 'write access: the Settings permission mode');
  assert.ok(!(inv[3].disallowedTools || []).includes('Edit'));
  assert.match(inv[4].prompt, /Relay holds the scope lock/);
  assert.equal(inv[5].prompt, require(`${SRC}/core/park`).WRITE_GRANTED);
  assert.equal(inv[5].resume, inv[4].resume);
  for (const key of ['permissionMode', 'allowedTools', 'disallowedTools']) assert.deepEqual(inv[4][key], inv[0][key], key);
});

test('a read-only job whose provider is at its limit at a wake: the check moves to another provider\'s worker (new session, handoff note)', async () => {
  const s = sandbox({ w1: ['park:5', 'limit:7200'], cx1: ['ok'] }, { accounts: [['lead', { desktop: true }], ['w1'], ['cx1', { provider: 'codex' }]] });
  process.env.RELAY_MAX_WAIT = '1';
  const id = jobId((await toolCall('relay_start', { task: 'audit the logs', cwd: s.project, title: 'RO', read_only: true })).text);
  await until(() => parkedNo(id, 0));
  const done = await until(() => (['done', 'failed'].includes(rec(id).state) && rec(id).wakes ? rec(id) : null));
  delete process.env.RELAY_MAX_WAIT;
  assert.equal(done.state, 'done', done.report);
  assert.equal(done.provider, 'codex');
  assert.equal(done.wakeLog[0].switchedTo, 'codex');
  assert.deepEqual(done.wakeLog[0].handoff, [{ reason: 'provider', n: 1 }]);
  assert.match(fs.readFileSync(jobsMod().logFile(id), 'utf8'), /this read-only check moves to a codex worker/);
  const execs = s.invocations().filter((i) => i.kind === 'exec');
  assert.equal(execs.length, 1);
});

test('a job that may write, at a wake with every worker limited: it waits for the first one back (no provider switch, no failure, no new park) and continues there', async () => {
  const s = sandbox({ w1: ['park:5', 'limit:7200', 'ok'], cx1: ['ok'] }, { accounts: [['lead', { desktop: true }], ['w1'], ['cx1', { provider: 'codex' }]] });
  const memory = require(`${SRC}/core/memory`);
  const id = jobId((await toolCall('relay_start', { task: 'change things', cwd: s.project, title: 'RW' })).text);
  try {
    await until(() => parkedNo(id, 0));
    // the check hits w1's limit; every Claude worker is limited: the check waits, holding no account
    const run = await until(() => memory.listRuns().find((r) => r.jobId === id && r.status === 'waiting' && r.waitingUntil) || null);
    assert.equal(run.account, null, 'a waiting run names no account');
    assert.match(run.lastLine, /every worker is at its usage limit; it starts on the first one back/);
    assert.equal(rec(id).state, 'queued', 'not parked again, not failed');
    // a usage reading clears w1's limit long before its reset: the check starts there at its next look
    s.store.update('w1', { blockedUntil: 0, blockedReason: '' });
    const done = await until(() => (['done', 'failed'].includes(rec(id).state) ? rec(id) : null));
    assert.equal(done.state, 'done', done.report);
    assert.equal(done.provider, 'claude');
    assert.equal(done.account, 'w1');
    assert.equal(s.invocations().filter((i) => i.kind === 'exec').length, 0, 'no provider switch');
    assert.doesNotMatch(fs.readFileSync(jobsMod().logFile(id), 'utf8'), /no worker at wake/);
  } finally {
    // a failed assertion must not leave its runner waiting for a reset hours away
    if (!['done', 'failed', 'cancelled'].includes(rec(id).state)) await toolCall('relay_cancel', { job_ids: [id] });
  }
});

test('an old parked job without a probe still wakes on its timer (why: timer) and parks again with the new plan', async () => {
  const s = sandbox({ w1: ['park:5', 'ok'] });
  const jobs = jobsMod();
  // a record as code from before watch probes left it: no probe, no noProgress, no parkNote
  const id = `old${Math.random().toString(36).slice(2, 8)}`;
  fs.mkdirSync(jobs.dir(), { recursive: true });
  fs.writeFileSync(jobs.jobFile(id), JSON.stringify({
    id, state: 'parked', request: { task: 't', cwd: s.project, thread: '' }, cwd: s.project, project: 'project', title: 'Old', provider: 'claude',
    createdAt: Date.now() - 3600e3, pid: null, log: jobs.logFile(id), wakes: 0, wakeAt: Date.now() + 500, parkedAt: Date.now() - 1000, sessionId: 'sess-old', account: 'w1', report: 'launched',
  }));
  jobs.reviveParked(process.env);
  const again = await until(() => parkedNo(id, 1));
  assert.equal(again.wakeLog[0].why, 'timer');
  assert.equal(again.wakeLog[0].trigger, 'timer');
  assert.equal(again.probe, null);
  assert.equal(again.noProgress, 1, 'a timer wake that changed no files');
  const done = await until(() => (rec(id).state === 'done' ? rec(id) : null));
  assert.equal(done.wakes, 2);
});

test('a worker\'s own watch command that reads no run states is replaced by the project probe after 2 readings; the next wake says so and may run it', async () => {
  const s = sandbox({ w1: ['park:120', 'ok'] }, { tail: ' | runs: r1 | watch: echo still-going' });
  fs.mkdirSync(path.join(s.project, '.relay'), { recursive: true });
  fs.writeFileSync(path.join(s.project, '.relay', 'project.json'), JSON.stringify({ watch_probe: { cmd: statusProbe, interval_sec: 300 } }));
  const status = (st) => fs.writeFileSync(path.join(s.project, 'status.json'), JSON.stringify([{ id: 'r1', state: st }]));
  status('queued');
  const id = jobId((await toolCall('relay_start', { task: 'watch r1', cwd: s.project, title: 'Switch', read_only: true })).text);
  const sw = await until(() => { const r = rec(id); return r && r.probe && r.probe.source === 'project' && r.probe.last ? r : null; });
  assert.equal(sw.probe.cmd, expandedProbe);
  assert.equal(sw.probeSwitch.from, 'echo still-going');
  assert.match(sw.probeSwitch.why, /2 readings of the worker's watch command found no run states/);
  assert.deepEqual(sw.probeLog.map((e) => e.decision).slice(0, 3), ['baseline', 'switched to the project probe', 'baseline']);
  assert.match(sw.parkNote, /Switched to the project's probe/);
  assert.match((await toolCall('relay_poll', { detail: 'full', job_ids: [id] })).text, /Watch command replaced: 2 readings/);
  status('running');
  const done = await until(() => (['done', 'failed'].includes(rec(id).state) ? rec(id) : null));
  assert.match(done.wakeLog[0].why, /run r1 started \(queued → running\)/);
  const wakeInv = s.invocations()[1];
  assert.match(wakeInv.prompt, /Relay replaced your watch command \(`echo still-going`\) with the project's probe/);
  assert.match(wakeInv.prompt, /Run states read by the watch probe at .*\n- r1: running/);
  assert.ok(wakeInv.allowedTools.includes(`Bash(${expandedProbe})`), 'the read-only check may run the project probe exactly');
  assert.ok(wakeInv.prompt.includes('you may run exactly: `' + expandedProbe + '`'));
  // the worker instructions of a project with a probe ask for watch: project
  assert.match(s.invocations()[0].prompt, /This project has its own status probe/);
});

test('watch: project with no run ids anywhere: the job parks on the timer and shows "parked without run ids — probe cannot watch"', async () => {
  const s = sandbox({ w1: ['park:120'] }, { tail: ' | watch: project' });
  fs.mkdirSync(path.join(s.project, '.relay'), { recursive: true });
  fs.writeFileSync(path.join(s.project, '.relay', 'project.json'), JSON.stringify({ watch_probe: { cmd: statusProbe } }));
  const id = jobId((await toolCall('relay_start', { task: 'launch', cwd: s.project, title: 'NoIds' })).text);
  const p = await until(() => parkedNo(id, 0));
  assert.equal(p.probe, null);
  assert.equal(p.noRunIds, true);
  const poll = await toolCall('relay_poll', { detail: 'full', job_ids: [id] });
  assert.match(poll.text, new RegExp(`Needs action: ${id} "NoIds": parked without run ids — probe cannot watch`));
  assert.match(poll.text, /not watching: the project's watch_probe needs run ids/);
  await toolCall('relay_cancel', { job_ids: [id] });
});

test('a legacy custom probe printing a PBS qstat table still wakes the job when a job goes from Q to R', async () => {
  const s = sandbox({ w1: ['park:120', 'ok'] }, { tail: ' | watch: ' + readFile('qstat.txt') });
  const table = (st) => fs.writeFileSync(path.join(s.project, 'qstat.txt'), `Job id            Name             User              Time Use S Queue\n----------------  ---------------- ----------------  -------- - -----\n4242.srv          train            u1                0        ${st} gpu\n`);
  table('Q');
  const id = jobId((await toolCall('relay_start', { task: 'submit', cwd: s.project, title: 'PBS' })).text);
  const p = await until(() => { const r = parkedNo(id, 0); return r && r.probe && r.probe.last ? r : null; });
  assert.equal(p.probe.last.counts.queued, 1);
  await sleep(300);
  table('R');
  const done = await until(() => (['done', 'failed'].includes(rec(id).state) ? rec(id) : null));
  assert.match(done.wakeLog[0].why, /run 4242\.srv started \(queued → running\)/);
  assert.equal(done.probe.source, 'worker', 'no project probe: the custom command stays');
});

test('after a promotion with new output readers, a parked probe\'s first reading is a new baseline, not a change (no spurious wake)', async () => {
  const s = sandbox({ w1: ['ok'] });
  const jobs = jobsMod();
  fs.mkdirSync(path.join(s.project, 'runs', 'r7'), { recursive: true });
  fs.writeFileSync(path.join(s.project, 'runs', 'r7', 'exit_code'), '0\n');
  // a record as the earlier readers left it: same output, no run states read, no parser version
  const id = `pv${Math.random().toString(36).slice(2, 8)}`;
  fs.mkdirSync(jobs.dir(), { recursive: true });
  fs.writeFileSync(jobs.jobFile(id), JSON.stringify({
    id, state: 'parked', request: { task: 't', cwd: s.project, thread: '' }, cwd: s.project, project: 'project', title: 'Legacy', provider: 'claude',
    createdAt: Date.now() - 3600e3, pid: null, log: jobs.logFile(id), wakes: 0, wakeAt: Date.now() + 60000, parkedAt: Date.now() - 1000, sessionId: 'sess-l', account: 'w1', report: 'launched',
    probe: { cmd: `node -e "const p='runs/r7/exit_code';console.log(p+':'+require('fs').readFileSync(p,'utf8').trim())"`, source: 'worker', runIds: [], status: 'active', intervalMs: 300, timeoutMs: 60000, timerAt: Date.now() + 60000, count: 1, failures: 0, queuedSince: {},
      last: { at: Date.now() - 1000, exit: 0, sig: { exit: 0, states: { '#done': '0' }, ends: {} }, counts: { queued: 0, running: 0, ended: 0, other: 0 }, out: 'runs/r7/exit_code:0' } },
  }));
  jobs.reviveParked(process.env);
  const r = await until(() => { const x = rec(id); return (x.probeLog || []).length >= 2 ? x : null; });
  assert.equal(r.probeLog[0].decision, 'baseline (new output readers)');
  assert.equal(r.probeLog[1].decision, 'unchanged');
  assert.equal(r.state, 'parked', 'not woken');
  assert.equal(r.probe.last.counts.ended, 1, 'the new readers see the run');
  await toolCall('relay_cancel', { job_ids: [id] });
});

test('a worker command that fails the same way every run (a write refused in the read-only sandbox) switches to the project probe after 3; the next wake tells the worker why', async () => {
  const s = sandbox({ w1: ['park:120', 'ok'] }, { tail: ` | runs: r1 | watch: node -e "console.error('sqlite3.OperationalError: attempt to write a readonly database'); process.exitCode=1"` });
  fs.mkdirSync(path.join(s.project, '.relay'), { recursive: true });
  fs.writeFileSync(path.join(s.project, '.relay', 'project.json'), JSON.stringify({ watch_probe: { cmd: statusProbe, interval_sec: 300 } }));
  const status = (st) => fs.writeFileSync(path.join(s.project, 'status.json'), JSON.stringify([{ id: 'r1', state: st }]));
  status('queued');
  const id = jobId((await toolCall('relay_start', { task: 'watch r1', cwd: s.project, title: 'ReadOnly', read_only: true })).text);
  const sw = await until(() => { const r = rec(id); return r && r.probe && r.probe.source === 'project' && r.probe.last ? r : null; });
  assert.deepEqual(sw.probeLog.map((e) => e.decision).slice(0, 4), ['failed', 'failed', 'switched to the project probe', 'baseline'], 'identical failures are not "unchanged"');
  assert.match(sw.probeSwitch.why, /^the watch command failed 3 times in a row \(exit 1: sqlite3\.OperationalError: attempt to write a readonly database\)$/);
  assert.equal(sw.probeSwitch.fail.kind, 'command');
  assert.equal(sw.probeBlind || null, null, 'switched, so not blind');
  assert.match((await toolCall('relay_poll', { detail: 'full', job_ids: [id] })).text, /Watch command replaced: the watch command failed 3 times in a row/);
  status('running');
  const done = await until(() => (['done', 'failed'].includes(rec(id).state) ? rec(id) : null));
  assert.match(done.wakeLog[0].why, /run r1 started \(queued → running\)/);
  assert.match(done.wakeLog[0].probeSwitch.why, /failed 3 times in a row/);
  const prompt = s.invocations()[1].prompt;
  assert.match(prompt, /Relay replaced your watch command .* with the project's probe/);
  assert.ok(prompt.includes("with the project's probe (`" + expandedProbe + "`): the watch command failed 3 times"));
  assert.match(prompt, /Your watch command \(`node -e .*`\) failed (in the read-only probe sandbox|when Relay ran it as a watch probe): sqlite3\.OperationalError: attempt to write a readonly database; use `watch: project` or a read-only command\./);
});

test('ssh connection failures retry with backoff and do not switch at once; after 30 min of them the project probe takes over', async () => {
  // minute = 200 ms: retries after 200, 400, 800 ms...; the 30-minute limit is 6 s
  const s = sandbox({ w1: ['park:120', 'ok'] }, { tail: ` | runs: r1 | watch: node -e "console.error('Connection timed out during banner exchange'); process.exitCode=255"` });
  fs.mkdirSync(path.join(s.project, '.relay'), { recursive: true });
  fs.writeFileSync(path.join(s.project, '.relay', 'project.json'), JSON.stringify({ watch_probe: { cmd: statusProbe, interval_sec: 300 } }));
  fs.writeFileSync(path.join(s.project, 'status.json'), JSON.stringify([{ id: 'r1', state: 'running' }]));
  const id = jobId((await toolCall('relay_start', { task: 'watch r1', cwd: s.project, title: 'Ssh' })).text);
  const early = await until(() => { const r = rec(id); return r && r.probe && (r.probe.transient || 0) >= 4 ? r : null; });
  assert.equal(early.probe.source, 'worker', 'connection failures alone do not switch before 30 min');
  assert.equal(early.probe.failures || 0, 0, 'and do not count as command failures');
  assert.ok(early.probeLog.every((e) => e.kind === 'transient' && /^connection failed: retry in \d+ min/.test(e.decision)), JSON.stringify(early.probeLog.map((e) => e.decision)));
  const gaps = early.probeLog.slice(1).map((e, i) => e.at - early.probeLog[i].at);
  assert.ok(gaps[gaps.length - 1] > gaps[0] * 1.5, `the retries back off: ${gaps.join(', ')} ms`);
  assert.match((await toolCall('relay_poll', { detail: 'full', job_ids: [id] })).text, /Last probe failure \(connection\): exit 255: Connection timed out during banner exchange; \d+ connection failures in a row, retrying with backoff/);
  const sw = await until(() => { const r = rec(id); return r && r.probe && r.probe.source === 'project' ? r : null; });
  assert.ok(sw.probeSwitch.at - sw.parkedAt >= 30 * 200, 'only after 30 minutes');
  assert.match(sw.probeSwitch.why, /^the connection failed for \d+ min \(\d+ tries; last: Connection timed out during banner exchange\)$/);
  await toolCall('relay_cancel', { job_ids: [id] });
});

test('without a project probe, lasting connection failures make the probe blind: the timer wakes the job, the probe keeps retrying and a working reading clears it', async () => {
  // minute = 100 ms: the 30-minute limit is 3 s; park 120 min: timer 12 s, fallback 36 s
  const s = sandbox({ w1: ['park:120'] }, { minuteMs: 100, tail: ` | watch: node -e "const fs=require('fs');process.stdout.write(fs.readFileSync('net.txt'));process.exitCode=fs.existsSync('down')?1:0"` });
  fs.writeFileSync(path.join(s.project, 'net.txt'), 'ssh: connect to host h port 22: Connection timed out\n');
  fs.writeFileSync(path.join(s.project, 'down'), '');
  const id = jobId((await toolCall('relay_start', { task: 'watch', cwd: s.project, title: 'Blind' })).text);
  const b = await until(() => { const r = rec(id); return r && r.state === 'parked' && r.probeBlind ? r : null; });
  assert.equal(b.probeBlind.kind, 'transient');
  assert.equal(b.probe.status, 'active', 'a connection problem keeps retrying');
  assert.ok(Math.abs(b.wakeAt - (b.parkedAt + 120 * 100)) < 300, 'the timer (the worker\'s estimate), not the ×3 fallback');
  assert.match(b.parkNote, /Probe blind: the connection failed for \d+ min .*no project probe takes over: the project has no watch_probe/);
  assert.match((await toolCall('relay_poll', { detail: 'full', job_ids: [id] })).text, /Probe blind: the connection failed for/);
  fs.unlinkSync(path.join(s.project, 'down'));
  fs.writeFileSync(path.join(s.project, 'net.txt'), 'r1 running\n');
  const ok = await until(() => { const r = rec(id); return r && r.probe && r.probe.last ? r : null; });
  assert.equal(ok.probeBlind, null, 'a working reading ends the blind state');
  assert.equal(ok.probe.transient, 0);
  await toolCall('relay_cancel', { job_ids: [id] });
});

test('a watch command that read exit 0 and then fails (a job that left the queue) wakes the job at once', async () => {
  const s = sandbox({ w1: ['park:120', 'ok'] }, { tail: ` | watch: node -e "const fs=require('fs');if(fs.existsSync('st.txt'))console.log(fs.readFileSync('st.txt','utf8'));else{console.error('missing st.txt');process.exitCode=1}"` });
  fs.writeFileSync(path.join(s.project, 'st.txt'), '4242 R\n');
  const id = jobId((await toolCall('relay_start', { task: 'launch', cwd: s.project, title: 'Gone' })).text);
  await until(() => { const r = parkedNo(id, 0); return r && r.probe && r.probe.last ? r : null; });
  fs.unlinkSync(path.join(s.project, 'st.txt'));
  const done = await until(() => (['done', 'failed'].includes(rec(id).state) ? rec(id) : null));
  assert.equal(done.wakeLog[0].trigger, 'probe');
  assert.match(done.wakeLog[0].why, /^probe exit code 0 → 1 \(the watch command now fails: missing st\.txt\)$/);
  assert.doesNotMatch(s.invocations()[1].prompt, /Your watch command/, 'a probe wake already says what changed');
});
