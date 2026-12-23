'use strict';
// Worker health checks: one tiny job per Claude worker and project runs the project's health_checks and reports
// allowed / refused / exit code; workspace trust is read from the account's .claude.json; jobs that name a refused
// command avoid that worker. Driven with the fake Claude CLI (FAKE_HEALTH says what each account refuses).
const test = require('node:test');
const assert = require('node:assert/strict');
const WAIT_SEC = require('./helpers/timing').sec(90); // relay_wait's ceiling: it returns as soon as the job is ready
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const FAKE_CLAUDE = path.join(__dirname, 'fake-claude.js');
const SRC = path.join(__dirname, '..', 'src');
const CHECKS = ['bin/researchctl status', 'python3 -c 1', 'ssh -o BatchMode=yes gpu-box true', 'latexmk -v'];

function sandbox({ names = ['w1', 'w2'], health = {}, trusted = names } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-health-test-')));
  Object.assign(process.env, {
    RELAY_HOME: path.join(root, 'home'), RELAY_HUB: path.join(root, 'hub'), FAKE_STATE: path.join(root, 'state'),
    FAKE_PLAN: '{}', RELAY_CLAUDE_CMD: JSON.stringify([process.execPath, FAKE_CLAUDE]), RELAY_TICK: '0.05', RELAY_SLACK: '0',
    FAKE_HEALTH: JSON.stringify(health), RELAY_HEALTH_RETRY_MS: '10',
  });
  for (const k of ['RELAY_TAKEOVER', 'FAKE_DELAY_MS', 'FAKE_REPORT', 'FAKE_TOOLS', 'FAKE_CONTEXT', 'FAKE_HEALTH_NOBLOCK', 'RELAY_HEALTH_EVERY_MS']) delete process.env[k];
  fs.mkdirSync(process.env.FAKE_STATE, { recursive: true });
  fs.mkdirSync(process.env.RELAY_HUB, { recursive: true });
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, '.relay'), { recursive: true });
  fs.writeFileSync(path.join(project, '.relay', 'project.json'), JSON.stringify({ health_checks: [CHECKS[0], { name: 'python', cmd: CHECKS[1] }, CHECKS[2], CHECKS[3]] }));
  const store = require(`${SRC}/core/store`);
  const accounts = [['lead', { desktop: true }], ...names.map((n) => [n])];
  store.save(accounts.map(([n, extra = {}]) => ({ ...store.newAccount(n, path.join(root, 'home', 'accounts', n), `${n}@x.com`), ...extra })));
  store.saveSettings({ jobsPerWorker: 0 });
  // each account's own Claude Code config, as Claude Code writes it (the trust flag per project folder)
  const setTrust = (n, ok, folder = project) => {
    const dir = path.join(root, 'home', 'accounts', n);
    fs.mkdirSync(dir, { recursive: true });
    const projects = Object.fromEntries([].concat(folder).map(p => [p, { allowedTools: [], hasTrustDialogAccepted: ok }]));
    fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: `${n}@x.com` }, projects }));
  };
  for (const n of names) setTrust(n, trusted.includes(n));
  const invocations = () => {
    const f = path.join(process.env.FAKE_STATE, 'invocations.jsonl');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  };
  return { root, project, store, invocations, setTrust };
}
const H = () => require(`${SRC}/core/health`);
const workers = () => require(`${SRC}/core/workers`);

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

