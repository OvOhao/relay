'use strict';
process.env.RELAY_TEST = '1'; // refuse `codex login` / `logout` for any CODEX_HOME outside the temp folder (backends/codex.js loginGuard)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const store = require('../src/core/store');
const accounts = require('../src/core/codex-accounts');

test('Codex account login, recovery and model selection', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-account-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10 }));
  process.env.RELAY_HOME = dir;
  process.env.RELAY_CODEX_CMD = JSON.stringify([process.execPath, path.join(__dirname, 'fake-codex.js')]);
  const acct = { ...store.newAccount('worker', dir), provider: 'codex', needsLogin: true };
  store.upsert(acct);
  process.env.FAKE_CODEX_SIGNED_OUT = path.basename(dir);
  await accounts.recheck();
  delete process.env.FAKE_CODEX_SIGNED_OUT;
  await accounts.recheck();
  assert.equal(store.get('worker').needsLogin, true);
  process.env.FAKE_CODEX_TOKEN_REJECTED = path.basename(dir);
  assert.equal(await accounts.recheck(true), false);
  assert.equal(store.get('worker').needsLogin, true, 'a token the server rejects keeps the flag, though `login status` says logged in');
  delete process.env.FAKE_CODEX_TOKEN_REJECTED;
  assert.equal(await accounts.recheck(true), true);
  assert.equal(store.get('worker').needsLogin, false);

  const manager = accounts.loginManager();
  const events = () => fs.readFileSync(path.join(dir, 'events.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.event.startsWith('codex-login'));
  await assert.rejects(manager.start(acct), /needs a source/);
  await assert.rejects(manager.start(acct, { source: 'panel' }), (e) => e.code === 'already_signed_in' && /signs it out at once/.test(e.message));
  assert.equal(manager.state(acct), null, 'a refused sign-in never starts `codex login`');
  process.env.FAKE_LOGIN = 'fail';
  await (await manager.start(acct, { force: true, source: 'api' })).done;
  assert.deepEqual(manager.state(acct), { phase: 'failed', message: 'Callback failed' });
  process.env.FAKE_LOGIN = 'hang';
  const waiting = await manager.start(acct, { force: true, source: 'panel' });
  manager.cancel(acct, 'panel');
  await waiting.done;
  assert.equal(manager.state(acct).phase, 'cancelled');
  delete process.env.FAKE_LOGIN;
  store.markNeedsLogin('worker');
  await (await manager.start(acct, { device: true, source: 'panel' })).done;
  assert.equal(manager.state(acct).phase, 'signedIn', 'a flagged account signs in without --force');
  assert.equal(store.get('worker').needsLogin, false);
  assert.deepEqual(events().map((e) => [e.event, e.source, e.result || e.why || null]), [
    ['codex-login-refused', 'panel', 'already signed in'],
    ['codex-login-start', 'api', null], ['codex-login-finish', 'api', 'failed'],
    ['codex-login-start', 'panel', null], ['codex-login-cancel', 'panel', null],
    ['codex-login-start', 'panel', null], ['codex-login-finish', 'panel', 'signed in'],
  ]);
  assert.ok(events().every((e) => e.account === 'worker' && e.at));
  assert.deepEqual(await accounts.models(acct), ['model-a', 'model-b']);
  await accounts.saveModel(acct, 'model-b');
  assert.equal(store.get('worker').model, 'model-b');
  await assert.rejects(accounts.saveModel(acct, 'custom'), /Unknown model/);
  await accounts.saveModel(acct, 'custom', true);
  assert.equal(store.get('worker').model, 'custom');

  const run = (...args) => require('node:child_process').spawnSync(process.execPath,
    [path.join(__dirname, '../src/cli.js'), ...args], { encoding: 'utf8' });
  const saved = run('codex-model', 'worker', 'model-a');
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(store.get('worker').model, 'model-a');
  assert.equal(run('codex-model', 'worker', 'unlisted').status, 1);
  const refused = run('codex-login', 'worker', '--device-auth');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /already signed in[\s\S]*codex-login worker --device-auth --force/);
  const signed = run('codex-login', 'worker', '--device-auth', '--force');
  assert.equal(signed.status, 0, signed.stderr);
  assert.match(signed.stdout, /current login of this account is discarded now[\s\S]*signedIn/);
  assert.deepEqual(events().slice(-3).map((e) => [e.event, e.source]), [['codex-login-refused', 'cli'], ['codex-login-start', 'cli'], ['codex-login-finish', 'cli']]);
});

