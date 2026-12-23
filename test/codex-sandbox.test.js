'use strict';
process.env.RELAY_TEST = '1'; // refuse `codex login` / `logout` for any CODEX_HOME outside the temp folder (backends/codex.js loginGuard)
// A write-capable Codex job's sandbox for normal repository work: git data outside the job folder (a linked worktree),
// loopback-only networking by default, its own TMPDIR, system config files readable, and the preflight / session
// checks for all of it. The live tests run the real `codex sandbox` (no model call) for sealed and write jobs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const FAKE_CLAUDE = path.join(__dirname, 'fake-claude.js');
const FAKE_CODEX = path.join(__dirname, 'fake-codex.js');
const SRC = path.join(__dirname, '..', 'src');

function sandbox(plan = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-cxsb-test-')));
  Object.assign(process.env, {
    RELAY_HOME: path.join(root, 'home'), RELAY_HUB: path.join(root, 'hub'), FAKE_STATE: path.join(root, 'state'), FAKE_PLAN: JSON.stringify(plan),
    RELAY_CLAUDE_CMD: JSON.stringify([process.execPath, FAKE_CLAUDE]), RELAY_CODEX_CMD: JSON.stringify([process.execPath, FAKE_CODEX]), RELAY_TICK: '0.05', RELAY_SLACK: '0',
  });
  for (const k of ['RELAY_TAKEOVER', 'FAKE_CODEX_PREFLIGHT', 'FAKE_CODEX_WRITE', 'FAKE_CODEX_CMD']) delete process.env[k];
  for (const d of [process.env.FAKE_STATE, process.env.RELAY_HUB]) fs.mkdirSync(d, { recursive: true });
  const store = require(`${SRC}/core/store`);
  const cx = path.join(root, 'home', 'codex', 'cx1');
  fs.mkdirSync(cx, { recursive: true });
  store.save([{ ...store.newAccount('lead', path.join(root, 'home', 'accounts', 'lead'), 'lead@x.com'), desktop: true }, { ...store.newAccount('cx1', cx, ''), provider: 'codex', model: 'gpt-test' }]);
  store.saveSettings({ jobsPerWorker: 0 });
  const invocations = () => {
    const f = path.join(process.env.FAKE_STATE, 'invocations.jsonl');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  };
  return { root, store, invocations, execs: () => invocations().filter((i) => i.kind === 'exec'), checks: () => invocations().filter((i) => i.kind === 'sandbox') };
}
const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
// A repository with one commit and a linked worktree next to it: { main, wt, own, common } (real paths).
function worktree(root) {
  const main = path.join(root, 'main');
  fs.mkdirSync(path.join(main, 'src'), { recursive: true });
  fs.writeFileSync(path.join(main, 'src', 'a.js'), '1\n');
  git(main, 'init', '-q');
  git(main, 'add', '-A');
  git(main, 'commit', '-qm', 'first');
  const wt = path.join(root, 'wt');
  git(main, 'worktree', 'add', '-q', wt);
  const own = fs.realpathSync(path.join(main, '.git', 'worktrees', 'wt'));
  return { main, wt, own, common: fs.realpathSync(path.join(main, '.git')) };
}
const codexBackend = () => require(`${SRC}/core/backends`).getBackend('codex');
const perms = (args) => args.find((x) => x.startsWith('permissions='));
const entry = (p, access) => `${JSON.stringify(p)}=${JSON.stringify(access)}`;
const shellPolicy = (args) => args.filter(x => x.startsWith('shell_environment_policy.'));

// `codex sandbox` passes its own environment through. Verify the exact exec settings before using them in a probe.
function checkedSealedEnv(cwd, options = {}) {
  const args = codexBackend().buildArgs({ cwd, model: 'gpt-x', sealed: true, ...options });
  const dirs = process.platform === 'win32' ? ['C:\\Windows\\System32'] : ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  const env = {
    GIT_CONFIG_GLOBAL: '/dev/null',
    PATH: dirs.filter(p => fs.existsSync(p)).join(path.delimiter),
    LC_ALL: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8',
  };
  const settings = Object.entries(env).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(',');
  assert.deepEqual(shellPolicy(args), ['shell_environment_policy.inherit="none"', `shell_environment_policy.set={${settings}}`]);
  assert.ok(args.includes('allow_login_shell=false'));
  return env;
}