test('command names, and parsing the strict JSON block: a refusal seen in the tool calls wins over what the worker claims', () => {
  const h = H();
  assert.equal(h.commandName('bin/researchctl status'), 'researchctl');
  assert.equal(h.commandName('ssh -o BatchMode=yes gpu-box true'), 'ssh');
  assert.equal(h.commandName('FOO=1 latexmk -v'), 'latexmk');
  assert.equal(h.commandName('python3 -c 1'), 'python3');
  const checks = h.checksOf({ healthChecks: CHECKS.map((c) => ({ name: c, cmd: c })) });
  const block = (results) => `ok\n\n\`\`\`relay-health\n${JSON.stringify({ results })}\n\`\`\``;
  const r = h.parseReport(block([
    { cmd: CHECKS[0], status: 'allowed', exit: 0 }, { cmd: CHECKS[1], status: 'allowed', exit: 0 },
    { cmd: CHECKS[2], status: 'allowed', exit: 255 }, { cmd: CHECKS[3], status: 'refused', exit: null },
  ]), checks);
  assert.equal(r.error, '');
  assert.deepEqual(r.results.map((x) => [x.name, x.status, x.exit]), [['researchctl', 'allowed', 0], ['python3', 'allowed', 0], ['ssh', 'allowed', 255], ['latexmk', 'refused', null]]);
  assert.deepEqual(h.problems({ results: r.results, trust: { trusted: true } }), ['1 refused (latexmk)', '1 failed (ssh exit 255)']);
  // the worker says "allowed", but the tool result was a permission refusal
  const lied = h.parseReport(block([{ cmd: CHECKS[0], status: 'allowed', exit: 0 }]), checks.slice(0, 1),
    [{ name: 'Bash', input: { command: CHECKS[0] }, error: true, errorText: 'Permission to use Bash has been denied.' }]);
  assert.equal(lied.results[0].status, 'refused');
  // no block at all: what the tool calls show, and the reason
  const none = h.parseReport('I ran them.', checks.slice(0, 2), [{ name: 'Bash', input: { command: CHECKS[0] } }]);
  assert.match(none.error, /no relay-health block/);
  assert.deepEqual(none.results.map((x) => x.status), ['allowed', 'not_run']);
  assert.match(h.parseReport('```relay-health\n{oops\n```', checks).error, /could not be read/);
});

test('workspace trust is read from the account\'s .claude.json (the folder or a parent), never changed', () => {
  const s = sandbox({ names: ['w1', 'w2', 'w3'], trusted: ['w1'] });
  const h = H();
  const acct = (n) => s.store.get(n);
  assert.equal(h.trustOf(acct('w1'), s.project).trusted, true);
  const no = h.trustOf(acct('w2'), s.project);
  assert.deepEqual([no.trusted, no.known], [false, true]);
  assert.match(no.fix, new RegExp(`projects\\["${s.project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\]\\.hasTrustDialogAccepted to true in .*w2.*\\.claude\\.json`));
  s.setTrust('w3', true, path.dirname(s.project)); // trusted for a parent folder: covers the project too
  assert.equal(h.trustOf(acct('w3'), s.project).trusted, true);
  fs.rmSync(path.join(acct('w3').configDir, '.claude.json'));
  assert.deepEqual([h.trustOf(acct('w3'), s.project).trusted, h.trustOf(acct('w3'), s.project).known], [false, false]);
  const before = fs.readFileSync(path.join(acct('w2').configDir, '.claude.json'), 'utf8');
  h.trustOf(acct('w2'), s.project);
  assert.equal(fs.readFileSync(path.join(acct('w2').configDir, '.claude.json'), 'utf8'), before);
});

