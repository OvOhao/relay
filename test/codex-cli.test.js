'use strict';
process.env.RELAY_TEST = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const store = require('../src/core/store');
const codex = require('../src/core/backends/codex');
const health = require('../src/core/health');

const win = process.platform === 'win32';
const calls = (file) => fs.existsSync(file + '.calls') ? fs.readFileSync(file + '.calls', 'utf8').trim().split(/\r?\n/) : [];

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-codex-cli-')));
  const keys = ['HOME', 'USERPROFILE', 'RELAY_HOME', 'RELAY_CODEX_CMD', 'PATH', 'PATHEXT'];
  const saved = keys.map((key) => [key, process.env[key]]);
  t.after(() => {
    for (const [key, value] of saved) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
    return fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10 });
  });
  const first = path.join(root, 'first');
  const second = path.join(root, 'second bin');
  Object.assign(process.env, { HOME: root, USERPROFILE: root, RELAY_HOME: path.join(root, '.relay'), PATH: [first, second].join(path.delimiter) });
  delete process.env.RELAY_CODEX_CMD;
  if (win) process.env.PATHEXT = '.EXE;.CMD';
  // Keep the machine's real system installations out of the search, even on a developer's Mac.
  const systemDirs = ['/opt/homebrew/bin', '/usr/local/bin'].map((d) => path.resolve(d));
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (p, ...args) => typeof p === 'string' && systemDirs.includes(path.dirname(p)) ? undefined : stat(p, ...args));
  return { root, first, second };
}

function install(dir, version, status = 0) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, win ? 'codex.cmd' : 'codex');
  const script = win
    ? `@echo off\r\n>>"%~f0.calls" echo %*\r\necho codex-cli ${version}\r\nexit /b ${status}\r\n`
    : `#!/bin/sh\necho "$*" >> "$0.calls"\necho 'codex-cli ${version}'\nexit ${status}\n`;
  fs.writeFileSync(file, script, { mode: 0o755 });
  return file;
}

test('newest Codex wins despite PATH order, with cached probes until an upgrade or uninstall', (t) => {
  const { first, second } = sandbox(t);
  const old = install(first, '0.45.0');
  const current = install(second, '0.177.3');
  assert.deepEqual(codex.codexCmd(), [current]);
  assert.equal(codex.codexInfo().version, '0.177.3');
  assert.deepEqual(codex.codexCmd(), [current]);
  for (const file of [old, current]) assert.deepEqual(calls(file), ['--version']);

  install(first, '1.45.0'); // same file and size, different mtime
  const later = new Date(Date.now() + 10000);
  fs.utimesSync(old, later, later);
  assert.deepEqual(codex.codexCmd(), [old]);
  assert.deepEqual(calls(old), ['--version', '--version']);
  fs.unlinkSync(old);
  assert.deepEqual(codex.codexCmd(), [current]);
});

test('unreadable versions rank last, with first-found fallback if every probe fails', (t) => {
  const { first, second } = sandbox(t);
  const bad = install(first, 'unknown');
  const good = install(second, '0.0.1');
  assert.deepEqual(codex.codexCmd(), [good]);
  assert.equal(codex.codexInfo().candidates[0].version, null);
  fs.unlinkSync(good);
  install(second, '9.9.9', 1);
  assert.deepEqual(codex.codexCmd(), [bad]);
  assert.equal(codex.codexInfo().version, null);
  process.env.PATH = [second, first].join(path.delimiter);
  assert.deepEqual(codex.codexCmd(), [good]);
});

test('SemVer compares prerelease numbers, prefers releases and ignores build metadata for ties', (t) => {
  const { first, second, root } = sandbox(t);
  install(first, '1.2.3-alpha.9');
  const newer = install(second, '1.2.3-alpha.10');
  assert.deepEqual(codex.codexCmd(), [newer]);
  const release = install(path.join(root, '.local', 'bin'), '1.2.3+build.1');
  assert.deepEqual(codex.codexCmd(), [release]);
  const same = install(path.join(root, 'other'), '1.2.3+build.2');
  process.env.PATH += path.delimiter + path.dirname(release) + path.delimiter + path.dirname(same);
  assert.deepEqual(codex.codexCmd(), [release]);
});

