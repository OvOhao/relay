'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const store = require('../src/core/store');
const accounts = require('../src/core/codex-accounts');

test('Codex account login, recovery and model selection', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-account-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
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
  process.env.FAKE_LOGIN = 'fail';
  await manager.start(acct).done;
  assert.deepEqual(manager.state(acct), { phase: 'failed', message: 'Callback failed' });
  process.env.FAKE_LOGIN = 'hang';
  const waiting = manager.start(acct);
  manager.cancel(acct);
  await waiting.done;
  assert.equal(manager.state(acct).phase, 'cancelled');
  delete process.env.FAKE_LOGIN;
  store.markNeedsLogin('worker');
  await manager.start(acct, true).done;
  assert.equal(manager.state(acct).phase, 'signedIn');
  assert.equal(store.get('worker').needsLogin, false);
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
  const signed = run('codex-login', 'worker', '--device-auth');
  assert.equal(signed.status, 0, signed.stderr);
  assert.match(signed.stdout, /signedIn/);
});