test('relay_health: one haiku/low job per worker runs the listed commands; results, trust and exact fixes; relay_status shows them', async () => {
  const s = sandbox({ health: { w2: { [CHECKS[2]]: 'refused', [CHECKS[3]]: 'refused' } }, trusted: ['w1'] });
  const r = await toolCall('relay_health', { cwd: s.project });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Worker health for .*: 4 health_checks/);
  assert.match(r.text, /w1@x\.com: health: ok, checked \d\d:\d\d/);
  // w2 has not trusted the folder: its network check (ssh) is not run but reported as skipped, not as failed
  assert.match(r.text, /w2@x\.com: health: 1 refused \(latexmk\), 1 skipped \(untrusted: ssh\), untrusted, checked \d\d:\d\d/);
  assert.match(r.text, /SKIPPED ssh -o BatchMode=yes gpu-box true \(untrusted/);
  assert.match(r.text, /REFUSED latexmk -v\n {10}\| This command requires approval/, 'what the refused call printed');
  assert.match(r.text, /run mode: untrusted, not sandboxed, permission mode \w+/);
  assert.match(r.text, /ok {6}bin\/researchctl status \(exit 0\)/);
  assert.match(r.text, /Fix: add "Bash\(latexmk -v\)" to Relay's Settings › Allowed commands/);
  assert.match(r.text, /w2@x\.com: workspace not trusted .* Fix: set projects\[".*"\]\.hasTrustDialogAccepted to true/);
  assert.match(r.text, /Relay does not change trust or permissions itself/);
  const inv = s.invocations();
  assert.equal(inv.length, 2);
  for (const i of inv) {
    assert.equal(i.behaviour, 'health');
    assert.equal(i.model, 'haiku');
    assert.equal(i.effort, 'low');
    assert.equal(i.resume, null);
    for (const t of ['Edit', 'Write']) assert.ok(i.disallowedTools.includes(t), 'no file edits');
    assert.ok(i.disallowedTools.includes('Read(/' + require('../src/core/paths').claudePath(path.join(process.env.RELAY_HOME, 'projects', '**')) + ')'), 'no reading Relay\'s records');
    for (const c of CHECKS) assert.equal(i.prompt.includes(`. ${c}`), !(i.account === 'w2' && c === CHECKS[2]), 'every listed command is in the prompt, but no network check in an untrusted folder');
  }
  assert.deepEqual(inv.map((i) => i.account).sort(), ['w1', 'w2']);
  // stored under Relay's home, read by relay_status
  const saved = JSON.parse(fs.readFileSync(path.join(process.env.RELAY_HOME, 'health.json'), 'utf8'));
  assert.equal(Object.keys(saved).length, 2);
  const status = await toolCall('relay_status', { cwd: s.project });
  assert.match(status.text, /Worker health .*last 7 days.*:\n {2}- w1@x\.com: health: ok\n {2}- w2@x\.com: health: untrusted: project; latexmk refused: project/);
  assert.match(status.text, /cache write 0 · 2 calls in 2 runs \(2 health\)/);
  s.setTrust('w2', true);
  const mixed = H().recentSummaries('zh').get('w2');
  assert.equal(mixed.summary, '待复查：project；latexmk 被拒：project');
  assert.equal(mixed.hasProblems, true, 'a pending check does not hide a real refusal');
  // one account only
  await toolCall('relay_health', { cwd: s.project, account: 'w1@x.com' });
  assert.equal(s.invocations().length, 3);
  assert.equal(s.invocations()[2].account, 'w1');
  assert.match((await toolCall('relay_health', { cwd: s.project, account: 'nobody' })).text, /No signed-in Claude worker account "nobody"/);
  assert.equal((await toolCall('relay_health', { cwd: '' })).isError, true);
});

test('Claude git snapshots use project overrides for workers and health checks, global settings for /usage and auth', async t => {
  const s = sandbox({ names: ['w1'] });
  const acct = s.store.get('w1');
  const cwd = path.join(s.project, 'src');
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(s.project, '.git')); // inherit project.json from the git root
  const log = path.join(s.root, 'git-env.log');
  process.env.FAKE_GIT_ENV_LOG = log;
  t.after(() => { delete process.env.FAKE_GIT_ENV_LOG; });
  const parent = process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS;
  const check = async (projectFlag, globalFlag) => {
    fs.writeFileSync(log, '');
    const job = await workers().runWorker({ task: 'Inspect the project', cwd });
    assert.ok(job.ok, job.text);
    const health = await H().run({ cwd });
    assert.equal(health.records[0].error, '');
    const usage = await require('../src/core/usage').fetchUsage(acct);
    assert.ok(usage.data, usage.error);
    assert.ok((await require('../src/core/claude').authStatus(acct)).loggedIn);
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), [projectFlag, projectFlag, globalFlag, globalFlag]);
    assert.equal(process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS, parent);
    assert.equal(require('../src/core/backends/codex').env(acct).CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS, undefined);
  };

  assert.equal(s.store.loadSettings().workerGitSnapshot, false);
  await check('1', '1');
  s.store.saveSettings({ workerGitSnapshot: true });
  await check('unset', 'unset');
  s.store.saveSettings({ workerGitSnapshot: false });
  fs.writeFileSync(path.join(s.project, '.relay', 'project.json'), JSON.stringify({ health_checks: CHECKS, worker_git_snapshot: true }));
  await check('unset', '1');
});

