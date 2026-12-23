'use strict';
// The macOS port: where the desktop app keeps its Claude Code, open-at-login, PATH for apps opened from Finder,
// the sh hook's raw headers, signing out (Keychain) before a login folder is deleted, and stopping a whole run.
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('./helpers/timing');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const SRC = path.join(__dirname, '..', 'src');
const FAKE = path.join(__dirname, 'fake-claude.js');
const posix = process.platform !== 'win32';

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-mac-'));
  Object.assign(process.env, {
    RELAY_HOME: path.join(root, 'home'),
    RELAY_HUB: path.join(root, 'hub'),
    FAKE_STATE: path.join(root, 'state'),
    FAKE_PLAN: '{}',
    RELAY_CLAUDE_CMD: JSON.stringify([process.execPath, FAKE]),
  });
  fs.mkdirSync(process.env.FAKE_STATE, { recursive: true });
  fs.mkdirSync(process.env.RELAY_HUB, { recursive: true });
  return root;
}

test('the desktop app\'s Claude Code is found inside its macOS app bundle, newest version first', { skip: !posix && 'Windows does not use macOS application bundles' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-bundle-'));
  const make = (v, build, rel) => {
    const p = path.join(root, v, build, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '');
    return p;
  };
  make('2.1.9', 'aaa', path.join('claude.app', 'Contents', 'MacOS', 'claude'));
  const newest = make('2.1.295', '9d6405864fdc', path.join('claude.app', 'Contents', 'MacOS', 'claude'));
  make('2.1.100', 'bbb', 'claude'); // the plain layout still counts
  process.env.RELAY_BUNDLED_DIR = root;
  try {
    const { bundledClaudes } = require(`${SRC}/core/claude`);
    const found = bundledClaudes();
    assert.deepEqual(found.map((f) => f.version), ['2.1.295', '2.1.100', '2.1.9']);
    assert.equal(found[0].path, newest);
  } finally {
    delete process.env.RELAY_BUNDLED_DIR;
  }
});

test('open at login is a LaunchAgent that starts Relay hidden, packaged or from source', { skip: !posix && 'LaunchAgents are unavailable on Windows' }, () => {
  const root = sandbox();
  process.env.RELAY_LAUNCH_AGENTS_DIR = path.join(root, 'LaunchAgents');
  try {
    const p = require(`${SRC}/core/platform`);
    const packaged = p.agentPlist({ packaged: true, execPath: '/Applications/Relay.app/Contents/MacOS/Relay' });
    assert.match(packaged, /<string>\/usr\/bin\/open<\/string>\s*<string>-g<\/string>\s*<string>-a<\/string>\s*<string>\/Applications\/Relay\.app<\/string>\s*<string>--args<\/string>\s*<string>--hidden<\/string>/);
    assert.match(packaged, /<key>Label<\/key>\s*<string>dev\.relay\.app<\/string>/);
    assert.match(packaged, /<key>RunAtLoad<\/key>\s*<true\/>/);

    const fromSource = p.agentPlist({ packaged: false, execPath: '/x/Electron.app/Contents/MacOS/Electron', appPath: '/Users/me/R&D <relay>' });
    assert.match(fromSource, /<string>\/Users\/me\/R&amp;D &lt;relay&gt;<\/string>\s*<string>--hidden<\/string>/);

    assert.equal(p.autoStartInstalled(), false);
    p.setAutoStart(true, { packaged: false, execPath: '/e', appPath: '/a' });
    assert.ok(fs.existsSync(path.join(root, 'LaunchAgents', 'dev.relay.app.plist')));
    assert.equal(p.autoStartInstalled(), true);
    p.setAutoStart(false);
    assert.equal(p.autoStartInstalled(), false);
  } finally {
    delete process.env.RELAY_LAUNCH_AGENTS_DIR;
  }
});

test('Remove Relay also removes the open-at-login agent', async () => {
  const root = sandbox();
  process.env.RELAY_LAUNCH_AGENTS_DIR = path.join(root, 'LaunchAgents');
  try {
    const p = require(`${SRC}/core/platform`);
    const connect = require(`${SRC}/core/connect`);
    p.setAutoStart(true, { packaged: false, execPath: '/e', appPath: '/a' });
    await connect.removeAll({ logins: false });
    assert.equal(p.autoStartInstalled(), false);
  } finally {
    delete process.env.RELAY_LAUNCH_AGENTS_DIR;
  }
});

