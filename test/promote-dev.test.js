const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { failures } = require('../scripts/promote-retries.cjs');
// A nested test run of its own: not inside this one (NODE_TEST_CONTEXT), and without the NODE_OPTIONS a promotion
// sets for the suite (its worker guard; a reporter there would be given twice).
const childEnv = () => { const env = { ...process.env }; delete env.NODE_TEST_CONTEXT; delete env.NODE_OPTIONS; return env; };

test('promote-dev passes the TAP reporter to npm test, never through NODE_OPTIONS (nested test runs inherit that)', () => {
  const script = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'promote-dev.sh'), 'utf8');
  assert.match(script, /npm test -- --test-reporter=tap \| tee/);
  assert.doesNotMatch(script, /NODE_OPTIONS=[^\n]*--test-reporter/);
});

test('promotion retries an exact TAP name and refuses persistent and unattributed failures', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'promotion test ')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10 }));
  fs.mkdirSync(path.join(root, 'test'));
  const file = 'test/example.test.js';
  const name = 'load # (a+b)?';
  fs.writeFileSync(path.join(root, file), `
    const test = require('node:test');
    const fs = require('node:fs');
    test(${JSON.stringify(name)}, () => {
      if (!fs.existsSync('pass')) throw Error('busy');
    });
    test('other', () => fs.appendFileSync('other-runs', '1'));
  `);
  const env = childEnv();
  const run = (...args) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', env });
  const suite = run('--test', '--test-reporter=tap', file);
  assert.equal(suite.status, 1);
  assert.deepEqual(failures(suite.stdout, root).map(f => [f.file, f.name]), [[file, name]]);
  assert.throws(() => failures(suite.stdout.replace('# fail 1', '# fail 2'), root));
  fs.writeFileSync(path.join(root, 'log'), suite.stdout);
  const retry = () => run(require.resolve('../scripts/promote-retries.cjs'), 'log', 'summary');
  const persistent = retry();
  assert.equal(persistent.status, 1);
  assert.match(persistent.stdout, /Retry 2\/2/);
  assert.match(persistent.stderr, /Failed alone/);
  fs.writeFileSync(path.join(root, 'pass'), '');
  const recovered = retry();
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(fs.readFileSync(path.join(root, 'summary'), 'utf8'), 'promoted after 1 load-only failures: ' + name + '\n');
  assert.equal(fs.readFileSync(path.join(root, 'other-runs'), 'utf8'), '1');
});

test('promotion isolates a named test when its after hook fails during cleanup', () => {
  const root = path.resolve(__dirname, '..');
  const file = 'test/leaders.test.js';
  const name = 'foreign jobs remain readable, require force for actions, and produce an audit record';
  const tap = `TAP version 13
not ok 173 - ${name}
  ---
  type: 'test'
  location: '${path.join(root, file)}:39:1'
  failureType: 'hookFailed'
  error: 'ENOTEMPTY: directory not empty, rmdir'
  code: 'ENOTEMPTY'
  ...
# fail 1
# cancelled 0
# duration_ms 27709.135
`;
  assert.deepEqual(failures(tap, root), [{ file, name, tapName: name, timeout: false }]);
  assert.throws(() => failures(tap.replace(/^  location: .*$/m, ''), root), /Cannot isolate/);
  assert.throws(() => failures(tap.replace(name, ''), root), /Cannot isolate/);
  assert.throws(() => failures(tap.replace(name, file), root), /Cannot isolate file failure/);
});

test('worker guard kills only dev-worktree runners of this promotion once its run folder is gone', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'promotion guard ')));
  const dev = path.join(root, 'dev'), live = path.join(root, 'live'), run = path.join(root, 'run');
  for (const d of [dev, live, run]) fs.mkdirSync(d);
  const body = 'setInterval(() => {}, 1000);';
  for (const d of [dev, live]) fs.writeFileSync(path.join(d, 'job-runner.js'), body);
  fs.writeFileSync(path.join(dev, 'other.js'), body);
  const guard = require.resolve('../scripts/promote-worker-guard.cjs');
  const env = { ...process.env, NODE_OPTIONS: `--require "${guard.split(path.sep).join('/')}"`, RELAY_PROMOTE_DEV: dev, RELAY_PROMOTE_RUN: run };
  delete env.NODE_TEST_CONTEXT;
  const { spawn } = require('node:child_process');
  const start = (file, cwd, e = env) => spawn(process.execPath, [file], { cwd, env: e, stdio: 'ignore' });
  const devRunner = start(path.join(dev, 'job-runner.js'), dev);
  const liveRunner = start(path.join(live, 'job-runner.js'), dev);          // live script, cwd in dev
  const devOther = start(path.join(dev, 'other.js'), dev);
  const noEnv = { ...env }; delete noEnv.RELAY_PROMOTE_RUN;
  const unrelated = start(path.join(dev, 'job-runner.js'), dev, noEnv);     // not started by this promotion
  const all = [devRunner, liveRunner, devOther, unrelated];
  t.after(async () => {
    // Windows holds each child's working directory open until the process exits.
    await Promise.all(all.map(c => {
      if (c.exitCode !== null || c.signalCode !== null) return;
      return new Promise(resolve => { c.once('exit', resolve); c.kill('SIGKILL'); });
    }));
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10 });
  });
  await new Promise(r => setTimeout(r, 700));
  assert.ok(all.every(c => c.exitCode === null && c.signalCode === null), 'all alive while the run folder exists');
  fs.rmdirSync(run);
  await new Promise(r => setTimeout(r, 1200));
  if (process.platform === 'win32') assert.equal(devRunner.exitCode, 1);
  else assert.equal(devRunner.signalCode, 'SIGKILL');
  assert.deepEqual([liveRunner, devOther, unrelated].map(c => c.exitCode ?? c.signalCode), [null, null, null]);
});

test('a timed-out test (reported as cancelled) is retryable; another cancellation is not', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'promotion timeout ')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10 }));
  fs.mkdirSync(path.join(root, 'test'));
  fs.writeFileSync(path.join(root, 'test/slow.test.js'), `require('node:test')('slow', { timeout: 50 }, () => new Promise(r => setTimeout(r, 500)));`);
  const env = childEnv();
  const suite = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'test/slow.test.js'], { cwd: root, encoding: 'utf8', env });
  assert.deepEqual(failures(suite.stdout, root).map(f => [f.name, f.timeout]), [['slow', true]]);
  assert.throws(() => failures(suite.stdout.replace('# cancelled 1', '# cancelled 2'), root));
});