test('at most every 6 hours per account and project unless asked; no relay-health block is a failed check', async () => {
  const s = sandbox();
  const h = H();
  await h.runDue({ cwds: [s.project] });
  assert.equal(s.invocations().length, 2);
  await h.runDue({ cwds: [s.project] });
  assert.equal(s.invocations().length, 2, 'fresh results are not checked again');
  await h.run({ cwd: s.project, force: true });
  assert.equal(s.invocations().length, 4, 'relay_health (on demand) always checks');
  process.env.RELAY_HEALTH_EVERY_MS = '1';
  process.env.FAKE_HEALTH_NOBLOCK = '1';
  await h.runDue({ cwds: [s.project] });
  assert.equal(s.invocations().length, 6, 'older than the interval: checked again');
  const rec = h.latest('w1', s.project);
  assert.equal(rec.error, '', 'the tool calls still show what ran');
  assert.deepEqual(rec.results.map((r) => r.status), ['allowed', 'allowed', 'allowed', 'allowed']);
});

test('the card and relay_status use live trust without changing a stored check or rerunning a trust-only check', async () => {
  const s = sandbox({ names: ['w1'], trusted: [] });
  const h = H();
  const acct = s.store.get('w1');
  await h.checkOne(acct, s.project, { healthChecks: [] });
  assert.equal(h.recentSummaries('zh').get('w1').summary, '未信任：project');
  s.setTrust('w1', true, s.root); // trusting a parent covers the project
  assert.equal(h.recentSummaries('zh').get('w1').summary, 'ok');
  assert.match(workers().statusText(s.project), /w1@x\.com: health: ok\n/);
  assert.equal(h.latest('w1', s.project).trust.trusted, false);
  assert.equal(h.isDue(acct, s.project), false);
});

test('a network check skipped for trust is pending until the tray rechecks that worker and project', async () => {
  const s = sandbox({ trusted: [] });
  const h = H();
  await h.runDue({ cwds: [s.project] });
  assert.deepEqual(h.recheckReady(), []);
  s.setTrust('w1', true);
  const view = h.recentSummaries('zh').get('w1');
  assert.equal(view.summary, '待复查：project');
  assert.equal(view.projects[0].status, '待复查');
  assert.equal(view.hasProblems, false);
  assert.equal(view.limited, false);
  assert.match(workers().statusText(), /w1@x\.com: health: pending re-check: project\n/);
  s.store.markLimited('w1', s.store.nowSec() + 3600, 'five_hour');
  assert.deepEqual(h.recheckReady(), [], 'wait for quota before retrying');
  s.store.markLimited('w1', 0, '');
  assert.equal(h.isDue(s.store.get('w2'), s.project), false);
  assert.equal(h.isDue(s.store.get('w1'), s.project), true);
  assert.deepEqual(h.recheckReady(), ['w1']);
  // an old record is due in the regular round; the early look-up leaves it out (a removed project is not picked forever)
  assert.deepEqual(h.recheckReady(Date.now() + 7 * 3600e3), []);
  const before = s.invocations().length;
  await h.runDue({ cwds: [s.project] });
  const runs = s.invocations().slice(before);
  assert.deepEqual(runs.map(i => i.account), ['w1']);
  assert.ok(runs[0].prompt.includes(CHECKS[2]));
  assert.deepEqual(h.recheckReady(), []);
  assert.equal(h.recentSummaries('zh').get('w1').summary, 'ok');
  s.setTrust('w1', false);
  assert.equal(h.recentSummaries('zh').get('w1').summary, '未信任：project', 'revoked trust is live too');
});