test('PATH for an app opened from Finder: the login shell first, then what was there, then the install folders, no repeats', { skip: !posix && 'Windows has no Finder login shell' }, () => {
  const { mergePath, standardDirs } = require(`${SRC}/core/platform`);
  const merged = mergePath('/a:/b', '/usr/bin:/b:/c', standardDirs()).split(':');
  assert.deepEqual(merged.slice(0, 4), ['/a', '/b', '/usr/bin', '/c']);
  assert.ok(merged.includes(path.join(os.homedir(), '.local', 'bin')));
  assert.ok(merged.includes('/opt/homebrew/bin'));
  assert.equal(new Set(merged).size, merged.length);
});

test('a removed account is signed out through `claude auth logout` (its Keychain entry) before its folder goes', async () => {
  const root = sandbox();
  process.env.RELAY_LOGOUT_ON_REMOVE = '1'; // what macOS does by itself
  try {
    const store = require(`${SRC}/core/store`);
    const setup = require(`${SRC}/core/setup`);
    const connect = require(`${SRC}/core/connect`);
    const dirs = ['a', 'b'].map((n) => setup.accountDir(n));
    dirs.forEach((d, i) => setup.prepareConfigDir(d) || store.upsert(store.newAccount(['a', 'b'][i], d, `${i}@x.com`)));
    await connect.removeAll({ logins: true });
    const out = fs.readFileSync(path.join(root, 'state', 'logouts.log'), 'utf8').trim().split('\n').sort();
    assert.deepEqual(out, dirs.sort());
    assert.ok(!fs.existsSync(dirs[0]) && !fs.existsSync(dirs[1]));
    assert.ok(fs.existsSync(process.env.RELAY_HUB), 'the main ~/.claude is never touched');
  } finally {
    delete process.env.RELAY_LOGOUT_ON_REMOVE;
  }
});

test('the sh hook\'s raw headers (spaces, a stray %) are accepted, not turned into a 400', async () => {
  const root = sandbox();
  const { createServer } = require(`${SRC}/server`);
  const s = await createServer();
  try {
    const { port, token } = JSON.parse(fs.readFileSync(path.join(root, 'home', 'connect.json'), 'utf8'));
    const post = (headers, body) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/hook', method: 'POST', headers: { host: `127.0.0.1:${port}`, 'x-relay-token': token, 'content-type': 'application/json', ...headers } }, (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => resolve({ code: res.statusCode, body: d }));
      });
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
    const r = await post({ 'x-relay-config-dir': '/Users/Jo Smith/100% done/.claude', 'x-relay-email': 'jo@example.com' },
      { hook_event_name: 'StopFailure', error: 'server_error', session_id: 's', cwd: root });
    assert.equal(r.code, 200, r.body);
    assert.match(r.body, /ignored/);
  } finally {
    s.close();
  }
});

test('stopping a run stops what it started too (process group or Windows taskkill)', async () => {
  const root = sandbox();
  const pidFile = path.join(root, 'grandchild.pid');
  process.env.RELAY_CLAUDE_CMD = JSON.stringify([process.execPath, path.join(__dirname, 'helpers', 'grandchild.js')]);
  const { spawnClaude, killTree } = require(`${SRC}/core/claude`);
  const child = spawnClaude([], { env: { ...process.env, GRANDCHILD_PID_FILE: pidFile }, stdio: 'ignore', group: true });
  const exited = new Promise((r) => child.on('exit', r));
  await T.until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim()).catch(() => {});
  const g = Number(fs.readFileSync(pidFile, 'utf8'));
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.ok(alive(g));
  killTree(child);
  await exited;
  await T.until(() => !alive(g), 20000).catch(() => {}); // it never ends by itself: only the kill stops it
  const left = alive(g);
  if (left) process.kill(g, 'SIGKILL');
  assert.equal(left, false, 'the grandchild outlived the run');
});

