'use strict';
process.env.RELAY_TEST = '1'; // refuse `codex login` / `logout` for any CODEX_HOME outside the temp folder (backends/codex.js loginGuard)
// The Codex-builds / Claude-analyses pipeline: write-capable Codex jobs (scope / write_paths, network), their
// follow-up job (then) with a compact input, and the providers' token usage in job records and relay_status.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const T = require('./helpers/timing');

const FAKE_CLAUDE = path.join(__dirname, 'fake-claude.js');
const FAKE_CODEX = path.join(__dirname, 'fake-codex.js');
const SRC = path.join(__dirname, '..', 'src');
const WAIT_SEC = T.sec(90);

function sandbox(plan, accounts = [['lead', { desktop: true }], ['w1'], ['cx1', { provider: 'codex' }]]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-pipeline-test-')));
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
  for (const k of ['RELAY_TAKEOVER', 'FAKE_DELAY_MS', 'FAKE_CODEX_PREFLIGHT', 'FAKE_CODEX_SIGNED_OUT', 'FAKE_CODEX_WRITE', 'FAKE_CODEX_CMD', 'FAKE_NO_USAGE']) delete process.env[k];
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
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  };
  return {
    store, root, project, invocations,
    execs: () => invocations().filter((i) => i.kind === 'exec'),
    checks: () => invocations().filter((i) => i.kind === 'sandbox'),
    claudeRuns: () => invocations().filter((i) => !i.kind),
  };
}
const codexBackend = () => require(`${SRC}/core/backends`).getBackend('codex');
const perms = (args) => args.find((x) => x.startsWith('permissions='));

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

test('write-capable codex command line: relay-write profile, writable folders, protected paths read, network off or on; read-only unchanged', () => {
  sandbox({}, []);
  const codex = codexBackend();
  const cwd = path.join(os.tmpdir(), 'job');
  const ro = codex.buildArgs({ model: 'gpt-x', permissionMode: 'plan', cwd, sandbox: { write: [cwd], network: true } });
  assert.ok(ro.includes('sandbox_mode="read-only"') && ro.includes('default_permissions="relay-review"'), 'a read-only run ignores any sandbox it is given');
  assert.ok(!perms(ro).includes('"write"') && !perms(ro).includes('network'), 'read-only profile: nothing writable, no network key (as before)');
  assert.throws(() => codex.buildArgs({ model: 'gpt-x', permissionMode: 'acceptEdits', cwd }), (e) => e.code === 'codex_read_only');

  const sb = { write: [path.join(cwd, 'src'), '/elsewhere'], readOnly: [path.join(cwd, 'src', 'vendor')], network: false };
  const w = codex.buildArgs({ model: 'gpt-x', permissionMode: 'acceptEdits', cwd, sandbox: sb });
  assert.ok(w.includes('sandbox_mode="workspace-write"'));
  assert.ok(w.includes('default_permissions="relay-write"'));
  const p = perms(w);
  assert.ok(p.startsWith('permissions={relay-write={filesystem={'));
  assert.ok(p.includes(`${JSON.stringify(os.homedir())}="deny"`), 'home denied');
  assert.ok(p.includes(`${JSON.stringify(cwd)}="read"`), 'the job folder itself only readable');
  assert.ok(p.includes(`${JSON.stringify(path.join(cwd, 'src'))}="write"`), 'its write folder writable');
  assert.ok(p.includes(`${JSON.stringify(path.join(cwd, 'src', 'vendor'))}="read"`), 'a protected path under it back to read');
  assert.ok(!p.includes('/elsewhere'), 'nothing outside the job folder is ever writable');
  assert.ok(p.endsWith(',network={enabled=false}}}'), 'network off unless asked for');
  assert.ok(!w.some((x) => /dangerously/.test(x)));
  const n = codex.buildArgs({ model: 'gpt-x', permissionMode: 'default', cwd, sandbox: { write: [cwd], network: true } });
  assert.ok(perms(n).includes(`${JSON.stringify(cwd)}="write"`) && perms(n).endsWith(',network={enabled=true}}}'));
  const r = codex.buildArgs({ sessionId: 's1', model: 'gpt-x', permissionMode: 'default', cwd, sandbox: { write: [cwd] } });
  assert.deepEqual(r.slice(0, 2), ['exec', 'resume']);
  assert.equal(perms(r), perms(codex.buildArgs({ model: 'gpt-x', permissionMode: 'default', cwd, sandbox: { write: [cwd] } })), 'the same profile on resume');
});