test('worker choice: a job naming a refused command avoids that worker; an untrusted one is avoided; with none healthy it runs with a warning', async () => {
  const s = sandbox({ health: { w1: { [CHECKS[2]]: 'refused' } } });
  await H().run({ cwd: s.project });
  // w1 is first in line (registry order, both used just now: make w2 the least recently used one)
  s.store.update('w1', { lastUsed: 0 });
  s.store.update('w2', { lastUsed: Date.now() / 1000 });
  const ssh = await workers().runWorker({ task: 'Run the ablation on gpu-box over ssh and collect the logs.', cwd: s.project });
  assert.equal(ssh.accountName, 'w2', 'w1 refused ssh at its last check');
  assert.match(ssh.text, /\[relay\] health: not on w1@x\.com \(refused ssh\)/);
  // a job that needs no refused command may use w1 (which account it then gets also depends on the usage readings
  // the first job's background refresh writes, so only the choice itself is checked)
  const cfg = require(`${SRC}/core/project`).loadConfig(s.project).config;
  const plainChoice = H().choose({ cwd: s.project, config: cfg, text: 'Tidy the README.', workers: s.store.load().filter((a) => !a.desktop) });
  assert.deepEqual([[...plainChoice.avoid], plainChoice.warning, plainChoice.needed], [[], '', []]);
  const plain = await workers().runWorker({ task: 'Tidy the README.', cwd: s.project });
  assert.doesNotMatch(plain.text, /health:|HEALTH WARNING/);

  // w2 untrusted: avoided for every job in this project
  s.setTrust('w2', false);
  await H().run({ cwd: s.project });
  s.store.update('w1', { lastUsed: Date.now() / 1000 });
  s.store.update('w2', { lastUsed: 0 });
  const t = await workers().runWorker({ task: 'Tidy the README again.', cwd: s.project });
  assert.equal(t.accountName, 'w1');
  assert.match(t.text, /not on w2@x\.com \(workspace untrusted\)/);

  // every worker refuses latexmk: the job still runs, with a warning in its header (also for relay_start / relay_poll)
  process.env.FAKE_HEALTH = JSON.stringify({ w1: { [CHECKS[3]]: 'refused' }, w2: { [CHECKS[3]]: 'refused' } });
  s.setTrust('w2', true);
  await H().run({ cwd: s.project });
  const tex = await workers().runWorker({ task: 'Build the paper with latexmk.', cwd: s.project });
  assert.equal(tex.ok, true);
  assert.match(tex.text, /\[relay\] HEALTH WARNING: every worker failed its last health check for this job: w1@x\.com refused latexmk; w2@x\.com refused latexmk\. It runs anyway/);
  assert.match(tex.text, /Bash\(latexmk -v\)/, 'with the fix');
  const started = await toolCall('relay_start', { task: 'Build the paper with latexmk.', cwd: s.project });
  assert.match(started.text, /HEALTH WARNING/);
  const id = started.text.match(/Started job ([a-z0-9-]+)/)[1];
  const done = await toolCall('relay_wait', { detail: 'full', job_ids: [id], timeout_sec: WAIT_SEC });
  assert.match(done.text, new RegExp(`## Job ${id} · DONE[^\\n]*\\n[^\\n]*\\nHEALTH WARNING`), done.text);
  // an account asked for explicitly is kept, with a warning
  process.env.FAKE_HEALTH = JSON.stringify({ w1: { [CHECKS[2]]: 'refused' } });
  await H().run({ cwd: s.project });
  const pinned = await workers().runWorker({ task: 'ssh into gpu-box', cwd: s.project, account: 'w1@x.com' });
  assert.equal(pinned.accountName, 'w1');
  assert.match(pinned.text, /HEALTH WARNING: the account asked for \(w1@x\.com\) failed its last health check/);
});

test('the tool result decides: "Exit code N" is a command that ran (even when it printed "Permission denied"), and its last lines are kept', () => {
  const h = H();
  const checks = h.checksOf({ healthChecks: [{ cmd: CHECKS[2] }, { cmd: CHECKS[3] }] });
  const r = h.parseReport('no block', checks, [
    { name: 'Bash', input: { command: CHECKS[2] }, done: true, error: true, errorText: 'Exit code 255\nuser@gpu-box: Permission denied (publickey).', output: 'Exit code 255\nuser@gpu-box: Permission denied (publickey).' },
    { name: 'Bash', input: { command: CHECKS[3] }, done: true, output: 'Latexmk, version 4.85' },
  ]);
  assert.deepEqual(r.results.map((x) => [x.name, x.status, x.exit]), [['ssh', 'allowed', 255], ['latexmk', 'allowed', 0]]);
  assert.match(r.results[0].output, /Permission denied \(publickey\)/);
  assert.equal(h.networkFailure(checks[0], r.results[0]), true, 'ssh exit 255 is worth a retry');
  assert.equal(h.networkFailure(checks[1], { status: 'allowed', exit: 1, output: 'Latexmk: missing file' }), false);
  assert.equal(h.networkFailure({ name: 'curl', cmd: 'curl -sf https://example.org' }, { status: 'allowed', exit: 7, output: 'curl: (7) Failed to connect: Connection refused' }), true);
  assert.equal(h.isNetworkCheck({ name: 'git', cmd: 'git ls-remote origin' }), true);
  assert.equal(h.isNetworkCheck({ name: 'git', cmd: 'git status' }), false);
});