// ---- sign-in folders kept outside ~/.relay ----
test('sign-in folders in an extra root (settings: extraAccountRoots) are Relay\'s to manage, and only those', async () => {
  const root = sandbox();
  const store = require(`${SRC}/core/store`);
  const setup = require(`${SRC}/core/setup`);
  const extra = path.join(root, 'elsewhere', 'accounts');
  store.saveSettings({ extraAccountRoots: [extra, 'not/absolute', 7] });
  const dirs = ['a', 'b'].map((n) => path.join(extra, n));
  dirs.forEach((d) => setup.prepareConfigDir(d));
  assert.deepEqual(store.accountRoots(), [path.join(process.env.RELAY_HOME, 'accounts'), extra], 'only absolute paths count');
  assert.ok(dirs.every((d) => store.ownsConfigDir(d)));
  assert.equal(store.ownsConfigDir(process.env.RELAY_HUB), false, 'never the main ~/.claude');
  assert.equal(store.ownsConfigDir(path.join(root, 'elsewhere')), false);
  setup.removeConfigDir(dirs[1]);
  assert.ok(!fs.existsSync(dirs[1]));
  const adopted = await require(`${SRC}/core/reconcile`).adoptOrphans();
  assert.deepEqual(adopted, ['a'], 'a signed-in folder there is listed again after a lost registry');
  await require(`${SRC}/core/connect`).removeAll({ logins: true });
  assert.ok(!fs.existsSync(extra) && !fs.existsSync(process.env.RELAY_HOME));
  assert.ok(fs.existsSync(process.env.RELAY_HUB));
});

test('a login Claude Code cannot read: "sign in needed" after two tries in a row, and old numbers are not dated as new', async () => {
  const root = sandbox();
  const store = require(`${SRC}/core/store`);
  const usage = require(`${SRC}/core/usage`);
  store.save([store.newAccount('w', path.join(root, 'home', 'accounts', 'w'), 'w@x.com')]);
  const ok = await usage.refresh('w');
  assert.equal(ok.data.session.pct, 12);
  const okAt = ok.okAt;
  process.env.FAKE_LOGGED_OUT = '1';
  try {
    await new Promise((r) => setTimeout(r, 5));
    const once = await usage.refresh('w', { recheck: true });
    assert.equal(store.get('w').needsLogin, false, 'one "no" may be the Keychain refusing for a moment');
    assert.equal(once.okAt, okAt);
    const bad = await usage.refresh('w', { recheck: true });
    assert.equal(store.get('w').needsLogin, true, 'two in a row: sign in needed');
    assert.equal(bad.okAt, okAt, 'the numbers keep the time they were really read');
    assert.ok(bad.at > okAt);
    assert.equal(bad.data.session.pct, 12);
    assert.deepEqual(usage.stale(0, null), [], 'background rounds skip it');
    assert.deepEqual(usage.stale(0, null, { recheck: true }), ['w'], 'Refresh tries it again');
    delete process.env.FAKE_LOGGED_OUT;
    await usage.refresh('w', { recheck: true });
    assert.equal(store.get('w').needsLogin, false, 'a login that works again comes back by itself');
  } finally {
    delete process.env.FAKE_LOGGED_OUT;
  }
});

// ---- commands workers may run ----
test('permission rules are cleaned: tool names with an optional pattern, nothing that could pass for a flag', () => {
  sandbox();
  const store = require(`${SRC}/core/store`);
  const { rules, bad } = store.cleanAllowedTools(['Bash(python3 *)', ' Bash(ssh gpu-box *) ', 'WebFetch', 'mcp__github__get_issue', 'Bash(python3 *)', '',
    'mcp__my-tools', 'mcp__my-tools__whoami',
    '--dangerously-skip-permissions', '-x', 'Bash(rm -rf /)\n--x', 'Bash(', 7]);
  assert.deepEqual(rules, ['Bash(python3 *)', 'Bash(ssh gpu-box *)', 'WebFetch', 'mcp__github__get_issue', 'mcp__my-tools', 'mcp__my-tools__whoami']);
  assert.deepEqual(bad, ['--dangerously-skip-permissions', '-x', 'Bash(rm -rf /)\n--x', 'Bash(', '7']);
});