test('sealed start and resume use only fixed shell settings, even with hosted search', (t) => {
  const { root } = sandbox();
  const cwd = path.join(root, 'review');
  fs.mkdirSync(cwd);
  const saved = { PATH: process.env.PATH, LC_ALL: process.env.LC_ALL };
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  process.env.PATH = root + path.delimiter + saved.PATH;
  process.env.LC_ALL = 'C';
  for (const sessionId of [null, 'resume-me']) for (const web of [false, true]) {
    checkedSealedEnv(cwd, { web, sessionId });
  }
});

const paper = 'résumé\nend\n';
const readPaper = `cat paper.tex
[ "$(sed -n '1p' paper.tex)" = résumé ]
[ "$(head -n 1 paper.tex)" = résumé ]
[ "$(tail -n 1 paper.tex)" = end ]
[ "$(ls paper.tex)" = paper.tex ]
[ "$(find . -name paper.tex)" = ./paper.tex ]
[ "$(grep résumé paper.tex)" = résumé ]
[ "$(wc -l < paper.tex)" -eq 2 ]`;

test('the sealed shell environment can run the system read tools by name', { skip: process.platform === 'win32' && 'The POSIX system read tools are absent from the sealed Windows PATH' }, () => {
  const { root } = sandbox();
  fs.writeFileSync(path.join(root, 'paper.tex'), paper);
  const shell = process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh';
  const r = spawnSync(shell, ['-ec', readPaper], { cwd: root, env: checkedSealedEnv(root), encoding: 'utf8', timeout: 5000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, paper);
});

test('the profile: git dirs outside the job folder writable (hooks and config read-only), its own TMPDIR, system config readable, network modes', () => {
  const s = sandbox();
  const { wt, own, common } = worktree(s.root);
  const workers = require(`${SRC}/core/workers`);
  const codex = codexBackend();
  assert.deepEqual(workers.gitDirsOf(wt), [own, common], 'the worktree\'s own git dir and the common one');
  const tmp = workers.codexTmpFor({ cwd: wt, jobId: 'abc-1' });
  fs.mkdirSync(tmp, { recursive: true });
  const sb = workers.codexSandboxFor({ cwd: wt, writeOnly: [], config: null, tmp });
  assert.equal(sb.network, 'local', 'loopback only by default');
  const a = codex.buildArgs({ model: 'gpt-x', permissionMode: 'default', cwd: wt, sandbox: sb });
  const p = perms(a);
  for (const want of [entry(wt, 'write'), entry(own, 'write'), entry(common, 'write'), entry(tmp, 'write'), entry(path.join(own, 'hooks'), 'read'), entry(path.join(common, 'config'), 'read'), entry(path.join(common, 'hooks'), 'read'), entry(os.homedir(), 'deny')]) assert.ok(p.includes(want), `missing ${want}`);
  for (const sys of codex.systemReads()) assert.ok(p.includes(entry(sys, 'read')), `system read ${sys}`);
  assert.ok(codex.systemReads().includes('/private/etc') || process.platform !== 'darwin');
  assert.ok(p.endsWith(',network={enabled=true,domains={},allow_local_binding=true}}}'), 'loopback only');
  assert.deepEqual(a.slice(a.indexOf('--enable'), a.indexOf('--enable') + 2), ['--enable', 'network_proxy']);
  assert.deepEqual(shellPolicy(a), [`shell_environment_policy.set={GIT_CONFIG_GLOBAL="/dev/null",TMPDIR=${JSON.stringify(tmp)},PATH=${JSON.stringify(codex.sandboxPath())}}`]);
  // PATH without folders under home the sandbox cannot read (the readable program folders stay)
  const h = os.homedir();
  const systemBins = process.platform === 'win32' ? [path.join(process.env.SystemRoot, 'System32'), process.env.SystemRoot] : ['/usr/bin', '/bin'];
  assert.equal(codex.sandboxPath([path.join(h, '.bun', 'bin'), systemBins[0], path.join(h, 'x'), systemBins[1]].join(path.delimiter)), systemBins.join(path.delimiter));
  // off and on: no proxy, the plain network key
  const off = codex.buildArgs({ model: 'gpt-x', permissionMode: 'default', cwd: wt, sandbox: { ...sb, network: 'off' } });
  assert.ok(perms(off).endsWith(',network={enabled=false}}}') && !off.includes('network_proxy'));
  const on = codex.buildArgs({ model: 'gpt-x', permissionMode: 'default', cwd: wt, sandbox: { ...sb, network: true } });
  assert.ok(perms(on).endsWith(',network={enabled=true}}}') && !on.includes('network_proxy'));
  // only real git dirs and Relay's own temp folders: never home, a credential folder or any other folder
  const fake = { ...sb, gitDirs: [os.homedir(), path.join(os.homedir(), '.ssh'), path.join(s.root, 'not-git'), process.env.RELAY_HOME], tmp: path.join(s.root, 'mytmp') };
  const pf = perms(codex.buildArgs({ model: 'gpt-x', permissionMode: 'default', cwd: wt, sandbox: fake }));
  assert.equal((pf.match(/="write"/g) || []).length, 1, `only the job folder is writable: ${pf}`);
  // an isolated job: no git dirs (its git data is hidden)
  assert.deepEqual(workers.codexSandboxFor({ cwd: wt, config: null, isolated: true }).gitDirs, []);
  // the read-only profile reads the system files too, and still writes nothing
  const plan = codex.buildArgs({ model: 'gpt-x', permissionMode: 'plan', cwd: wt });
  assert.deepEqual(shellPolicy(plan), ['shell_environment_policy.set={GIT_CONFIG_GLOBAL="/dev/null"}']);
  const ro = perms(plan);
  assert.ok(ro.includes(entry('/private/etc', 'read')) || process.platform !== 'darwin');
  assert.ok(!ro.includes('"write"') && !ro.includes('network'));
});

test('oversized Codex permission tables fail closed on preflight, exec and resume', () => {
  const { root } = sandbox();
  const codex = codexBackend();
  const cwd = path.join(root, 'project');
  const paths = Array.from({ length: 3000 }, (_, i) => path.join(cwd, 'hidden-' + i));
  const tooBig = e => e.code === 'codex_profile_size' && /-c permissions.*filesystem entries.*bytes.*Refusing to drop/.test(e.message);
  assert.throws(() => codex.profileArgs(cwd, [], { write: [cwd], readOnly: paths }), tooBig);
  for (const sessionId of [null, 'resume-me']) {
    assert.throws(() => codex.buildArgs({ cwd, model: 'gpt-x', permissionMode: 'plan', hidePaths: paths, isolated: true, sessionId }), tooBig);
  }
});

test('the session check accepts writes in the git dirs and TMPDIR it gave, and loopback-only as an enabled network', () => {
  const s = sandbox();
  const { wt, own, common } = worktree(s.root);
  const codex = codexBackend();
  const acct = s.store.get('cx1');
  const day = path.join(acct.configDir, 'sessions', '2026', '11', '25');
  fs.mkdirSync(day, { recursive: true });
  const tmp = require(`${SRC}/core/workers`).codexTmpFor({ cwd: wt, jobId: 'j-2' });
  fs.mkdirSync(tmp, { recursive: true });
  const P = (p, access) => ({ path: { type: 'path', path: p }, access });
  const put = (sid, writes, net) => fs.writeFileSync(path.join(day, `rollout-2026-11-25T00-00-00-${sid}.jsonl`), `${JSON.stringify({ type: 'turn_context', payload: {
    active_permission_profile: { id: 'relay-write' }, file_system_sandbox_policy: { kind: 'restricted', entries: [P(os.homedir(), 'deny'), ...writes.map((w) => P(w, 'write'))] },
    permission_profile: { type: 'managed', network: net ? 'enabled' : 'restricted' }, sandbox_policy: { type: 'workspace-write', writable_roots: writes, network_access: net },
  } })}\n`);
  const sb = { write: [wt], gitDirs: [own, common], tmp, network: 'local' };
  put('ok', [wt, own, common, tmp], true);
  const v = codex.verifyRun(acct, 'ok', { sandbox: sb });
  assert.equal(v.status, 'ok', v.text);
  assert.match(v.text, /writable only inside 4 folders Relay gave, network loopback only \(outbound checked before the run\)/);
  put('other', [wt, path.join(s.root, 'main')], true);
  assert.match(codex.verifyRun(acct, 'other', { sandbox: sb }).text, /writable .*main/, 'the whole main repository is not one of them');
  assert.match(codex.verifyRun(acct, 'ok', { sandbox: { ...sb, network: 'off' } }).text, /network enabled/, 'off: an enabled network fails');
});

test('a resumed Codex thread keeps the old TMPDIR only in the earlier turn', async () => {
  const s = sandbox({ cx1: ['build', 'build'] });
  const { runWorker, codexTmpFor } = require(`${SRC}/core/workers`);
  const cwd = path.join(s.root, 'project');
  fs.mkdirSync(cwd);
  const job = { task: 'build', cwd, agent: 'codex', scope: ['.'], thread: 'build' };
  const first = await runWorker({ ...job, jobId: 'build-1' });
  assert.ok(first.ok, first.text);
  const oldTmp = codexTmpFor({ cwd, jobId: 'build-1' });
  assert.equal(fs.existsSync(oldTmp), false);
  const second = await runWorker({ ...job, jobId: 'build-2' });
  const tmp = codexTmpFor({ cwd, jobId: 'build-2' });
  const [start, resume] = s.execs();
  assert.equal(resume.resume, first.sessionId);
  assert.ok(perms(start.args).includes(entry(oldTmp, 'write')));
  assert.equal(perms(resume.args), perms(s.checks()[1].args));
  assert.ok(perms(resume.args).includes(entry(tmp, 'write')));
  assert.ok(resume.args.some((x) => x.includes(`TMPDIR=${JSON.stringify(tmp)}`)));
  assert.ok(!perms(resume.args).includes(oldTmp));
  assert.ok(second.ok, second.text);
  assert.equal(second.sandbox.status, 'ok');
  assert.equal(second.sandbox.turns, 2, 'both turns are in the same rollout');
  assert.match(second.sandbox.text, /on 1 turn\(s\)/);
});

test('a resume checks every new turn and rechecks a replaced rollout from the beginning', () => {
  const s = sandbox();
  const acct = s.store.get('cx1');
  const codex = codexBackend();
  const dir = path.join(acct.configDir, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-test-session.jsonl');
  const cwd = path.join(s.root, 'project');
  const turn = (root) => JSON.stringify({ type: 'turn_context', payload: {
    active_permission_profile: { id: 'relay-write' },
    file_system_sandbox_policy: { entries: [{ path: { type: 'path', path: os.homedir() }, access: 'deny' }] },
    sandbox_policy: { type: 'workspace-write', writable_roots: [root] },
  } }) + '\n';
  fs.writeFileSync(file, turn(cwd));
  const start = codex.rolloutStart(acct, 'session');
  const check = () => codex.verifyRun(acct, 'session', { start, sandbox: { write: [cwd] } });
  assert.equal(check().status, 'unverifiable', 'the previous turn cannot verify the new job');
  fs.appendFileSync(file, turn(s.root) + turn(cwd));
  assert.match(check().text, /turn 2: writable roots/, 'a clean last turn cannot hide an extra root');
  fs.writeFileSync(file, turn(s.root));
  assert.match(check().text, /turn 1: writable roots/, 'the old turn count no longer applies');
});

test('a resumed Codex turn still fails for an extra writable root, even the previous TMPDIR', async (t) => {
  const s = sandbox();
  const { runWorker, codexTmpFor } = require(`${SRC}/core/workers`);
  const cwd = path.join(s.root, 'project');
  fs.mkdirSync(cwd);
  const job = { task: 'work', cwd, agent: 'codex', scope: ['.'], thread: 'work' };
  const first = await runWorker({ ...job, jobId: 'work-1' });
  assert.ok(first.ok, first.text);
  t.after(() => { delete process.env.FAKE_CODEX_EXTRA_ROOT; });
  for (const [i, extra] of [process.env.FAKE_STATE, codexTmpFor({ cwd, jobId: 'work-1' })].entries()) {
    process.env.FAKE_CODEX_EXTRA_ROOT = extra;
    const result = await runWorker({ ...job, jobId: `work-${i + 2}` });
    assert.equal(s.execs().at(-1).resume, first.sessionId);
    assert.equal(result.code, 'guard_violation', result.text);
    assert.ok(result.text.includes(`turn ${i + 2}: writable ${extra}`), result.text);
    assert.ok(result.text.includes(`turn ${i + 2}: writable roots ${extra}`), result.text);
  }
});

test('a Codex job in a linked worktree: its git data writable, loopback only by default, TMPDIR emptied, the preflight checks outbound', async () => {
  const s = sandbox({ cx1: ['build', 'build'] });
  const { wt, own, common } = worktree(s.root);
  const { runWorker } = require(`${SRC}/core/workers`);
  const r = await runWorker({ task: 'build and commit', cwd: wt, agent: 'codex', scope: ['src'], jobId: 'wt-job-1' });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /writable \. and the repository's git data \(2 folders\), network loopback only/);
  const [check] = s.checks();
  const [run] = s.execs();
  assert.equal(perms(check.args), perms(run.args), 'the preflight used the run\'s profile');
  assert.ok(check.args.includes('network_proxy') && run.args.includes('network_proxy'));
  assert.equal(check.last, 'nonet', 'loopback only: the preflight checks that a direct connection out fails');
  for (const g of [own, common]) assert.ok(perms(run.args).includes(entry(g, 'write')), g);
  for (const want of ['The network is LOOPBACK ONLY', 'git add / commit work', '`rm -f` and `rm -rf`', '`rm -r` without -f', '$TMPDIR', '`ps`']) assert.ok(run.prompt.includes(want), `prompt lacks: ${want}`);
  const tmp = require(`${SRC}/core/workers`).codexTmpFor({ cwd: wt, jobId: 'wt-job-1' });
  assert.ok(run.args.some((x) => x.includes(`TMPDIR=${JSON.stringify(tmp)}`)));
  assert.equal(fs.existsSync(tmp), false, 'its TMPDIR is emptied after the run');
  assert.deepEqual(r.meta.codexSandbox.gitDirs, [own, common]);

  // network on: no outbound check; a check that finds the network open refuses the job
  const on = await runWorker({ task: 'build', cwd: wt, agent: 'codex', scope: ['src'], network: 'on' });
  assert.equal(on.ok, true, on.text);
  assert.equal(s.checks()[1].last, '', 'network on: nothing to check');
  process.env.FAKE_CODEX_PREFLIGHT = 'net';
  const leak = await runWorker({ task: 'build', cwd: wt, agent: 'codex', scope: ['src'] });
  assert.equal(leak.code, 'codex_sandbox_unsafe');
  assert.match(leak.text, /a direct connection to the internet worked/);
  delete process.env.FAKE_CODEX_PREFLIGHT;
});

test('network values: "local", "on" / true, "off" / false; anything else is refused; start says which', async () => {
  const s = sandbox();
  const workers = require(`${SRC}/core/workers`);
  assert.deepEqual(['local', 'LOOPBACK', true, 'true', 'on', false, 'false', 'off', null, '', 'x'].map(workers.cleanNetwork), ['local', 'local', true, true, true, 'off', 'off', 'off', null, null, undefined]);
  const project = path.join(s.root, 'p');
  fs.mkdirSync(project);
  const bad = await workers.runWorker({ task: 'x', cwd: project, agent: 'codex', scope: ['.'], network: 'sometimes' });
  assert.equal(bad.code, 'bad_request');
  assert.match(bad.text, /network must be "local"/);
  const claude = await workers.runWorker({ task: 'x', cwd: project, network: 'local' });
  assert.equal(claude.code, 'bad_request', 'only Codex jobs take a network');
  const jobs = require(`${SRC}/core/jobs`);
  assert.equal(jobs.workerRequest({ network: 'local' }).network, 'local');
  assert.equal(jobs.workerRequest({ network: 'false' }).network, false);
  assert.equal(jobs.workerRequest({}).network, undefined);
});

// The real Codex CLI, `codex sandbox` with exactly the profile Relay builds (no login, no model call).
const realCodex = (() => {
  if (process.platform !== 'darwin') return null;
  try { const p = execFileSync('/bin/sh', ['-c', 'command -v codex'], { encoding: 'utf8' }).trim(); return p || null; } catch { return null; }
})();
const noLiveSandbox = process.platform !== 'darwin' ? 'These live probes need the macOS Codex sandbox' : !realCodex && 'the Codex CLI is not installed';
test('live: the sealed Codex sandbox reads the paper but refuses outside files, home and shell networking', { skip: noLiveSandbox }, (t) => {
  const { root, store } = sandbox();
  const cwd = path.join(root, 'review');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'paper.tex'), paper);
  fs.writeFileSync(path.join(root, 'outside.tex'), 'outside');
  const fake = process.env.RELAY_CODEX_CMD;
  t.after(() => { process.env.RELAY_CODEX_CMD = fake; });
  process.env.RELAY_CODEX_CMD = realCodex;
  const codex = codexBackend();
  const probe = `${readPaper}
if cat ../outside.tex >/dev/null; then exit 10; fi
if ls "$1" >/dev/null; then exit 11; fi
if nc -nvz -G 2 127.0.0.1 1; then exit 12; fi`;
  const settings = Object.entries(checkedSealedEnv(cwd)).map(([k, v]) => `${k}=${v}`);
  const args = ['sandbox', ...codex.profileArgs(cwd, [], { sealed: true }), '-P', codex.PROFILE, '-C', cwd,
    '--', '/usr/bin/env', '-i', ...settings, '/bin/zsh', '-ec', probe, 'review', os.homedir()];
  const env = { ...process.env, CODEX_HOME: store.get('cx1').configDir };
  const r = spawnSync(realCodex, args, { cwd, env, encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, paper);
  // A missing file or a closed port wouldn't prove the sandbox blocked access.
  for (const tool of ['cat', 'ls', 'nc']) assert.match(r.stderr, new RegExp(`^${tool}:.*(Operation not permitted|Permission denied)`, 'm'));
});

const nodeReadable = realCodex && ['/usr/local/', '/opt/homebrew/', '/usr/bin/'].some((p) => process.execPath.startsWith(p));
test('live: the real codex sandbox with Relay\'s write profile: git commit in a linked worktree, loopback listener, no way out, rm -rf, OpenSSL', { skip: noLiveSandbox || (!nodeReadable ? `node (${process.execPath}) is not in a folder the sandbox reads` : false), timeout: 120000 }, () => {
  const s = sandbox();
  delete process.env.RELAY_CODEX_CMD; // the real CLI
  try {
    const { wt } = worktree(s.root);
    const workers = require(`${SRC}/core/workers`);
    const codex = codexBackend();
    const tmp = workers.codexTmpFor({ cwd: wt, jobId: 'live-1' });
    fs.mkdirSync(tmp, { recursive: true });
    const sb = workers.codexSandboxFor({ cwd: wt, writeOnly: [], config: null, tmp });
    fs.mkdirSync(path.join(wt, 'junk', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'junk', 'deep', 'f'), 'x');
    const script = path.join(wt, 'probe.js');
    fs.writeFileSync(script, `
const net = require('net');
const { execFileSync } = require('child_process');
const out = {};
const s = net.createServer((c) => c.end('hi'));
s.listen(0, '127.0.0.1', () => {
  const c = net.connect(s.address().port, '127.0.0.1');
  c.on('data', () => { out.loopback = 'ok'; s.close(); next(); });
  c.on('error', (e) => { out.loopback = e.code; next(); });
});
s.on('error', (e) => { out.loopback = 'listen ' + e.code; next(); });
function next() {
  const o = net.connect(443, '1.1.1.1');
  o.setTimeout(4000, () => { out.outbound = 'timeout'; o.destroy(); fin(); });
  o.on('connect', () => { out.outbound = 'CONNECTED'; o.destroy(); fin(); });
  o.on('error', (e) => { out.outbound = e.code; fin(); });
}
function fin() {
  try { execFileSync('rm', ['-rf', 'junk']); out.rm = 'ok'; } catch (e) { out.rm = String(e.message).slice(0, 80); }
  try {
    require('fs').writeFileSync('src/b.js', '2\\n');
    execFileSync('git', ['add', '-A'], { stdio: 'pipe' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'in the sandbox'], { stdio: 'pipe' });
    out.commit = 'ok';
  } catch (e) { out.commit = String((e.stderr || e.message)).slice(0, 200); }
  try { require('fs').writeFileSync(require('path').join(process.env.TMPDIR, 'x'), 'x'); out.tmp = 'ok'; } catch (e) { out.tmp = e.code; }
  try { require('fs').readFileSync(require('os').homedir() + '/.ssh/config'); out.home = 'READABLE'; } catch (e) { out.home = e.code; }
  console.log('RESULT ' + JSON.stringify(out));
  process.exit(0);
}
`);
    const args = ['sandbox', '--enable', 'network_proxy', ...codex.profileArgs(wt, [], sb), '-P', codex.WRITE_PROFILE, '-C', wt, '--', process.execPath, script];
    const home = fs.mkdtempSync(path.join(s.root, 'codex-home-'));
    // what a Codex run's commands get from shell_environment_policy.set (`codex sandbox` takes the environment as is)
    const env = { ...process.env, CODEX_HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', TMPDIR: tmp, PATH: codex.sandboxPath() };
    // Not the test runner's NODE_OPTIONS: under promote-dev.sh it preloads a guard script from the dev worktree, under
    // home, which the sandbox (rightly) cannot read, so node would exit before the probe ran.
    delete env.NODE_OPTIONS;
    const r = spawnSync(realCodex, args, { cwd: wt, env, encoding: 'utf8', timeout: 90000 });
    const line = String(r.stdout || '').split('\n').find((l) => l.startsWith('RESULT '));
    assert.ok(line, `no result: exit ${r.status}\n${r.stdout}\n${r.stderr}`);
    const res = JSON.parse(line.slice(7));
    assert.equal(res.loopback, 'ok', 'a loopback listener works');
    assert.notEqual(res.outbound, 'CONNECTED', 'nothing gets out');
    assert.equal(res.rm, 'ok', 'rm -rf inside the writable folder works in the sandbox');
    assert.equal(res.commit, 'ok', 'git commit in a linked worktree');
    assert.equal(res.tmp, 'ok', 'its TMPDIR is writable');
    assert.notEqual(res.home, 'READABLE', 'home stays unreadable');
    assert.equal(git(wt, 'log', '-1', '--format=%s'), 'in the sandbox');
  } finally {
    process.env.RELAY_CODEX_CMD = JSON.stringify([process.execPath, FAKE_CODEX]);
  }
});