test('`codex login` / `logout` start only from a sign-in you asked for, and in tests only for a temp CODEX_HOME', () => {
  const cli = require('../src/core/backends/codex');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-guard-'));
  const realHome = path.join(os.homedir(), '.relay', 'codex', 'guard-test-never-created');
  const opts = (home, allowLogin) => ({ allowLogin, env: { CODEX_HOME: home } });
  assert.ok(process.env.NODE_TEST_CONTEXT || process.env.RELAY_TEST === '1', 'the test-run flag is set');
  for (const args of [['login'], ['login', '--device-auth'], ['logout']]) {
    assert.throws(() => cli.loginGuard(args, opts(tmpHome, false)), (e) => e.code === 'login_not_allowed', `${args} needs allowLogin`);
    assert.throws(() => cli.loginGuard(args, opts(realHome, true)), /during a test run/, `${args} is refused for a home outside the temp folder`);
    assert.throws(() => cli.spawn(args, opts(realHome, true)), /during a test run/, 'spawn refuses before starting anything');
    assert.doesNotThrow(() => cli.loginGuard(args, opts(tmpHome, true)));
  }
  assert.throws(() => cli.loginGuard(['login'], { allowLogin: true, env: {} }), /during a test run/, 'an unset CODEX_HOME is refused');
  for (const args of [['login', 'status'], ['login', '--help'], ['exec', '--json']]) assert.doesNotThrow(() => cli.loginGuard(args, opts(realHome, false)));
  assert.ok(!fs.existsSync(realHome));
  fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 10 });
});

test('every place that starts a Codex sign-in is the sign-in manager, called by the panel route or the CLI', () => {
  const src = path.join(__dirname, '..', 'src');
  const files = [];
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.js') && files.push(path.join(d, e.name))));
  walk(src);
  const spawnsLogin = files.filter((f) => /spawn\(\s*\[\s*'(login|logout)'/.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(spawnsLogin.map((f) => path.relative(src, f)), [path.join('core', 'codex-accounts.js')]);
  const starts = files.filter((f) => /codexLogin\.start\(|manager\.start\(/.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(src, f)).sort();
  assert.deepEqual(starts, ['cli.js', 'server.js']);
  const server = fs.readFileSync(path.join(src, 'server.js'), 'utf8');
  assert.equal((server.match(/codexLogin\.start\(/g) || []).length, 1, 'one route');
  assert.match(server, /'POST \/api\/accounts\/codex-login': async \(body\) => \{[\s\S]{0,600}codexLogin\.start\(/);
});

test('no test points at a real Relay or Codex home', () => {
  const bad = [['.relay', '/codex'].join(''), ["'.relay'", " 'codex'"].join(','), ["homedir()", " '.relay'"].join(','), ['~', '/.relay/'].join('')];
  for (const name of fs.readdirSync(__dirname).filter((n) => n.endsWith('.js'))) {
    if (name === path.basename(__filename)) continue;
    const text = fs.readFileSync(path.join(__dirname, name), 'utf8');
    for (const b of bad) assert.ok(!text.includes(b), `${name} mentions ${b}`);
  }
});

test('panel: a signed-in Codex account asks "sign in again?" before forcing a sign-in', async () => {
  const vm = require('node:vm');
  const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'app.js'), 'utf8');
  const from = src.indexOf('async function codexSignIn(');
  const calls = [];
  let answer = false;
  const asked = [];
  const ctx = {
    t: (k, x) => `${k}${x ? `:${x}` : ''}`, acctOf: (n) => ({ name: n, label: 'Pro' }),
    confirmSheet: async (title, body, ok, opts) => { asked.push([title, body, ok, opts.danger]); return answer; },
    api: async (p, body) => {
      calls.push(JSON.parse(JSON.stringify(body)));
      if (!body.force) throw Object.assign(new Error('already signed in'), { code: 'already_signed_in' });
      return { ok: true };
    },
  };
  vm.runInNewContext(`${src.slice(from, src.indexOf('\n}', from) + 2)}\nout = codexSignIn;`, ctx);
  assert.equal(await ctx.out('pro', true), null, 'answering no starts nothing');
  assert.deepEqual(asked, [['codex_resign_title', 'codex_resign_body:Pro', 'signin_again', true]]);
  assert.deepEqual(calls, [{ name: 'pro', deviceAuth: true, source: 'panel' }]);
  answer = true;
  assert.deepEqual({ ...(await ctx.out('pro', false)) }, { ok: true });
  assert.deepEqual(calls.slice(1), [{ name: 'pro', deviceAuth: false, source: 'panel' }, { name: 'pro', deviceAuth: false, source: 'panel', force: true }]);
  assert.match(src, /codex_resign_title: 'Already signed in — sign in again\?'/);
  assert.match(src, /codex_resign_title: '已经登录，要重新登录吗？'/);
});