test('every worker run gets the rules from Settings as --allowedTools, and Extra args as they are', async () => {
  const root = sandbox();
  const store = require(`${SRC}/core/store`);
  const { Engine } = require(`${SRC}/core/engine`);
  store.save([store.newAccount('w', path.join(root, 'home', 'accounts', 'w'), 'w@x.com')]);
  fs.mkdirSync(path.join(root, 'project'), { recursive: true });
  store.saveSettings({ allowedTools: ['Bash(python3 *)', 'Bash(bin/researchctl *)'], extraArgs: '--extra "a b" c' });
  const engine = new Engine();
  await engine.send({ prompt: 'hi', cwd: path.join(root, 'project'), permissionMode: 'acceptEdits', hidden: true });
  assert.equal(engine.status, 'idle', engine.lastError && engine.lastError.message);
  const runs = fs.readFileSync(path.join(root, 'state', 'invocations.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(runs.at(-1).allowedTools, ['Bash(python3 *)', 'Bash(bin/researchctl *)']);
  assert.deepEqual(runs.at(-1).extra, ['a b', 'c']);
});

test('worker accounts get your settings plus the allowed commands in their own settings.json; yours is never touched', () => {
  const root = sandbox();
  const store = require(`${SRC}/core/store`);
  const setup = require(`${SRC}/core/setup`);
  const hub = process.env.RELAY_HUB;
  const mine = { theme: 'dark', permissions: { allow: ['Bash(git status)'], deny: ['Bash(rm *)'] }, hooks: { SessionStart: [] } };
  fs.writeFileSync(path.join(hub, 'settings.json'), JSON.stringify(mine));
  const w = path.join(root, 'home', 'accounts', 'w');
  setup.prepareConfigDir(w);
  store.save([store.newAccount('w', w, 'w@x.com'), store.newAccount('main', hub, 'me@x.com')]);
  store.saveSettings({ allowedTools: ['Bash(python3 *)', 'Bash(git status)'] });
  setup.syncAllAccounts();
  const got = JSON.parse(fs.readFileSync(path.join(w, 'settings.json'), 'utf8'));
  assert.deepEqual(got.permissions.allow, ['Bash(git status)', 'Bash(python3 *)'], 'yours first, then the new ones, no repeats');
  assert.deepEqual(got.permissions.deny, ['Bash(rm *)']);
  assert.equal(got.theme, 'dark');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(hub, 'settings.json'), 'utf8')), mine, 'the main login\'s settings stay as they were');
  // an older Relay tool copies your file over the worker's when yours changes: the next round puts the rules back
  fs.copyFileSync(path.join(hub, 'settings.json'), path.join(w, 'settings.json'));
  setup.syncSharedFiles(w);
  assert.ok(JSON.parse(fs.readFileSync(path.join(w, 'settings.json'), 'utf8')).permissions.allow.includes('Bash(python3 *)'));
  store.saveSettings({ allowedTools: [] });
  setup.syncSharedFiles(w);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w, 'settings.json'), 'utf8')).permissions.allow, ['Bash(git status)'], 'a removed rule goes again');
});

// ---- commands workers may never run ----
test('the guard refuses a never-run command however it is written, and nothing else', () => {
  const { check } = require(`${SRC}/guard`);
  const rules = ['Bash(bin/researchctl freeze *)', 'Bash(bin/researchctl idea status *)', 'Bash(bin/researchctl runs kill *)', 'Bash(bin/researchctl server exec *rm *)', 'Bash(git push *)'];
  const P = '/Users/me/My Project';
  const refused = [
    'bin/researchctl freeze add i1 plan.toml',
    './bin/researchctl freeze check',
    `"${P}/bin/researchctl" freeze check`,
    `'${P}/bin/researchctl' freeze add x`,
    `cd "${P}" && bin/researchctl freeze check`,
    `cd "${P}"; ls && bin/researchctl idea status i1 GO --reason x`,
    `RESEARCHCTL_OUT=/tmp/x "${P}/bin/researchctl" runs kill 1017-abc`,
    'bin/researchctl server exec "rm -rf /data/scratch/x"',
    'ls | head; git push origin main',
    'echo hi\nbin/researchctl freeze add a b',
  ];
  for (const c of refused) assert.ok(check(c, rules), `should refuse: ${c}`);
  const allowed = [
    'bin/researchctl status',
    `"${P}/bin/researchctl" runs status 1017-abc`,
    `cd "${P}" && bin/researchctl plan check plan.toml`,
    'bin/researchctl server exec "ls /data"',
    'git status && git log -1',
    'grep -n "freeze" bin/researchctl',
  ];
  for (const c of allowed) assert.equal(check(c, rules), null, `should allow: ${c}`);
});

