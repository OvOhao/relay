'use strict';
process.env.RELAY_TEST = '1'; // refuse `codex login` / `logout` for any CODEX_HOME outside the temp folder (backends/codex.js loginGuard)
// Post-check repair in the same session (post_checks_repair), follow-ups that wait for a first job that never ran,
// job deadlines (deadline_min / on_deadline), and the Codex "Takes code jobs" switch with its queued reasons.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const T = require('./helpers/timing');

const FAKE_CLAUDE = path.join(__dirname, 'fake-claude.js');
const FAKE_CODEX = path.join(__dirname, 'fake-codex.js');
const SRC = path.join(__dirname, '..', 'src');
const WAIT_SEC = T.sec(90);

function sandbox(plan = {}, accounts = [['lead', { desktop: true }], ['w1']]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-repair-test-')));
  Object.assign(process.env, {
    RELAY_HOME: path.join(root, 'home'),
    RELAY_HUB: path.join(root, 'hub'),
    FAKE_STATE: path.join(root, 'state'),
    FAKE_PLAN: JSON.stringify(plan),
    RELAY_CLAUDE_CMD: JSON.stringify([process.execPath, FAKE_CLAUDE]),
    RELAY_CODEX_CMD: JSON.stringify([process.execPath, FAKE_CODEX]),
    RELAY_TICK: '0.05',
    RELAY_SLACK: '0',
  });
  for (const k of ['RELAY_TAKEOVER', 'FAKE_DELAY_MS', 'FAKE_REPORT', 'FAKE_TOOLS', 'FAKE_WRITE', 'FAKE_CONTEXT', 'FAKE_CODEX_PREFLIGHT', 'FAKE_CODEX_SIGNED_OUT', 'FAKE_CODEX_WRITE', 'RELAY_PARK_MINUTE_MS']) delete process.env[k];
  fs.mkdirSync(process.env.FAKE_STATE, { recursive: true });
  fs.mkdirSync(process.env.RELAY_HUB, { recursive: true });
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.writeFileSync(path.join(project, 'a.txt'), 'a file\n');
  fs.writeFileSync(path.join(project, 'src', 'parser.js'), 'module.exports = 1;\n');
  const store = require(`${SRC}/core/store`);
  store.save(accounts.map(([n, extra = {}]) => {
    const codex = extra.provider === 'codex';
    const dir = codex ? path.join(root, 'home', 'codex', n) : path.join(root, 'home', 'accounts', n);
    if (codex) fs.mkdirSync(dir, { recursive: true });
    return { ...store.newAccount(n, dir, codex ? '' : `${n}@x.com`), ...(codex ? { model: 'gpt-test' } : {}), ...extra };
  }));
  store.saveSettings({ jobsPerWorker: 0 });
  const invocations = () => {
    const f = path.join(process.env.FAKE_STATE, 'invocations.jsonl');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  const config = (obj) => { fs.mkdirSync(path.join(project, '.relay'), { recursive: true }); fs.writeFileSync(path.join(project, '.relay', 'project.json'), JSON.stringify(obj)); };
  return { root, project, store, invocations, config, claudeRuns: () => invocations().filter((i) => !i.kind), execs: () => invocations().filter((i) => i.kind === 'exec') };
}
const workers = () => require(`${SRC}/core/workers`);
const jobs = () => require(`${SRC}/core/jobs`);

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
const jobId = (text) => text.match(/Started job ([a-z0-9-]+)/)[1];
const until = async (fn, ms = 20000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
};
// a check that fails the first `failFor` times it runs, then passes (its counter lives outside the project folder)
const flakyCheck = (counter, failFor) => `node -e "const fs=require('fs'), p=process.argv[1]; const n=fs.existsSync(p)?Number(fs.readFileSync(p))+1:1; fs.writeFileSync(p,String(n)); if(n<=${failFor}){console.error('BROKEN-LINE-42');process.exitCode=1}else console.log('fine')" "${counter.split(path.sep).join('/')}"`;

// ---- A: post_checks_repair ----

test('post_checks_repair: a failing check gets one repair turn in the same session, the check runs again, both rounds recorded', async () => {
  const s = sandbox({ w2: ['ok', 'ok'] }, [['w1'], ['w2']]);
  const counter = path.join(s.root, 'state', 'n1');
  s.config({ post_checks_repair: 1, post_checks: [{ name: 'tests', cmd: flakyCheck(counter, 1) }, { name: 'lint', cmd: 'echo lint-ok' }] });
  process.env.FAKE_WRITE = 'notes.txt';
  const r = await workers().runWorker({ task: 'write notes', cwd: s.project, account: 'w2', model: 'sonnet' });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(r.meta.flags, [], 'fixed by the repair: no CHECKS_FAILED');
  const runs = s.claudeRuns();
  assert.ok(runs.every(i => i.account === 'w2' && i.model === 'sonnet'));
  assert.equal(runs.length, 2, 'the job, then exactly one repair turn');
  const first = s.invocations().find((i) => !i.kind && !i.resume);
  assert.ok(runs[1].resume, 'the repair turn resumes the session');
  assert.notEqual(runs[1].resume, null);
  assert.match(runs[1].prompt, /Fix only the problems these checks report/);
  assert.match(runs[1].prompt, /- tests: exit 1/);
  assert.match(runs[1].prompt, /BROKEN-LINE-42/);
  assert.doesNotMatch(runs[1].prompt, /lint-ok/, 'only the failing checks');
  assert.ok(first);
  const rep = r.meta.checksRepair;
  assert.equal(rep.status, 'done');
  assert.equal(rep.fixed, true);
  assert.deepEqual(rep.firstRound.map((c) => [c.name, c.code]), [['tests', 1]]);
  assert.deepEqual(rep.rerun.map((c) => [c.name, c.ok]), [['tests', true]]);
  assert.deepEqual(r.meta.checks.map((c) => [c.name, c.ok, c.round || 1]), [['tests', true, 2], ['lint', true, 1]], 'the final checks: the rerun replaces the failure');
  assert.match(r.text, /## Relay checks[\s\S]*- FAILED: tests: exit 1/, 'the first round is shown');
  assert.match(r.text, /## Post-check repair[\s\S]*all passed/);
  assert.match(r.text, /### The failing checks, run again\n\n- passed: tests: exit 0/);
  assert.equal(require(`${SRC}/core/memory`).readLedger(s.project).at(-1).checksRepair, 'fixed');
});

test('post_checks_repair: still failing after the repair: CHECKS_FAILED; long outputs reach the worker cut to 4,000 characters', async () => {
  const s = sandbox({ w1: ['ok', 'ok'] });
  s.config({ post_checks_repair: 1, post_checks: [{ name: 'a', cmd: `node -e "for(let i=1;i<=400;i++) console.log('line '+i+' of a long failing output xxxxxxxxxxxxxxxx'); process.exitCode=2"` }, { name: 'b', cmd: `node -e "console.log('b-broken'); process.exitCode=3"` }] });
  process.env.FAKE_WRITE = 'notes.txt';
  const r = await workers().runWorker({ task: 'write notes', cwd: s.project });
  assert.equal(r.ok, true);
  assert.deepEqual(r.meta.flags, ['CHECKS_FAILED']);
  const runs = s.claudeRuns();
  assert.equal(runs.length, 2, 'at most one repair turn');
  const tails = runs[1].prompt.split('Failing checks (the last lines of their output):')[1];
  assert.ok(tails.length < 4000 + 800, `the outputs are bounded (${tails.length})`);
  assert.match(tails, /b-broken/);
  assert.match(tails, /line 400 of/, 'the end of the output is kept');
  assert.equal(r.meta.checksRepair.fixed, false);
  assert.equal(r.meta.checksRepair.rerun.length, 2);
  assert.match(r.text, /2 still failing \(CHECKS_FAILED\)/);
});

test('post_checks_repair: off unless set; never for an isolated job; skipped at the handoff cap; the option is validated', async () => {
  const s = sandbox({ w1: ['ok', 'ok', 'ok', 'ok', 'ok'] });
  process.env.FAKE_WRITE = 'notes.txt';
  s.config({ post_checks: [{ name: 'fails', cmd: 'exit 1' }] });
  const off = await workers().runWorker({ task: 'x', cwd: s.project });
  assert.deepEqual(off.meta.flags, ['CHECKS_FAILED']);
  assert.equal(off.meta.checksRepair, undefined);
  assert.equal(s.claudeRuns().length, 1);

  s.config({ post_checks_repair: 1, post_checks: [{ name: 'fails', cmd: 'exit 1' }] });
  const iso = await workers().runWorker({ task: 'x', cwd: s.project, isolated: true });
  assert.deepEqual(iso.meta.flags, ['CHECKS_FAILED']);
  assert.equal(iso.meta.checksRepair, undefined, 'isolated: no repair turn');
  assert.equal(s.claudeRuns().length, 2);

  process.env.FAKE_CONTEXT = '190000';
  const full = await workers().runWorker({ task: 'x', cwd: s.project });
  delete process.env.FAKE_CONTEXT;
  assert.equal(full.meta.checksRepair.status, 'skipped');
  assert.match(full.meta.checksRepair.why, /handoff cap/);
  assert.equal(s.claudeRuns().length, 3, 'no turn sent past the cap');
  assert.match(full.text, /## Post-check repair\nNot sent: the session is at its handoff cap/);

  for (const bad of [2, 'yes', -1]) {
    s.config({ post_checks_repair: bad, post_checks: [{ name: 'fails', cmd: 'exit 1' }] });
    const r = await workers().runWorker({ task: 'x', cwd: s.project });
    assert.equal(r.code, 'bad_request');
    assert.match(r.text, /post_checks_repair must be 1/);
  }
});

test('post_checks_repair: a write-capable Codex job is repaired in its own session and sandbox', async () => {
  const s = sandbox({ cx1: ['build', 'ok'] }, [['lead', { desktop: true }], ['cx1', { provider: 'codex' }]]);
  const counter = path.join(s.root, 'state', 'n2');
  s.config({ post_checks_repair: 1, post_checks: [{ name: 'unit', cmd: flakyCheck(counter, 1) }] });
  const r = await workers().runWorker({ task: 'build it', cwd: s.project, agent: 'codex', scope: ['src'] });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(r.meta.flags, []);
  const ex = s.execs();
  assert.equal(ex.length, 2, ex.map((e) => e.behaviour).join(','));
  assert.match(ex[1].prompt, /BROKEN-LINE-42/);
  assert.ok(ex[1].args.includes('relay-write') || ex[1].args.some((a) => /workspace-write/.test(a)), 'the repair turn runs in the write sandbox');
  assert.equal(r.meta.checksRepair.fixed, true);
});

// ---- B: follow-ups wait for a first job that really ran ----

test('shouldRun: no follow-up after a job that never really ran', () => {
  sandbox();
  const fu = require(`${SRC}/core/followup`);
  const then = { task: 'x', on: 'always' };
  for (const out of [
    { ok: false, code: 'busy' }, { ok: false, code: 'workers_limited' }, { ok: false, code: 'no_workers' }, { ok: false, code: 'spawn_failed' },
    { ok: false, code: 'codex_sandbox_unsafe' }, { ok: false, code: 'failed', errCode: 'no_account' }, { ok: false, code: 'failed', neverRan: true },
  ]) {
    const r = fu.shouldRun(then, out);
    assert.equal(r.run, false, JSON.stringify(out));
    assert.match(r.why, /never really ran/);
  }
  assert.equal(fu.shouldRun(then, { ok: false, code: 'failed', neverRan: false }).run, true, 'a failure after it ran still gets its follow-up');
  assert.equal(fu.shouldRun(then, { ok: true, code: 'done' }).run, true);
});

test('relay_start with then: "No usable account" keeps the pair queued; the follow-up starts only after the first job really ran', async () => {
  const s = sandbox({ w1: ['auth', 'ok', 'ok'] });
  const signedOut = path.join(process.env.FAKE_STATE, 'signed-out');
  fs.writeFileSync(signedOut, 'w1'); // really signed out: its login status says so too, so the account gets marked
  process.env.RELAY_PARK_MINUTE_MS = '200'; // the retry comes 5 "minutes" later: 1 s
  const st = await toolCall('relay_start', { task: 'build', cwd: s.project, then: { task: 'Analyse it.' } });
  const id = jobId(st.text);
  const rec = await until(() => { const j = jobs().read(id); return j && j.notStarted ? j : null; }, T.ms(60000));
  assert.ok(rec, 'the record says it did not start');
  assert.equal(rec.state, 'queued');
  assert.match(rec.notStarted.why, /no_account/);
  assert.equal(rec.followUp, undefined, 'no follow-up yet');
  const poll = await toolCall('relay_poll', { job_ids: [id] });
  assert.match(poll.text, /not started yet \(no_account\)/);
  fs.unlinkSync(signedOut);
  s.store.update('w1', { needsLogin: false });
  const w = await toolCall('relay_wait', { job_ids: [id], timeout_sec: WAIT_SEC });
  assert.match(w.text, /All 1 job finished/, w.text);
  const done = jobs().read(id);
  assert.equal(done.state, 'done');
  const kid = jobs().read(done.followUp.id);
  assert.equal(kid.state, 'done');
  assert.equal(s.claudeRuns().length, 3, 'auth failure, the job, its follow-up');
  delete process.env.RELAY_PARK_MINUTE_MS;
});

test('relay_start with then: a retry while the only account still needs a login keeps the pair queued (the follow-up\'s re-check does not fail it)', async () => {
  const s = sandbox({ w1: ['auth', 'ok', 'ok'] });
  const signedOut = path.join(process.env.FAKE_STATE, 'signed-out');
  fs.writeFileSync(signedOut, 'w1'); // really signed out: its login status says so too, so the account gets marked
  process.env.RELAY_PARK_MINUTE_MS = '200'; // a retry every 5 "minutes": 1 s
  const id = jobId((await toolCall('relay_start', { task: 'build', cwd: s.project, then: { task: 'Analyse it.' } })).text);
  // the account stays signed out until the job has tried again at least once without it
  const rec = await until(() => { const j = jobs().read(id); return j && j.notStarted && j.notStarted.tries >= 2 ? j : (j && jobs().FINISHED.has(j.state) ? j : null); }, T.ms(60000));
  assert.equal(rec.state, 'queued', `still queued after a retry with no account: ${rec.state} ${rec.report || ''}`);
  assert.doesNotMatch(String(rec.lastLine || ''), /refused/);
  fs.unlinkSync(signedOut);
  s.store.update('w1', { needsLogin: false });
  const w = await toolCall('relay_wait', { job_ids: [id], timeout_sec: WAIT_SEC });
  assert.match(w.text, /All 1 job finished/, w.text);
  const done = jobs().read(id);
  assert.equal(done.state, 'done');
  assert.equal(jobs().read(done.followUp.id).state, 'done');
  assert.equal(s.claudeRuns().length, 3, 'auth failure, the job, its follow-up');
  delete process.env.RELAY_PARK_MINUTE_MS;
});

// ---- C: deadlines ----

test('cleanDeadline: minutes above 0 up to 7 days; on_deadline cancel or flag (default flag); refused by relay_start', async () => {
  const s = sandbox();
  const { cleanDeadline } = jobs();
  assert.deepEqual(cleanDeadline(30, ''), { deadlineMin: 30, onDeadline: 'flag' });
  assert.deepEqual(cleanDeadline('5', 'CANCEL'), { deadlineMin: 5, onDeadline: 'cancel' });
  assert.deepEqual(cleanDeadline(null, ''), { deadlineMin: null, onDeadline: '' });
  for (const [m, o] of [[0, ''], [-1, ''], [10081, ''], ['soon', ''], [5, 'stop'], [null, 'cancel']]) assert.ok(cleanDeadline(m, o).error, `${m} ${o}`);
  const r = await toolCall('relay_start', { task: 'x', cwd: s.project, deadline_min: 0 });
  assert.equal(r.isError, true);
  assert.match(r.text, /deadline_min must be/);
  const { TOOLS } = require(`${SRC}/tool-defs`);
  for (const n of ['relay_run', 'relay_start']) {
    const p = TOOLS.find((t) => t.name === n).inputSchema.properties;
    assert.deepEqual(p.on_deadline.enum, ['cancel', 'flag']);
    assert.equal(p.deadline_min.type, 'number');
  }
});

test('deadline_min with on_deadline "cancel": the job is cancelled at its deadline and "deadline passed" needs action', async () => {
  const s = sandbox({ w1: ['ok'] });
  process.env.FAKE_DELAY_MS = '8000';
  const st = await toolCall('relay_start', { task: 'slow', cwd: s.project, deadline_min: 0.02, on_deadline: 'cancel' });
  assert.match(st.text, /Deadline: .*Relay then cancels the job/);
  const id = jobId(st.text);
  const w = await toolCall('relay_wait', { job_ids: [id], timeout_sec: WAIT_SEC });
  delete process.env.FAKE_DELAY_MS;
  const rec = jobs().read(id);
  assert.equal(rec.state, 'cancelled');
  assert.ok(rec.deadlineCancelled);
  assert.match(rec.report, /DEADLINE PASSED/);
  assert.match(w.text, /Needs action: .*deadline passed/);
  assert.deepEqual(jobs().needsAction(rec), ['deadline passed']);
});

test('deadline_min with the default "flag": the job keeps running past it, is flagged, and relay_ack resolves it', async () => {
  const s = sandbox({ w1: ['ok'] });
  process.env.FAKE_DELAY_MS = '2500';
  const st = await toolCall('relay_start', { task: 'slow', cwd: s.project, deadline_min: 0.02 });
  assert.match(st.text, /flags the job \(it keeps running\)/);
  const id = jobId(st.text);
  const flagged = await until(() => { const j = jobs().read(id); return j && j.deadlinePassedAt && !jobs().FINISHED.has(j.state) ? j : null; });
  assert.ok(flagged, 'flagged while it still runs');
  assert.match((await toolCall('relay_poll', { job_ids: [id] })).text, /Needs action: .*deadline passed/);
  await toolCall('relay_wait', { job_ids: [id], timeout_sec: WAIT_SEC });
  delete process.env.FAKE_DELAY_MS;
  assert.equal(jobs().read(id).state, 'done', 'not stopped');
  assert.deepEqual(jobs().needsAction(jobs().read(id)), ['deadline passed']);
  const ack = await toolCall('relay_ack', { job_ids: [id], flags: ['deadline passed'], resolution: 'expected: long build' });
  assert.equal(ack.isError, false, ack.text);
  assert.deepEqual(jobs().needsAction(jobs().read(id)), []);
});

test('relay_run with deadline_min: flagged in its record; cancel stops it', async () => {
  const s = sandbox({ w1: ['ok', 'ok'] });
  process.env.FAKE_DELAY_MS = '2000';
  const r = await toolCall('relay_run', { task: 'slow', cwd: s.project, deadline_min: 0.01 });
  assert.match(r.text, /Needs action: .*deadline passed/);
  const c = await toolCall('relay_run', { task: 'slow', cwd: s.project, deadline_min: 0.01, on_deadline: 'cancel' });
  delete process.env.FAKE_DELAY_MS;
  assert.match(c.text, /CANCELLED|Cancelled/);
  assert.match(c.text, /deadline passed/);
  const fast = jobs().deadlinePassed({ deadlineAt: Date.now() + 60000, state: 'done', finishedAt: Date.now() });
  assert.equal(fast, false, 'finished before its deadline: nothing to do');
});

// ---- D / E: Codex "Takes code jobs" ----

test('takes code jobs: a Codex write job skips an account with code jobs off; read-only reviews still go there', async () => {
  const s = sandbox({ cx1: ['ok'], cx2: ['build'] }, [['lead', { desktop: true }], ['cx1', { provider: 'codex', acceptsWriteJobs: false }], ['cx2', { provider: 'codex' }]]);
  assert.equal(s.store.acceptsWriteJobs(s.store.get('cx1')), false);
  assert.equal(s.store.acceptsWriteJobs(s.store.get('cx2')), true, 'default on');
  const w = await workers().runWorker({ task: 'build', cwd: s.project, agent: 'codex', scope: ['src'], account: 'cx1' });
  assert.match(w.text, /waiting for cx1 — code jobs off/);
  const fallback = await workers().runWorker({ task: 'build', cwd: s.project, agent: 'codex', scope: ['src'], account: 'cx1', accountFallback: true });
  assert.equal(fallback.ok, true, fallback.text);
  assert.deepEqual(s.execs().map((x) => x.account), ['cx2']);
  s.store.setTakesJobs('cx2', false);
  const ro = await workers().runWorker({ task: 'review', cwd: s.project, agent: 'codex', readOnly: true });
  assert.equal(ro.ok, true, ro.text);
  assert.deepEqual(s.execs().map((x) => x.account), ['cx2', 'cx1'], 'a read-only review runs on the account with code jobs off');
  assert.throws(() => s.store.setTakesCodeJobs('lead', false), /Only Codex accounts/);
  assert.throws(() => s.store.setTakesCodeJobs('cx1', 'off'), /boolean/);
  assert.match(workers().statusText(), /cx1 \[codex worker[^\]]*\] code jobs off \(read-only Codex jobs only\) · ready/);
});

test('every Codex account with code jobs off: a write job queues with that reason, and starts once one is switched on', async () => {
  const s = sandbox({ cx2: ['build'] }, [['lead', { desktop: true }], ['cx1', { provider: 'codex', acceptsWriteJobs: false }], ['cx2', { provider: 'codex', acceptsWriteJobs: false }]]);
  const st = await toolCall('relay_start', { cwd: s.project, task: 'build', agent: 'codex', scope: ['src'] });
  assert.match(st.text, /Queued: every Codex account has code jobs switched off/);
  const id = jobId(st.text);
  try {
    const poll = await until(async () => { const p = await toolCall('relay_poll', { job_ids: [id] }); return /every Codex account has code jobs switched off/.test(p.text) && /WAITING FOR WORKER/.test(p.text) ? p : null; });
    assert.ok(poll, 'relay_poll says why it waits');
    assert.match((await toolCall('relay_status', {})).text, /every Codex account has code jobs switched off/);
    assert.equal(s.execs().length, 0);
  } finally {
    const r = spawnSync(process.execPath, [path.join(SRC, 'cli.js'), 'takes-code-jobs', 'cx2', 'on'], { env: process.env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /cx2 takes code jobs: on/);
  }
  await toolCall('relay_wait', { job_ids: [id], timeout_sec: WAIT_SEC });
  assert.equal(jobs().read(id).state, 'done');
  assert.deepEqual(s.execs().map((x) => x.account), ['cx2']);
  const bad = spawnSync(process.execPath, [path.join(SRC, 'cli.js'), 'takes-code-jobs', 'cx2', 'maybe'], { env: process.env, encoding: 'utf8' });
  assert.equal(bad.status, 1);
});

test('a Codex write job while every Codex account is at its quota: relay_start queues it and says when the first is back', async () => {
  const until0 = Math.floor(Date.now() / 1000) + 3 * 3600;
  const s = sandbox({}, [['lead', { desktop: true }], ['cx1', { provider: 'codex', blockedUntil: until0 }], ['cx2', { provider: 'codex', blockedUntil: until0 + 600 }]]);
  const st = await toolCall('relay_start', { cwd: s.project, task: 'build', agent: 'codex', scope: ['src'] });
  assert.equal(st.isError, false, st.text);
  const when = new Date(until0 * 1000).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  assert.ok(st.text.includes(`Queued: every Codex account that takes code jobs is at its usage limit (quota); the first is back at ${when}`), st.text);
  const id = jobId(st.text);
  let last = '';
  const poll = await until(async () => { const p = await toolCall('relay_poll', { job_ids: [id] }); last = p.text; return /at its usage limit; the first is back at/.test(p.text) ? p : null; });
  assert.ok(poll, `the running wait says so too: ${last}`);
  await toolCall('relay_cancel', { job_ids: [id] });
});

test('the panel: a "Takes code jobs" switch on Codex worker cards only, its API route validates', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'app.js'), 'utf8');
  const vm = require('vm');
  const ctx = { h: (tag, attrs, ...kids) => ({ tag, attrs, kids }), t: (key) => key, tierSeg: () => null, maxJobsCtl: () => null, icon: () => null, fmtTime: String };
  vm.runInNewContext(src.slice(src.indexOf('function switchBtn('), src.indexOf('\n}', src.indexOf('function switchBtn(')) + 2), ctx);
  vm.runInNewContext(src.slice(src.indexOf('function workerControls('), src.indexOf('function leaderSwitch(')), ctx);
  const codeSwitch = (a) => ctx.workerControls(a).kids.flatMap((k) => [k, ...(k?.kids || [])]).find((k) => k?.attrs?.['data-act'] === 'takes-code-jobs');
  const off = codeSwitch({ worker: true, name: 'cx1', provider: 'codex', acceptsJobs: true, acceptsWriteJobs: false });
  assert.equal(off.attrs.role, 'switch');
  assert.equal(off.attrs['aria-checked'], 'false');
  assert.equal(codeSwitch({ worker: true, name: 'cx2', provider: 'codex', acceptsJobs: true, acceptsWriteJobs: true }).attrs['aria-checked'], 'true');
  assert.equal(codeSwitch({ worker: true, name: 'w1', provider: 'claude', acceptsJobs: true }), undefined, 'not on Claude cards');
  assert.match(src, /worker_takes_code_jobs: '接写代码任务'/);
  assert.match(src, /'takes-code-jobs': guard\(async \(el\) => \{[\s\S]*?api\('\/api\/accounts\/takes-code-jobs'/);

  const s = sandbox({}, [['lead', { desktop: true }], ['w1'], ['cx1', { provider: 'codex' }]]);
  const { createServer } = require(`${SRC}/server`);
  const srv = await createServer({ shell: {} });
  const token = new URL(srv.url).searchParams.get('t');
  const api = async (p, body) => {
    const res = await fetch(`${srv.origin}${p}`, body === undefined ? { headers: { cookie: `relay=${token}` } } : { method: 'POST', headers: { cookie: `relay=${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, ...(await res.json()) };
  };
  try {
    assert.equal((await api('/api/accounts/takes-code-jobs', { name: 'cx1', on: false })).status, 200);
    assert.equal(s.store.get('cx1').acceptsWriteJobs, false);
    assert.equal((await api('/api/accounts/takes-code-jobs', { name: 'cx1', on: 'no' })).status, 400);
    assert.equal((await api('/api/accounts/takes-code-jobs', { name: 'w1', on: false })).status, 400, 'a Claude account has no such switch');
    const state = await api('/api/state');
    assert.equal(state.accounts.find((a) => a.name === 'cx1').acceptsWriteJobs, false);
  } finally {
    srv.close?.();
  }
});

test('relay_start follow-up waits for the named login while the parent account stays free', async () => {
  const email = 'reviewer@example.com';
  const limited = { email, blockedUntil: Math.floor(Date.now() / 1000) + 3600 };
  const s = sandbox({}, [['parent'], ['older', limited], ['current', limited]]);
  const start = await toolCall('relay_start', { cwd: s.project, task: 'prepare', account: 'parent',
    then: { task: 'review', account: email } });
  const parent = jobId(start.text);
  const child = await until(() => jobs().read(parent)?.followUp?.id);
  assert.ok(child);
  try {
    const waiting = await until(async () => {
      const poll = await toolCall('relay_poll', { job_ids: [child] });
      return /waiting for reviewer@example\.com — limited until/.test(poll.text);
    });
    assert.ok(waiting);
    assert.deepEqual(s.claudeRuns().map(r => r.account), ['parent']);
    // Only the first registration of a shared login takes new jobs: the second one coming back changes nothing.
    s.store.markLimited('current', 0, '');
    s.store.markLimited('older', 0, '');
    await toolCall('relay_wait', { job_ids: [child], timeout_sec: WAIT_SEC });
    assert.equal(jobs().read(child).state, 'done');
    assert.deepEqual(s.claudeRuns().map(r => r.account), ['parent', 'older']);
  } finally {
    if (!jobs().FINISHED.has(jobs().read(child).state)) await toolCall('relay_cancel', { job_ids: [child] });
  }
});