test('history: every check is kept (the last 20 per account and project) with each command\'s exit code, last output lines and run mode', async () => {
  const s = sandbox({ names: ['w1'], health: { w1: { [CHECKS[3]]: 'allowed:3' } } });
  const h = H();
  await h.run({ cwd: s.project, account: 'w1' });
  const failed = h.latest('w1', s.project);
  const tex = failed.results.find((r) => r.name === 'latexmk');
  assert.deepEqual([tex.status, tex.exit, tex.retried], ['allowed', 3, undefined], 'not a network failure: no retry');
  assert.equal(tex.output.split('\n').length, 10, 'the last 10 lines');
  assert.match(tex.output, /line 14 of latexmk -v$/);
  assert.doesNotMatch(tex.output, /line 4 of/);
  assert.deepEqual(tex.mode, { trusted: true, sandboxed: false, permissionMode: failed.mode.permissionMode });
  assert.ok(failed.results.every((r) => r.mode && r.mode.trusted === true));
  // the next check passes: the latest record says ok, the failure and its output stay in the history
  process.env.FAKE_HEALTH = '{}';
  const r = await h.run({ cwd: s.project, account: 'w1' });
  assert.match(r.text, /w1@x\.com: health: ok/);
  assert.match(r.text, /earlier: \d\d:\d\d 1 failed \(latexmk exit 3\)/);
  assert.deepEqual(h.problems(h.latest('w1', s.project)), []);
  const hist = h.history('w1', s.project);
  assert.equal(hist.length, 2);
  assert.deepEqual(h.problems(hist[1]), ['1 failed (latexmk exit 3)']);
  assert.match(hist[1].results.find((x) => x.name === 'latexmk').output, /line 14 of latexmk -v/);
  const onDisk = JSON.parse(fs.readFileSync(h.historyFile(), 'utf8'));
  assert.equal(Object.values(onDisk)[0].length, 2);
  // capped at 20
  for (let i = 0; i < 20; i++) await h.checkOne(s.store.get('w1'), s.project, require(`${SRC}/core/project`).loadConfig(s.project).config);
  assert.equal(h.history('w1', s.project, 100).length, h.HISTORY_MAX);
  assert.equal(h.history('w1', s.project, 100).filter((x) => h.problems(x).length).length, 0, 'the oldest went first');
});

test('a network command that fails like a dropped connection is tried once more ~10 s later before it counts as failed', async () => {
  const s = sandbox({ names: ['w1', 'w2'], health: { w1: { [CHECKS[2]]: 'flaky:255' }, w2: { [CHECKS[2]]: 'allowed:255' } } });
  const h = H();
  const r = await h.run({ cwd: s.project });
  const inv = s.invocations();
  // one check job each, then one retry job each with only the ssh command
  assert.equal(inv.length, 4);
  const retries = inv.filter((i) => !i.prompt.includes(`. ${CHECKS[0]}`));
  assert.deepEqual(retries.map((i) => i.account).sort(), ['w1', 'w2']);
  for (const i of retries) assert.ok(i.prompt.includes(`1. ${CHECKS[2]}`));
  // w1: the second try worked; the first try's output is kept
  const ok = h.latest('w1', s.project).results.find((x) => x.name === 'ssh');
  assert.deepEqual([ok.status, ok.exit, ok.retried, ok.firstAttempt.exit], ['allowed', 0, true, 255]);
  assert.match(ok.firstAttempt.output, /Operation timed out/);
  assert.match(r.text, /w1@x\.com: health: ok/);
  assert.match(r.text, /ok {6}ssh -o BatchMode=yes gpu-box true \(exit 0\); first try exit 255, tried again/);
  // w2: failed twice, with what it printed
  assert.match(r.text, /w2@x\.com: health: 1 failed \(ssh exit 255 twice\)/);
  assert.equal(h.recentSummaries().get('w2').summary, 'ssh failed: project');
  assert.match(r.text, /FAILED {2}ssh -o BatchMode=yes gpu-box true \(exit 255\); first try exit 255[^\n]*\n {10}\| line 10 of ssh/);
  // an untrusted folder: the network check is skipped, not failed, and not retried
  s.setTrust('w2', false);
  const before = s.invocations().length;
  await h.run({ cwd: s.project, account: 'w2' });
  assert.equal(s.invocations().length, before + 1);
  assert.deepEqual(h.problems(h.latest('w2', s.project)), ['1 skipped (untrusted: ssh)', 'untrusted']);
  const st = await toolCall('relay_status', { cwd: s.project });
  assert.match(st.text, /w2@x\.com: health: untrusted: project\n/);
});