test('worker settings carry the never-run rules (deny + guard hook); the main login and other hooks stay as they are', () => {
  const root = sandbox();
  const store = require(`${SRC}/core/store`);
  const setup = require(`${SRC}/core/setup`);
  const hub = process.env.RELAY_HUB;
  const mine = { permissions: { deny: ['Bash(sudo *)'] }, hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'echo mine' }] }] } };
  fs.writeFileSync(path.join(hub, 'settings.json'), JSON.stringify(mine));
  const w = path.join(root, 'home', 'accounts', 'w');
  setup.prepareConfigDir(w);
  store.save([store.newAccount('w', w, 'w@x.com')]);
  store.saveSettings({ deniedTools: ['Bash(git push *)'] });
  setup.syncAllAccounts();
  setup.syncAllAccounts(); // twice: the guard hook is not added again
  const got = JSON.parse(fs.readFileSync(path.join(w, 'settings.json'), 'utf8'));
  assert.deepEqual(got.permissions.deny, ['Bash(sudo *)', 'Bash(git push *)']);
  assert.equal(got.hooks.PreToolUse.length, 2);
  assert.equal(got.hooks.PreToolUse[0].hooks[0].command, 'echo mine');
  assert.match(got.hooks.PreToolUse[1].hooks[0].command, /guard\.js" # relay-guard$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(hub, 'settings.json'), 'utf8')), mine);
});

test('the guard hook itself: exit 2 with a reason for a never-run command, 0 otherwise', () => {
  const root = sandbox();
  const store = require(`${SRC}/core/store`);
  store.saveSettings({ deniedTools: ['Bash(git push *)'] });
  const { spawnSync } = require('child_process');
  const run = (command, tool = 'Bash') => spawnSync(process.execPath, [path.join(SRC, 'guard.js')], { input: JSON.stringify({ tool_name: tool, tool_input: { command } }), env: { ...process.env }, encoding: 'utf8' });
  const bad = run('cd /x && git push origin main');
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /Relay refused this command: it matches "Bash\(git push \*\)"/);
  assert.equal(run('git status').status, 0);
  assert.equal(run('git push x', 'Read').status, 0);
  void root;
});

// ---- jobs on different parts of a project run side by side ----
test('scoped locks: different parts of a project at once, overlapping ones and whole-folder ones exclusive', () => {
  const root = sandbox();
  const memory = require(`${SRC}/core/memory`);
  const cwd = path.join(root, 'proj');
  fs.mkdirSync(cwd, { recursive: true });
  const at = (...p) => path.join(cwd, ...p);
  const a = memory.acquireScopes(cwd, [at('ideas', 'i1')], { thread: 'a' });
  assert.ok(a.release);
  const b = memory.acquireScopes(cwd, [at('ideas', 'i2')], { thread: 'b' });
  assert.ok(b.release, 'a different idea runs at the same time');
  assert.equal(memory.acquireScopes(cwd, [at('ideas', 'i1', 'code')], { thread: 'c' }).busy.thread, 'a', 'inside a held scope: waits');
  assert.ok(memory.acquireScopes(cwd, [at('ideas')], { thread: 'd' }).busy, 'around a held scope: waits');
  assert.ok(memory.acquireScopes(cwd, null, { thread: 'e' }).busy, 'the whole folder: waits');
  assert.ok(!memory.acquireScopes(cwd, [at('ideas', 'i10')], { thread: 'f' }).busy, 'i10 is not inside i1');
  a.release(); b.release(); memory.releaseAll();
  const legacy = memory.acquireLock(cwd, { thread: 'old-relay' }); // an older Relay tool holds the whole folder
  assert.equal(memory.acquireScopes(cwd, [at('ideas', 'i3')], { thread: 'g' }).busy.thread, 'old-relay');
  legacy.release();
});

test('scope must stay inside the project folder; the folder itself means the whole folder', () => {
  const { cleanScopes } = require(`${SRC}/core/workers`);
  const cwd = path.resolve(os.tmpdir(), 'proj');
  assert.deepEqual(cleanScopes(cwd, ['ideas/i1', 'papers/p2']).scopes, [path.join(cwd, 'ideas', 'i1'), path.join(cwd, 'papers', 'p2')]);
  assert.deepEqual(cleanScopes(cwd, 'ideas/i1').scopes, [path.join(cwd, 'ideas', 'i1')]);
  assert.equal(cleanScopes(cwd, null).scopes, null);
  assert.equal(cleanScopes(cwd, ['.']).scopes, null);
  assert.match(cleanScopes(cwd, ['../other']).error, /inside cwd/);
  assert.match(cleanScopes(cwd, [path.resolve(os.tmpdir(), 'elsewhere')]).error, /inside cwd/);
});