test('codexPath overrides discovery, fails closed for a bad path, and respects RELAY_CODEX_CMD', (t) => {
  const { first, second } = sandbox(t);
  const pin = install(first, '0.45.0');
  const latest = install(second, '0.177.3');
  store.saveSettings({ codexPath: pin });
  assert.deepEqual(codex.codexCmd(), [pin]);
  assert.deepEqual(calls(latest), []);
  const fails = () => assert.throws(() => codex.codexCmd(), (e) => /codexPath.*not executable/.test(e.message) && e.message.includes(pin));
  if (!win) {
    fs.chmodSync(pin, 0o644);
    fails();
  }
  fs.unlinkSync(pin);
  fails();
  assert.deepEqual(calls(latest), []);
  const hook = [process.execPath, path.join(__dirname, 'fake-codex.js')];
  process.env.RELAY_CODEX_CMD = JSON.stringify(hook);
  assert.deepEqual(codex.codexCmd(), hook);
  assert.equal(codex.codexInfo(), null);
});

test('a standalone install is probed once and keeps both the link and package folders readable', { skip: win }, (t) => {
  const { first, root } = sandbox(t);
  install(first, '0.45.0');
  const standalone = path.join(root, '.codex', 'packages', 'standalone');
  const real = install(path.join(standalone, 'current', 'bin'), '0.177.3');
  const mtime = new Date();
  fs.utimesSync(real, mtime, mtime);
  const local = path.join(root, '.local', 'bin');
  fs.mkdirSync(local, { recursive: true });
  const link = path.join(local, 'codex');
  fs.symlinkSync(real, link);
  assert.deepEqual(codex.codexCmd(), [link], 'also search ~/.local/bin outside PATH');
  process.env.PATH = [first, local, path.dirname(real)].join(path.delimiter);
  assert.equal(codex.codexInfo().candidates.length, 2);
  assert.deepEqual(codex.programPaths(), [local, standalone]);
  assert.deepEqual(calls(link), ['--version']);
  assert.deepEqual(calls(real), []);

  process.env.PATH = first;
  const next = install(path.join(standalone, 'next', 'bin'), '0.178.0');
  fs.utimesSync(next, mtime, mtime);
  fs.unlinkSync(link);
  fs.symlinkSync(next, link);
  assert.equal(codex.codexInfo().version, '0.178.0');
  assert.deepEqual(codex.codexCmd(), [link]);
});

test('relay_health names the selected Codex and warns only about distinct versions', async (t) => {
  const { first, second, root } = sandbox(t);
  const old = install(first, '0.45.0');
  const current = install(second, '0.177.3');
  const report = async () => (await health.run({ cwd: root })).text;
  const warning = (await report()).split('\n').find((s) => /WARNING.*multiple Codex versions/i.test(s));
  assert.ok(warning?.includes(`Relay uses Codex CLI ${current} (0.177.3)`), warning);
  assert.ok(warning.includes(`${old} (0.45.0)`));
  assert.ok((await health.run({ cwd: root, account: 'cx' })).text.includes(warning));

  store.save([store.newAccount('worker', path.join(root, 'worker'), 'worker@example.com')]);
  store.saveSettings({ codexPath: old });
  const pinned = await report();
  assert.match(pinned, /Worker health for/);
  assert.ok(pinned.includes(`Relay uses Codex CLI ${old} (0.45.0)`));
  assert.ok(pinned.includes(`${current} (0.177.3)`));
  fs.unlinkSync(current);
  install(second, '0.45.0');
  assert.doesNotMatch(await report(), /WARNING.*multiple Codex versions/i);
  fs.unlinkSync(old);
  assert.ok((await report()).includes(old), 'invalid codexPath is reported');
});