test('read-only jobs: the same permissions on the leader (taking jobs) as on any worker; the project\'s health_checks are allowed as written', async () => {
  const s = sandbox({ names: ['w1'] });
  s.setTrust('lead', true);
  s.store.update('lead', { takesJobs: true });
  const ro = async (account) => {
    const r = await workers().runWorker({ task: 'Look at the logs and report.', cwd: s.project, readOnly: true, account });
    assert.equal(r.ok, true, r.text);
    return s.invocations().filter((i) => i.behaviour !== 'health').pop();
  };
  const onLead = await ro('lead');
  const onW1 = await ro('w1');
  assert.deepEqual([onLead.account, onW1.account], ['lead', 'w1']);
  // every work run's settings carry Relay's turn-boundary stop hook, with a stop file of its own (backends/claude.js)
  const noStop = (st) => st && JSON.parse(JSON.stringify(st).replace(/relay-stop-[0-9]+-[0-9a-f]+/g, 'relay-stop'));
  for (const k of ['permissionMode', 'allowedTools', 'disallowedTools', 'settings', 'extra']) assert.deepEqual(k === 'settings' ? noStop(onLead[k]) : onLead[k], k === 'settings' ? noStop(onW1[k]) : onW1[k], `same ${k}`);
  assert.equal(onLead.permissionMode, 'default');
  for (const c of CHECKS) assert.ok(onLead.allowedTools.includes(`Bash(${c})`), `health check allowed: ${c}`);
  assert.match(onLead.prompt, /"default" permission mode, where nobody can approve a request/);
  // a job that may change files keeps Settings' own mode and rules: nothing added
  await workers().runWorker({ task: 'Tidy the README.', cwd: s.project, account: 'w1' });
  const rw = s.invocations().pop();
  assert.ok(!(rw.allowedTools || []).some((t) => CHECKS.some((c) => t === `Bash(${c})`)));
  assert.doesNotMatch(rw.prompt, /"default" permission mode/);
});

test('a check that could not run because the account was at its usage limit is no health problem; it runs again once the account is ready', async () => {
  const { project, store, invocations } = sandbox({ names: ['w1'] });
  const h = H();
  store.markLimited('w1', store.nowSec() + 3600, 'five_hour');
  await h.run({ cwd: project, force: true });
  const root = fs.realpathSync(project);
  const rec = h.latest('w1', root);
  assert.equal(invocations().length, 0, 'nothing ran: the account was limited');
  assert.ok(rec.limited && h.isLimitedRecord(rec), 'marked as a check the limit stopped');
  assert.deepEqual(h.problems(rec), [], 'not a health problem');
  assert.match(h.summary(rec), /not checked \(the account was at its usage limit at .*; checked again once it is ready\)/);
  assert.equal(h.isDue(store.get('w1'), root), false, 'not due while the account is still limited');
  assert.deepEqual(h.recheckReady(), []);
  // a record from before `limited` existed counts the same (its error says it)
  const legacy = { ...rec, limited: undefined };
  assert.equal(h.isLimitedRecord(legacy), true);
  assert.deepEqual(h.problems(legacy), []);

  // the limit is over: due at once (not after 6 hours), and the tray's look-up lists the account
  store.markLimited('w1', 0, '');
  assert.equal(h.isDue(store.get('w1'), root), true);
  assert.deepEqual(h.recheckReady(), ['w1']);
  await h.run({ cwd: project, force: false });
  assert.equal(invocations().length, 1, 'the check ran again without being forced');
  const again = h.latest('w1', root);
  assert.equal(h.isLimitedRecord(again), false);
  assert.deepEqual(h.problems(again), []);
  assert.deepEqual(h.recheckReady(), []);
});