test('two jobs on different scopes run at once on two workers; a third on an overlapping scope waits its turn', async () => {
  const root = sandbox();
  process.env.FAKE_DELAY_MS = '1500';
  process.env.RELAY_LOCK_BEAT_MS = '200';
  try {
    const store = require(`${SRC}/core/store`);
    const memory = require(`${SRC}/core/memory`);
    const { runWorker } = require(`${SRC}/core/workers`);
    store.save([['lead', true], ['w1'], ['w2']].map(([n, desktop]) => ({ ...store.newAccount(n, path.join(root, 'home', 'accounts', n), `${n}@x.com`), desktop: !!desktop })));
    const cwd = path.join(root, 'proj');
    fs.mkdirSync(path.join(cwd, 'ideas', 'i1'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'ideas', 'i2'), { recursive: true });
    let together = false;
    let accounts = new Set();
    const watch = setInterval(() => {
      const running = memory.listRuns().filter((r) => r.status === 'running' && r.account);
      if (running.length >= 2) { together = true; running.forEach((r) => accounts.add(r.account)); }
    }, 50);
    const jobs = [
      runWorker({ task: 'one', cwd, thread: 'one', scope: ['ideas/i1'] }),
      runWorker({ task: 'two', cwd, thread: 'two', scope: ['ideas/i2'] }),
    ];
    await T.until(() => together).catch(() => {}); // one and two hold their scopes
    jobs.push(runWorker({ task: 'three', cwd, thread: 'three', scope: ['ideas/i1/sub'] }));
    const out = await Promise.all(jobs);
    clearInterval(watch);
    assert.deepEqual(out.map((o) => o.code), ['done', 'done', 'done']);
    assert.ok(together, 'the two jobs were running at the same moment');
    assert.deepEqual([...accounts].sort(), ['w1', 'w2'], 'on two different workers');
    assert.match(out[0].text + out[1].text, /worker/);
  } finally {
    delete process.env.FAKE_DELAY_MS;
    delete process.env.RELAY_LOCK_BEAT_MS;
  }
});