test('the session check of a write job: writable entries only inside its folders, the network as asked', () => {
  const s = sandbox({}, [['cx1', { provider: 'codex' }]]);
  const codex = codexBackend();
  const acct = s.store.get('cx1');
  const day = path.join(acct.configDir, 'sessions', '2026', '11', '25');
  fs.mkdirSync(day, { recursive: true });
  const P = (p, access) => ({ path: { type: 'path', path: p }, access });
  const src = path.join(s.project, 'src');
  const ctx = ({ prof = 'relay-write', writes = [src], net = false, mode = 'workspace-write' } = {}) => ({ type: 'turn_context', payload: {
    active_permission_profile: { id: prof }, file_system_sandbox_policy: { kind: 'restricted', entries: [P(os.homedir(), 'deny'), P(s.project, 'read'), ...writes.map((x) => P(x, 'write'))] },
    permission_profile: { type: 'managed', network: net ? 'enabled' : 'restricted' }, sandbox_policy: { type: mode, writable_roots: writes, network_access: net },
  } });
  const put = (sid, recs) => fs.writeFileSync(path.join(day, `rollout-2026-11-25T00-00-00-${sid}.jsonl`), recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const sb = { write: [src], network: false };
  put('ok-1', [ctx(), { type: 'turn_context', payload: { ...ctx({ prof: 'relay-review', writes: [], mode: 'read-only' }).payload } }]);
  const v = codex.verifyRun(acct, 'ok-1', { sandbox: sb });
  assert.equal(v.status, 'ok', v.text);
  assert.match(v.text, /relay-write.*writable only inside 1 folder.*network off/);
  put('out-1', [ctx({ writes: [src, path.join(s.root, 'elsewhere')] })]);
  assert.match(codex.verifyRun(acct, 'out-1', { sandbox: sb }).text, /writable .*elsewhere/);
  put('net-1', [ctx({ net: true })]);
  assert.equal(codex.verifyRun(acct, 'net-1', { sandbox: sb }).status, 'violation');
  assert.match(codex.verifyRun(acct, 'net-1', { sandbox: sb }).text, /network enabled/);
  assert.equal(codex.verifyRun(acct, 'net-1', { sandbox: { ...sb, network: true } }).status, 'ok', 'asked for: fine');
  assert.equal(codex.verifyRun(acct, 'ok-1').status, 'violation', 'the read-only check still refuses any writable entry');
});

test('a write-capable codex job (scope): writes inside, runs its tests, verified sandbox, commands with exit codes and tokens kept', async () => {
  const s = sandbox({ cx1: ['build'] });
  const { runWorker } = require(`${SRC}/core/workers`);
  const r = await runWorker({ task: 'add input validation and run npm test', cwd: s.project, agent: 'codex', scope: ['src'], thread: 'build' });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /Built by cx1/);
  assert.match(r.text, /Codex sandbox: writable \., network loopback only\. Session check: verified \(profile "relay-write".*network loopback only \(outbound checked before the run\)/);
  assert.match(r.text, /Preflight canary check: passed/);
  assert.match(r.text, /Tokens: 5\.7k tokens \(in 5\.0k, 3\.0k of them cached; out 700, 200 reasoning\)/);
  assert.ok(r.files.some((f) => /src\/feature\.js$/.test(f)), r.files.join(', '));
  const [check] = s.checks();
  const [run] = s.execs();
  assert.equal(perms(check.args), perms(run.args), 'the canary check used the write profile of the run');
  assert.ok(check.args.includes('relay-write'));
  assert.ok(run.args.includes('sandbox_mode="workspace-write"'));
  assert.ok(perms(run.args).includes(`${JSON.stringify(s.project)}="write"`), 'a scope job: the whole job folder writable (scope is a lock, not a rule)');
  assert.match(run.prompt, /Codex's sandbox: you can write only inside the current folder/);
  assert.match(run.prompt, /"What changed".*"Commands run".*"Outputs"/, 'told how to end its report');
  assert.deepEqual(r.meta.changes, [{ path: 'src/feature.js', kind: 'added' }]);
  assert.equal(r.meta.commandResults.length, 1);
  assert.deepEqual([r.meta.commandResults[0].command, r.meta.commandResults[0].exitCode], ["/bin/zsh -lc 'npm test'", 0]);
  assert.match(r.meta.commandResults[0].tail, /# pass 3/);
  assert.deepEqual(r.meta.tokens, { input: 5000, cacheWrite: 0, cached: 3000, output: 700, reasoning: 200, costUsd: 0, calls: 1 });
  assert.equal(r.sandbox.status, 'ok');
  const tokens = require(`${SRC}/core/tokens`);
  assert.equal(tokens.byProvider().codex.input, 5000, 'recorded for relay_status');
});

test('write_paths: only their folders writable; a change outside them (or in a protected path) is flagged as for a Claude job', async () => {
  const s = sandbox({ cx1: ['build', 'build'] });
  const { runWorker } = require(`${SRC}/core/workers`);
  process.env.FAKE_CODEX_WRITE = 'src/feature.js,outside.txt';
  const r = await runWorker({ task: 'build', cwd: s.project, agent: 'codex', writePaths: ['src/**'] });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'write_violation');
  assert.match(r.text, /WRITE_PATHS_VIOLATED: files changed outside write_paths \(src\/\*\*\): outside\.txt \(added\)/);
  const p = perms(s.execs()[0].args);
  assert.ok(p.includes(`${JSON.stringify(path.join(s.project, 'src'))}="write"`) && p.includes(`${JSON.stringify(s.project)}="read"`), 'only src writable in the sandbox');
  assert.ok(r.meta.commandResults && r.meta.tokens, 'what it ran and used is kept also when it fails');

  // a protected path under a scope job
  fs.rmSync(path.join(s.project, 'outside.txt'));
  fs.mkdirSync(path.join(s.project, '.relay'), { recursive: true });
  fs.mkdirSync(path.join(s.project, 'data'), { recursive: true });
  fs.writeFileSync(path.join(s.project, '.relay', 'project.json'), JSON.stringify({ protected_paths: ['data/**'] }));
  process.env.FAKE_CODEX_WRITE = 'src/other.js,data/x.csv';
  const q = await runWorker({ task: 'build', cwd: s.project, agent: 'codex', scope: ['src'] });
  assert.equal(q.code, 'protected_changed', q.text);
  assert.match(q.text, /PROTECTED PATH CHANGED.*data\/x\.csv/);
  assert.ok(perms(s.execs()[1].args).includes(`${JSON.stringify(path.join(s.project, 'data'))}="read"`), 'the protected folder is read-only in the sandbox');
});

test('network: true is passed to the sandbox; a session with the network on when it was not asked for fails the job', async () => {
  const s = sandbox({ cx1: ['build', 'badnet'] });
  const { runWorker } = require(`${SRC}/core/workers`);
  const r = await runWorker({ task: 'install and build', cwd: s.project, agent: 'codex', scope: ['src'], network: true });
  assert.equal(r.ok, true, r.text);
  assert.ok(perms(s.execs()[0].args).endsWith('network={enabled=true}}}'));
  assert.match(r.text, /network on \(asked for\)/);
  assert.match(s.execs()[0].prompt, /The network is ON/);
  const b = await runWorker({ task: 'build', cwd: s.project, agent: 'codex', scope: ['src'], network: false });
  assert.equal(b.code, 'guard_violation');
  assert.match(b.text, /network enabled/);
});

test('Settings\' Bash deny rules are checked on a Codex job\'s commands afterwards: DENIED_COMMAND', async () => {
  const s = sandbox({ cx1: ['build'] });
  s.store.saveSettings({ jobsPerWorker: 0, deniedTools: ['Bash(git push:*)'] });
  process.env.FAKE_CODEX_CMD = "/bin/zsh -lc 'git add -A && git push origin main'";
  const { runWorker } = require(`${SRC}/core/workers`);
  const r = await runWorker({ task: 'build', cwd: s.project, agent: 'codex', scope: ['src'] });
  assert.equal(r.ok, true, r.text);
  assert.ok(r.meta.flags.includes('DENIED_COMMAND'));
  assert.match(r.text, /DENIED_COMMAND: .*git push origin main.*Bash\(git push:\*\)/);
});

test('follow-up input: compact and structured, on success and on failure; then is checked up front', async () => {
  const s = sandbox({});
  const fu = require(`${SRC}/core/followup`);
  const rec = {
    flags: ['CHECKS_FAILED'], changes: [{ path: 'src/a.js', kind: 'changed' }, { path: 'src/b.js', kind: 'added' }], diffStat: ' src/a.js | 4 ++--\n 1 file changed',
    commandResults: [{ command: 'npm test', exitCode: 1, tail: 'not ok 2' }], relaySummary: { status: 'done', run_ids: ['r-1'], key_files: ['src/a.js'] },
    checks: [{ name: 'lint', ok: false, code: 2, tail: 'x.js: bad' }], tokens: { input: 10, cached: 0, output: 5, reasoning: 0, costUsd: 0, calls: 1 },
  };
  const ok = fu.buildInput({ id: 'j1', title: 'Build parser', provider: 'codex', out: { ok: true, report: 'I built it.\n```relay-summary\n{}\n```', text: '[relay] Codex worker cx1 finished.\nI built it.' }, rec });
  for (const want of ['## Input from the previous job', 'Job j1 "Build parser" · agent codex · DONE', 'Relay\'s flags: CHECKS_FAILED', 'I built it.', 'src/a.js | 4 ++--', '- src/b.js (added)', '`npm test` → exit 1', 'not ok 2', 'run ids: r-1', '- lint: FAILED (exit 2)', 'x.js: bad', 'Tokens it used']) assert.ok(ok.includes(want), `missing: ${want}\n${ok}`);
  const failures = Array.from({ length: 15 }, (_, i) => ({ command: `failed-check-${i}`, exitCode: 3, tail: 'x'.repeat(3000) }));
  const crowded = fu.buildInput({ rec: { flags: ['CHECKS_FAILED'], commandResults: failures } });
  assert.ok(crowded.length <= 20000);
  for (const c of failures) assert.ok(crowded.includes(c.command));
  assert.ok(crowded.includes('CHECKS_FAILED'));
  const checksCut = fu.buildInput({ out: { ok: true, report: 'r'.repeat(15000) }, rec: { flags: ['CHECKS_FAILED'], commandResults: failures, checks: [{ name: 'unit-tests', ok: false, code: 1, tail: 'z'.repeat(9000) }] } });
  assert.ok(checksCut.length <= 20000);
  assert.match(checksCut, /post check unit-tests: FAILED \(exit 1\)/);
  const bad = fu.buildInput({ id: 'j2', provider: 'codex', out: { ok: false, code: 'failed', text: 'Worker failed: the tests failed' }, rec: {} });
  assert.match(bad, /FAILED \(failed\)/);
  assert.match(bad, /How it ended[\s\S]*Worker failed: the tests failed/);
  const long = fu.buildInput({ out: { ok: true, report: `${'x'.repeat(30000)}\n\`\`\`relay-summary\n{"status":"done"}\n\`\`\`` }, rec: {} });
  assert.ok(long.length < 20000 && /relay-summary/.test(long), 'a long report keeps its head and its summary block');

  assert.deepEqual([fu.shouldRun({ on: 'always' }, { ok: false, code: 'failed' }).run, fu.shouldRun({ on: 'success' }, { ok: false, code: 'failed' }).run, fu.shouldRun({ on: 'always' }, { code: 'cancelled' }).run], [true, false, false]);
  assert.match(fu.cleanThen({ task: 'x', then: {} }).error, /unknown field "then"/);
  assert.match(fu.cleanThen({}).error, /then\.task is required/);
  assert.equal(fu.cleanThen({ task: 'x' }).then.read_only, true, 'an analyst is read-only by default');
  assert.equal(fu.cleanThen({ task: 'x', scope: ['docs'] }).then.read_only, false);
  const r = await toolCall('relay_start', { task: 'build', cwd: s.project, agent: 'codex', scope: ['src'], then: { task: 'analyse', agent: 'gemini' } });
  assert.equal(r.isError, true);
  assert.match(r.text, /then\.agent must be "claude" or "codex"/);
  for (const effort of [false, ['high'], 'turbo']) {
    const check = await fu.checkThen({ task: 'review', agent: 'codex', effort }, { cwd: s.project });
    assert.match(check.error, /effort must be one of/);
  }
  assert.equal(s.invocations().length, 0, 'nothing was started');
});

test('older clients can send boolean strings, and invalid string follow-ups retain their refusal', async () => {
  const s = sandbox({});
  const { workerRequest } = require(`${SRC}/core/jobs`);
  const { cleanThen } = require(`${SRC}/core/followup`);
  for (const value of ['true', 'false']) {
    assert.equal(cleanThen({ task: 'review', read_only: value }).then.read_only, value === 'true');
    const req = workerRequest({ read_only: value, isolated: value, overwrite: value, network: value });
    assert.deepEqual([req.readOnly, req.isolated, req.overwrite, req.network ?? false], Array(4).fill(value === 'true'));
  }
  const { booleanOption } = require(`${SRC}/core/jobs`);
  assert.deepEqual(['FALSE', ' false ', 'True', '', 'no', 0, 1, undefined].map(booleanOption), [false, false, true, false, true, false, true, false], 'any case and spaces; other values as before');
  for (const then of ['{', 'null', '[]', '"task"']) {
    const result = await toolCall('relay_start', { task: 'build', cwd: s.project, then });
    assert.equal(result.isError, true);
    assert.match(result.text, /then must be an object/);
  }
  assert.equal(s.invocations().length, 0);
});

test('codex builds, claude analyses: relay_wait on the codex job returns with the follow-up\'s report; the follow-up got the compact input', async () => {
  const s = sandbox({ cx1: ['build'], w1: ['ok'] });
  const st = await toolCall('relay_start', { task: 'Add input validation, run npm test.', cwd: s.project, agent: 'codex', scope: ['src'], title: 'Build validation', then: { agent: 'claude', task: 'Review the change and the test results.', effort: 'low' } });
  assert.equal(st.isError, false, st.text);
  assert.match(st.text, /Then: when it ends \(done or failed\), Relay starts a claude job/);
  const id = jobId(st.text);
  const w = await toolCall('relay_wait', { detail: 'full', job_ids: [id], timeout_sec: WAIT_SEC });
  assert.match(w.text, /All 1 job finished/, w.text);
  const jobs = require(`${SRC}/core/jobs`);
  const parent = jobs.read(id);
  assert.equal(parent.state, 'done');
  assert.ok(parent.followUp && parent.followUp.id, 'the follow-up is named in the first job\'s record');
  const kid = jobs.read(parent.followUp.id);
  assert.equal(kid.state, 'done');
  assert.equal(kid.parentId, id);
  assert.equal(kid.provider, 'claude');
  assert.match(w.text, new RegExp(`Follow-up: job ${kid.id} \\(agent claude\\) done`));
  assert.match(w.text, /Its full report: relay_poll/);
  assert.match(w.text, /\[relay\] worker w1@x\.com · model fake-model · effort low finished\.\nPicked up where/, 'the follow-up\'s full report');
  assert.ok(!/Built by cx1\.\n\nWhat changed/.test(w.text), 'the first job only in short');
  const [claudeRun] = s.claudeRuns();
  assert.equal(claudeRun.effort, 'low');
  assert.equal(claudeRun.permissionMode, 'default', 'the analyst is read-only by default');
  for (const want of ['Review the change and the test results.', '## Input from the previous job (built by Relay)', `Job ${id} "Build validation" · agent codex`, '- src/feature.js (added)', "`/bin/zsh -lc 'npm test'` → exit 0", '# pass 3', 'run ids: run-77', 'Built by cx1.']) {
    assert.ok(claudeRun.prompt.includes(want), `the follow-up's input lacks: ${want}`);
  }
  // relay_poll: tokens by provider, the follow-up line; relay_status: the 24-hour totals by provider
  const p = await toolCall('relay_poll', { detail: 'full', job_ids: [id, kid.id] });
  assert.match(p.text, /Tokens \(as codex reported them\): 5\.7k tokens/);
  assert.match(p.text, /Tokens \(as claude reported them\): 520 tokens \(in 500, 400 of them cached; out 20\) · \$0\.01/);
  assert.match(p.text, /follow-up of job/);
  const status = await toolCall('relay_status', {});
  assert.match(status.text, /Tokens, last 24 h by provider: claude 520 tokens .* in 1 run · codex 5\.7k tokens .* in 1 run\./);
});

test('a failed codex job still gets its follow-up, with the failure; then.on "success" skips it', async () => {
  const s = sandbox({ cx1: ['buildfail', 'buildfail'], w1: ['ok'] });
  const jobs = require(`${SRC}/core/jobs`);
  const st = await toolCall('relay_start', { task: 'build', cwd: s.project, agent: 'codex', scope: ['src'], then: { task: 'Diagnose why it failed.' } });
  const id = jobId(st.text);
  const w = await toolCall('relay_wait', { job_ids: [id], timeout_sec: WAIT_SEC });
  assert.match(w.text, /All 1 job finished/, w.text);
  assert.equal(jobs.read(id).state, 'failed');
  const kid = jobs.read(jobs.read(id).followUp.id);
  assert.equal(kid.state, 'done');
  const [claudeRun] = s.claudeRuns();
  for (const want of ['Diagnose why it failed.', 'agent codex', 'FAILED (failed)', 'the tests failed and I stopped', "`/bin/zsh -lc 'npm test'` → exit 1", 'not ok 2 rejects bad input', '- src/feature.js (added)']) {
    assert.ok(claudeRun.prompt.includes(want), `the follow-up's input lacks: ${want}`);
  }

  const st2 = await toolCall('relay_start', { task: 'build', cwd: s.project, agent: 'codex', scope: ['src'], then: { task: 'Analyse.', on: 'success' } });
  const id2 = jobId(st2.text);
  const w2 = await toolCall('relay_wait', { job_ids: [id2], timeout_sec: WAIT_SEC });
  assert.match(w2.text, /All 1 job finished/);
  assert.match(w2.text, /Follow-up: not started: the job did not succeed \(failed\) and then\.on is "success"/);
  assert.equal(jobs.read(id2).followUp.id, undefined);
  assert.equal(s.claudeRuns().length, 1, 'no second Claude run');
});

test('relay_run with then: the first job\'s result now, the follow-up in the background', async () => {
  const s = sandbox({ cx1: ['build'], w1: ['ok'] });
  const r = await toolCall('relay_run', { task: 'build', cwd: s.project, agent: 'codex', scope: ['src'], network: 'true', read_only: 'false', then: JSON.stringify({ task: 'Analyse the results.' }) });
  assert.equal(r.isError, false, r.text);
  const parentId = r.text.match(/## Job ([a-z0-9-]+) · DONE/)[1];
  assert.doesNotMatch(r.text, /Built by cx1/);
  const full = await toolCall('relay_poll', { detail: 'full', job_ids: [parentId] });
  assert.match(full.text, /Built by cx1/);
  assert.match(full.text, /network on \(asked for\)/);
  const kidId = r.text.match(/Follow-up \(then\): job ([a-z0-9-]+) \(agent claude\) started/)[1];
  const w = await toolCall('relay_wait', { detail: 'full', job_ids: [kidId], timeout_sec: WAIT_SEC });
  assert.match(w.text, /\[relay\] worker w1@x\.com · model fake-model finished/);
  assert.ok(s.claudeRuns()[0].prompt.includes(`Job ${parentId} "build" · agent codex`));
});

test('token usage parse: Claude\'s result event and Codex\'s turn.completed', () => {
  sandbox({}, []);
  const claude = require(`${SRC}/core/backends`).getBackend('claude');
  const items = claude.parseEvent({ type: 'result', is_error: false, usage: { input_tokens: 12, cache_creation_input_tokens: 300, cache_read_input_tokens: 9000, output_tokens: 450 }, num_turns: 4, total_cost_usd: 0.1234 }, { name: 'w1' });
  assert.deepEqual(items.find((i) => i.kind === 'usage').tokens, { input: 9312, cacheWrite: 300, cached: 9000, output: 450, reasoning: 0, costUsd: 0.1234, calls: 4 });
  assert.equal(claude.parseEvent({ type: 'result', is_error: false }, { name: 'w1' }).filter((i) => i.kind === 'usage').length, 0, 'no usage, no item');
  const tokens = require(`${SRC}/core/tokens`);
  assert.deepEqual(tokens.fromCodex({ input_tokens: 100, cached_input_tokens: 40, output_tokens: 7 }), { input: 100, cacheWrite: 0, cached: 40, output: 7, reasoning: 0, costUsd: 0, calls: 1 });
  const sum = tokens.add(tokens.fromCodex({ input_tokens: 100, output_tokens: 7 }), tokens.fromCodex({ input_tokens: 50, output_tokens: 3 }));
  assert.deepEqual([sum.input, sum.output, sum.calls], [150, 10, 2]);
  assert.equal(tokens.statusLine(), 'Tokens, last 24 h by provider: none recorded yet.');
  tokens.record({ provider: 'codex', tokens: sum });
  tokens.record({ provider: 'codex', tokens: sum, at: Date.now() - 2 * 86400e3 }); // older than 24 h
  assert.match(tokens.statusLine(), /codex 160 tokens \(in 150; out 10\) .*cache write 0 · 2 calls in 1 run\./);
});

test('a Codex job waits while all accounts are paused and runs on the one enabled', async () => {
  const s = sandbox({ cx2: ['build'] }, ['cx1', 'cx2'].map(n => [n, { provider: 'codex', acceptsJobs: false }]));
  const start = await toolCall('relay_start', { cwd: s.project, task: 'build', agent: 'codex', scope: ['src'] });
  const id = jobId(start.text);
  try {
    let poll;
    const deadline = Date.now() + 20000;
    do {
      poll = await toolCall('relay_poll', { job_ids: [id] });
      if (poll.text.includes('every Codex account is paused')) break;
      await new Promise(resolve => setTimeout(resolve, 200));
    } while (Date.now() < deadline);
    assert.match(poll.text, /every Codex account is paused/);
    assert.match((await toolCall('relay_status', {})).text, /every Codex account is paused/);
    assert.equal(s.execs().length, 0);
  } finally {
    s.store.setTakesJobs('cx2', true);
  }
  await toolCall('relay_wait', { job_ids: [id], timeout_sec: WAIT_SEC });
  assert.equal(require(`${SRC}/core/jobs`).read(id).state, 'done');
  assert.deepEqual(s.execs().map(x => x.account), ['cx2']);
});

test('a Codex wake uses a fresh session and the parked report on another account', async () => {
  const s = sandbox({ cx2: ['ok'] }, [['cx1', { provider: 'codex', acceptsJobs: false }], ['cx2', { provider: 'codex' }]]);
  s.store.setAccountEffort('cx2', 'xhigh');
  const wake = { account: 'cx1', provider: 'codex', sessionId: 'previous', report: 'Parked build output', jobId: 'build', wokeAt: Date.now() };
  const out = await require(`${SRC}/core/workers`).runWorker({ cwd: s.project, task: 'check build', agent: 'codex', readOnly: true, wake });
  assert.ok(out.ok, out.text);
  assert.equal(out.meta.wakeTiming.sessionMode, 'fresh');
  assert.deepEqual(s.execs().map(x => x.account), ['cx2']);
  assert.equal(s.execs()[0].effort, '"xhigh"');
  assert.match(s.execs()[0].prompt, /Parked build output/);
});

test('a read-only wake with an explicit Codex-only effort waits for Codex', async () => {
  const s = sandbox({ cx1: ['ok'] });
  const jobs = require('../src/core/jobs');
  const memory = require('../src/core/memory');
  const id = jobs.newId();
  const request = jobs.workerRequest({ cwd: s.project, task: 'Check', agent: 'codex', read_only: true, effort: 'ultra' });
  s.store.update('cx1', { blockedUntil: s.store.nowSec() + 7200 });
  fs.mkdirSync(jobs.dir(), { recursive: true });
  fs.writeFileSync(jobs.jobFile(id), JSON.stringify({
    id, request, state: 'parked', cwd: s.project, account: 'cx1', provider: 'codex', sessionId: 'previous',
    createdAt: Date.now(), parkedAt: Date.now(), wakeAt: Date.now(), report: 'Waiting',
  }));
  assert.ok(jobs.wakeNow([id])[0].ok);
  try {
    await T.until(() => jobs.FINISHED.has(jobs.read(id).state) || memory.listRuns().some(r => r.jobId === id && r.waitingUntil));
    assert.equal(jobs.read(id).state, 'queued', jobs.read(id).report);
    s.store.update('cx1', { blockedUntil: 0 });
    await T.until(() => jobs.FINISHED.has(jobs.read(id).state));
    assert.equal(jobs.read(id).state, 'done', jobs.read(id).report);
    assert.equal(s.execs()[0].effort, '"ultra"');
  } finally {
    if (!jobs.FINISHED.has(jobs.read(id).state)) await jobs.cancel({ job_ids: [id] });
  }
});

test('a Codex follow-up uses its target account’s default effort', async () => {
  const s = sandbox({ w1: ['ok'], cx1: ['ok'] });
  s.store.setAccountEffort('cx1', 'xhigh');
  const st = await toolCall('relay_start', { cwd: s.project, task: 'Plan', effort: 'low',
    then: { agent: 'codex', task: 'Review', account: 'cx1' } });
  assert.equal(st.isError, false, st.text);
  const wait = await toolCall('relay_wait', { job_ids: [jobId(st.text)], timeout_sec: WAIT_SEC });
  assert.match(wait.text, /model gpt-test · effort xhigh/, wait.text);
  assert.equal(s.execs()[0].effort, '"xhigh"');
});

test('two follow-ups keep the original goal and root wait reaches the final worker', async () => {
  const s = sandbox({ w1: ['ok', 'ok'], cx1: ['ok'] });
  s.store.setAccountEffort('w1', 'high');
  s.store.setAccountEffort('cx1', 'xhigh');
  const st = await toolCall('relay_start', { cwd: s.project, task: 'Original request', read_only: true, effort: 'low',
    steps: [{ agent: 'codex', task: 'Review' }, { agent: 'claude', task: 'Conclude' }] });
  assert.equal(st.isError, false, st.text);
  const id = jobId(st.text);
  const w = await toolCall('relay_wait', { job_ids: [id], timeout_sec: WAIT_SEC });
  const jobs = require('../src/core/jobs');
  const second = jobs.read(jobs.read(id).followUp.id);
  const last = jobs.read(second.followUp.id);
  assert.equal(last.state, 'done', w.text);
  assert.equal(second.request.effort, '', 'a default stays out of the request');
  assert.equal(second.effort, 'xhigh');
  assert.equal(s.execs()[0].effort, '"xhigh"');
  assert.deepEqual(s.claudeRuns().map(i => i.effort), ['low', 'high']);
  assert.match(last.request.task, /Original goal: Original request/);
  assert.ok(w.text.includes(second.id) && w.text.includes(last.id));
});

test('dialogue alternates roles, bounds context, and recognizes consecutive agreement', () => {
  const { compile, recordTurn } = require('../src/core/workflows');
  const dialogue = { participants: [{ agent: 'claude', role: 'proposer' }, { agent: 'codex', role: 'critic' }], rounds: 6, task: 'Review plan' };
  const plan = compile({ dialogue });
  assert.equal(plan.remaining.length, 10);
  assert.deepEqual([plan.args.agent, plan.args.then.agent, plan.remaining[0].agent], ['claude', 'codex', 'claude']);
  const one = recordTurn(plan.dialogue, { ok: true, report: 'SUMMARY: ' + 'a'.repeat(10000) + '\nAGREE' });
  assert.equal(one.stop, false);
  assert.equal(one.input.length, 8000);
  assert.equal(one.next.summary.length, 2000);
  const two = recordTurn(one.next, { ok: true, report: 'SUMMARY: ship\nAGREE' });
  assert.equal(two.stop, true);
  assert.equal(two.result.rounds, 1);
  assert.throws(() => compile({ dialogue: { ...dialogue, rounds: 7 } }));
});

test('dialogue with two fake providers ends after consecutive agreements', async () => {
  const s = sandbox({ w1: ['ok'], cx1: ['agree'] });
  process.env.FAKE_REPORT = 'SUMMARY: Adopt the plan.\nAGREE';
  try {
    const st = await toolCall('relay_start', { cwd: s.project, dialogue: { task: 'Evaluate the plan', rounds: 6,
      participants: [{ agent: 'claude', role: 'proposer' }, { agent: 'codex', role: 'critic' }] } });
    assert.equal(st.isError, false, st.text);
    const id = jobId(st.text);
    const wait = await toolCall('relay_wait', { job_ids: [id], timeout_sec: WAIT_SEC });
    assert.match(wait.text, /"rounds": 1/, wait.text);
    assert.equal(s.execs().length, 1);
    assert.equal(s.claudeRuns().length, 1);
  } finally { delete process.env.FAKE_REPORT; }
});

test('root cancellation reaches a queued third job and prevents a fourth', async () => {
  const s = sandbox({ w1: ['ok', 'ok'] }, [['lead', { desktop: true }], ['w1'], ['cx1', { provider: 'codex', acceptsJobs: false }]]);
  const jobs = require('../src/core/jobs');
  const start = await toolCall('relay_start', { cwd: s.project, task: 'Draft', read_only: true,
    steps: [{ task: 'Review' }, { agent: 'codex', task: 'Fix', scope: ['src'] }, { task: 'Verify' }] });
  const id = jobId(start.text);
  let queued;
  try {
    const deadline = Date.now() + WAIT_SEC * 1000;
    while (!queued && Date.now() < deadline) {
      const second = jobs.read(id)?.followUp?.id;
      queued = second && jobs.read(second)?.followUp?.id;
      if (!queued) await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert.ok(queued, 'third job queued');
  } finally {
    await toolCall('relay_cancel', { job_ids: [id] });
  }
  await toolCall('relay_wait', { job_ids: [id], timeout_sec: WAIT_SEC });
  assert.equal(jobs.read(queued).state, 'cancelled');
  assert.ok(!jobs.read(queued).followUp?.id);
  assert.equal(s.execs().length, 0);
});

test('a failed pipeline step only starts the next worker on always', async () => {
  for (const on of ['success', 'always']) {
    const s = sandbox({ cx1: ['buildfail'], w1: ['ok', 'ok'] });
    const start = await toolCall('relay_start', { cwd: s.project, task: 'Prepare a parser change.', read_only: true,
      steps: [{ agent: 'codex', task: 'Implement', scope: ['src'] }, { agent: 'claude', task: 'Diagnose', on }] });
    const id = jobId(start.text);
    await toolCall('relay_wait', { job_ids: [id], timeout_sec: WAIT_SEC });
    const jobs = require('../src/core/jobs');
    const failed = jobs.read(jobs.read(id).followUp.id);
    assert.equal(failed.state, 'failed');
    if (on === 'success') {
      assert.ok(!failed.followUp.id);
    } else {
      const last = jobs.read(failed.followUp.id);
      assert.equal(last.state, 'done');
      assert.match(last.request.task, /exit 1/);
      assert.match(last.request.task, /Original goal: Prepare a parser change/);
    }
  }
});

test('rounds mode completes its budget even when both fake participants agree', async () => {
  const s = sandbox({ w1: ['ok', 'ok'], cx1: ['agree', 'agree'] });
  s.store.setAccountEffort('cx1', 'xhigh');
  process.env.FAKE_REPORT = 'SUMMARY: Adopt the plan.\nAGREE';
  try {
    const st = await toolCall('relay_start', { cwd: s.project, dialogue: { task: 'Evaluate the plan', rounds: 2, stop_when: 'rounds',
      participants: [{ agent: 'claude', role: 'proposer' }, { agent: 'codex', role: 'critic' }] } });
    const id = jobId(st.text);
    const wait = await toolCall('relay_wait', { job_ids: [id], timeout_sec: WAIT_SEC });
    assert.match(wait.text, /"rounds": 2/, wait.text);
    assert.deepEqual(s.execs().map(i => i.effort), ['"xhigh"', '"xhigh"']);
    assert.deepEqual(s.claudeRuns().map(i => i.effort), [null, null]);
  } finally { delete process.env.FAKE_REPORT; }
});