test('panel and relay_status group the last week by project, even with a cwd and a newer scratch-folder check', async t => {
  const { store, project, root, setTrust } = sandbox({ names: ['w1', 'w2', 'w3', 'w4'] });
  store.saveSettings({ language: 'zh' });
  const now = Date.now();
  const records = {};
  function add(account, name, fields = {}) {
    const folder = path.join(root, name);
    records[account + '|' + folder] = { account, root: folder, at: now - 3600e3, trust: { trusted: true }, results: [], ...fields };
  }
  const trusted = ['project', 'project-a', 'project-b', 'project-c'];
  setTrust('w1', true, trusted.map(name => path.join(root, name)));
  for (const account of ['w2', 'w3', 'w4']) setTrust(account, true, root);
  for (const name of trusted) {
    add('w1', name);
    add('w2', name);
  }
  const untrusted = { trust: { known: true, trusted: false }, results: [{ name: 'ssh', status: 'skipped', reason: 'untrusted' }] };
  for (const name of ['project-d', 'project-e', 'project-f']) add('w1', name, { ...untrusted, at: now });
  add('w2', 'old', { ...untrusted, at: now - 8 * 86400e3 });
  const refused = { name: 'ssh', status: 'refused', exit: null };
  for (const name of ['project-a', 'project-b']) add('w3', name, { results: [refused, refused] });
  add('w4', 'project', { ...untrusted, limited: { at: now, until: null }, results: [refused, { name: 'make', status: 'not_run' }] });
  add('w4', 'legacy', { error: H().LIMITED_ERROR, results: [refused] });
  add('w4', 'ok');
  fs.writeFileSync(H().file(), JSON.stringify(records));
  const srv = await require('../src/server').createServer();
  t.after(() => srv.close());
  const headers = { cookie: 'relay=' + new URL(srv.url).searchParams.get('t') };
  const { accounts } = await (await fetch(srv.origin + '/api/state', { headers })).json();
  const view = name => accounts.find(a => a.name === name).health;
  assert.equal(view('w1').summary, '未信任 3 个项目（project-d、project-e、project-f）；其余 4 个正常');
  assert.equal(view('w1').projects.length, 7);
  assert.equal(view('w2').summary, 'ok');
  assert.equal(view('w2').projects.length, 4);
  assert.equal(view('w3').summary, 'ssh 被拒：project-a、project-b');
  assert.equal(view('w4').summary, '未检查（额度用完）：legacy、project；其余 1 个正常');
  assert.equal(view('w4').hasProblems, false);
  for (const text of [workers().statusText(), workers().statusText(project)]) {
    for (const a of accounts.filter(a => a.worker)) assert.ok(text.includes(a.label + ': health: ' + a.health.summary));
  }
  setTrust('w1', true, root);
  assert.equal(H().recentSummaries().get('w1').summary, '待复查 3 个项目（project-d、project-e、project-f）；其余 4 个正常');
});

test('the panel shows a real usage-limited check as not checked without listing any failed commands', async () => {
  const { project, store } = sandbox({ names: ['w1'] });
  store.markLimited('w1', store.nowSec() + 3600, 'five_hour');
  await H().run({ cwd: project, force: true });
  const { createServer } = require(`${SRC}/server`);
  const srv = await createServer({ shell: {} });
  try {
    const token = new URL(srv.url).searchParams.get('t');
    const state = await (await fetch(`${srv.origin}/api/state`, { headers: { cookie: `relay=${token}` } })).json();
    const w1 = state.accounts.find((a) => a.name === 'w1');
    assert.equal(w1.health.limited, true);
    assert.equal(w1.health.hasProblems, false);
    assert.equal(w1.health.summary, 'not checked (usage limit): project');
    assert.equal(w1.health.projects[0].status, 'not checked (usage limit)');
  } finally {
    srv.close?.();
  }
});