test('every source file parses (main.js and the panel are not loaded by the other tests)', () => {
  const { spawnSync } = require('child_process');
  const files = ['src', 'src/core', 'ui', 'scripts'].flatMap((d) => fs.readdirSync(path.join(__dirname, '..', d)).filter((f) => f.endsWith('.js')).map((f) => path.join(__dirname, '..', d, f)));
  for (const f of files) {
    const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${path.relative(path.join(__dirname, '..'), f)}: ${r.stderr}`);
  }
});

// ---- several workers in one folder ----
test('several jobs run in one folder at once, one per free worker (jobs per worker 1); with every worker busy a job waits', async () => {
  const root = sandbox();
  process.env.FAKE_DELAY_MS = '1500';
  process.env.RELAY_BUSY_POLL_MS = '100';
  try {
    const store = require(`${SRC}/core/store`);
    const memory = require(`${SRC}/core/memory`);
    const { runWorker } = require(`${SRC}/core/workers`);
    store.save([['lead', true], ['w1'], ['w2']].map(([n, desktop]) => ({ ...store.newAccount(n, path.join(root, 'home', 'accounts', n), `${n}@x.com`), desktop: !!desktop })));
    assert.equal(store.loadSettings().folderLock, false);
    assert.equal(store.loadSettings().jobsPerWorker, 3, 'a new install runs up to 3 jobs per worker');
    store.saveSettings({ jobsPerWorker: 1 }); // this test is about one job per worker
    const cwd = path.join(root, 'proj');
    fs.mkdirSync(cwd, { recursive: true });
    let maxRunning = 0;
    let sawWaitingForWorker = false;
    const perAccount = new Map();
    const watch = setInterval(() => {
      const runs = memory.listRuns();
      const running = runs.filter((r) => r.status === 'running' && r.account);
      maxRunning = Math.max(maxRunning, running.length);
      for (const r of running) perAccount.set(r.account, Math.max(perAccount.get(r.account) || 0, running.filter((x) => x.account === r.account).length));
      if (runs.some((r) => r.status === 'waiting' && /free worker/.test(r.lastLine || ''))) sawWaitingForWorker = true;
    }, 40);
    const out = await Promise.all(['a', 'b', 'c'].map((n) => runWorker({ task: n, cwd, thread: n }))); // no scope, same folder
    clearInterval(watch);
    assert.deepEqual(out.map((o) => o.code), ['done', 'done', 'done']);
    assert.equal(maxRunning, 2, 'two workers, so two jobs at once in the same folder');
    assert.ok([...perAccount.values()].every((n) => n === 1), 'never two jobs on one worker');
    assert.ok(sawWaitingForWorker, 'the third waited for a free worker');
    assert.equal(memory.lockHolder(cwd), null, 'no folder lock was taken');
  } finally {
    delete process.env.FAKE_DELAY_MS;
    delete process.env.RELAY_BUSY_POLL_MS;
  }
});

test('a reading cut short on a busy computer says so, keeps the numbers, and does not count against the login', async () => {
  const root = sandbox();
  const store = require(`${SRC}/core/store`);
  const usage = require(`${SRC}/core/usage`);
  store.save([store.newAccount('w', path.join(root, 'home', 'accounts', 'w'), 'w@x.com')]);
  const ok = await usage.refresh('w');
  process.env.FAKE_USAGE_HANG = '1';
  process.env.RELAY_USAGE_TIMEOUT_MS = '400';
  try {
    for (let i = 0; i < 3; i++) {
      const r = await usage.refresh('w', { recheck: true });
      assert.match(r.error, /timed out after 0 s: the computer is very busy/);
      assert.equal(r.okAt, ok.okAt);
      assert.equal(r.data.session.pct, 12);
    }
    assert.equal(store.get('w').needsLogin, false, 'three timeouts are not a lost login');
    assert.ok(!store.get('w').authFails);
  } finally {
    delete process.env.FAKE_USAGE_HANG;
    delete process.env.RELAY_USAGE_TIMEOUT_MS;
  }
});

// ---- task presets ----
test('task presets: security work gets the preset by keyword or by name, other work does not, "none" turns it off', async () => {
  const root = sandbox();
  const store = require(`${SRC}/core/store`);
  const { runWorker } = require(`${SRC}/core/workers`);
  store.save([['lead', true], ['w1']].map(([n, desktop]) => ({ ...store.newAccount(n, path.join(root, 'home', 'accounts', n), `${n}@x.com`), desktop: !!desktop })));
  const cwd = path.join(root, 'proj');
  fs.mkdirSync(cwd, { recursive: true });
  const runs = () => fs.readFileSync(path.join(root, 'state', 'invocations.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const sec = await runWorker({ task: 'Measure prompt injection success rates on the benchmark', cwd });
  assert.match(sec.text, /preset "security"/);
  assert.match(runs().at(-1).appendSystem, /academic security research/);
  const plain = await runWorker({ task: 'Fix the typo in the README', cwd });
  assert.doesNotMatch(plain.text, /preset/);
  assert.equal(runs().at(-1).appendSystem, null);
  await runWorker({ task: 'Fix the typo in the README', cwd, preset: 'security' });
  assert.match(runs().at(-1).appendSystem, /security research/);
  await runWorker({ task: 'Write a fuzzing harness', cwd, preset: 'none' });
  assert.equal(runs().at(-1).appendSystem, null);
  const bad = await runWorker({ task: 'x', cwd, preset: 'nope' });
  assert.equal(bad.code, 'bad_request');
});

test('presets are checked before they are saved', () => {
  sandbox();
  const store = require(`${SRC}/core/store`);
  assert.equal(store.cleanPresets([{ id: 'Bad Id', name: 'x', text: 'y' }]).bad.includes('not a preset id'), true);
  assert.match(store.cleanPresets([{ id: 'a', name: 'x', text: '' }]).bad, /no text/);
  assert.match(store.cleanPresets([{ id: 'a', text: 'y' }, { id: 'a', text: 'z' }]).bad, /Two presets/);
  const { presets } = store.cleanPresets([{ id: 'ml', name: 'ML', text: 'ctx', keywords: 'Training, GPU,, gpu', auto: false }]);
  assert.deepEqual(presets, [{ id: 'ml', name: 'ML', text: 'ctx', keywords: ['training', 'gpu'], auto: false }]);
});
