'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { pathsFor } = require('../src/core/paths');
const { shellPath, windowsRunner } = require('../src/core/shell');
const { compactDenies, isOwnProjectFolder } = require('../src/core/project');
const { folderNames } = require('../src/core/sessions');
const { buildArgs, sandboxSettings } = require('../src/core/backends/claude');

const short = 'C:\\Users\\RUNNER~1';
const home = 'C:\\Users\\runneradmin';
const cwd = short + '\\AppData\\Local\\Temp\\My Project';
const full = home + '\\AppData\\Local\\Temp\\My Project';
const win = pathsFor(path.win32, p => {
  if (p.toLowerCase() === short.toLowerCase()) return home;
  if (p === cwd) return full;
  throw Error('No such file');
});

test('Claude absolute rules keep the drive, never inherit the temporary settings anchor and preserve globs', () => {
  for (const tool of ['Read', 'Edit', 'Write']) {
    const rules = win.pathRules(tool, cwd, 'dir\\private/*.md');
    assert.deepEqual(rules, [
      tool + '(//c/Users/runneradmin/AppData/Local/Temp/My Project/dir/private/*.md)',
      tool + '(//c/Users/runneradmin/AppData/Local/Temp/My Project/dir/private/*.md/**)',
    ]);
    for (const r of rules) assert.equal(win.fileRule(r, 'D:\\another project'), r);
    assert.equal(win.fileRule(tool + '(/private/**)', 'D:/a/b'), tool + '(//d/a/b/private/**)');
    assert.equal(win.fileRule(tool + '(/private\\**)', 'D:/'), tool + '(//d/private/**)');
    assert.deepEqual(win.pathRules(tool, 'd:/a', 'b/**'), [tool + '(//d/a/b/**)']);
  }
  assert.equal(win.absRule('Read', 'C:/Users/A/../A/.relay/jobs/**'), 'Read(//c/Users/A/.relay/jobs/**)');
  assert.equal(win.absRule('Read', '\\\\?\\D:\\project\\private'), 'Read(//d/project/private)');
  assert.throws(() => win.absRule('Read', '\\\\host\\share\\private'), /drive letter/);
  assert.equal(win.fileRule('Bash(/usr/bin/git)', cwd), 'Bash(/usr/bin/git)');
});

test('denyRead uses the expanded filesystem paths, not Claude permission anchors or duplicated project roots', () => {
  const entries = [cwd + '\\hidden', full + '\\hidden\\nested', short + '/.claude/projects/*/*.jsonl', 'D:\\data\\private'];
  const { sandbox } = sandboxSettings(entries, { isolated: true }, win);
  assert.deepEqual(sandbox.filesystem.denyRead, [
    '/c/Users/runneradmin/AppData/Local/Temp/My Project/hidden',
    '/c/Users/runneradmin/.claude/projects/*/*.jsonl', '/d/data/private',
  ]);
  assert.equal(sandbox.enabled, false);
  assert.equal(sandbox.allowUnsandboxedCommands, false);
});

test('Codex Windows profiles keep compacted denies under the exact native cwd and Relay home prefixes', t => {
  const { profileArgs } = require('../src/core/backends/codex');
  const relay = cwd + '-relay';
  for (const [key, value] of Object.entries({ RELAY_HOME: relay, RELAY_CODEX_CMD: process.execPath })) {
    const prior = process.env[key];
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
    process.env[key] = value;
  }
  const privateDirs = ['projects', 'jobs', 'leaders', 'reviews', '.relay-handoff'].map(d => path.win32.join(relay, d));
  const outside = 'D:\\other\\hidden';
  const hidden = compactDenies([cwd + '\\hidden', full.toLowerCase() + '/reviews/a.md', ...privateDirs, outside],
    { keep: [cwd], platform: win });
  assert.equal(hidden[0], full + '\\hidden');
  for (const sandbox of [{ sealed: true }, null, { write: [cwd] }]) {
    const profile = profileArgs(cwd, hidden, sandbox, [], win)[1];
    assert.ok(profile.includes(JSON.stringify(cwd) + (sandbox?.write ? '="write"' : '="read"')));
    const denies = [...profile.matchAll(/("(?:[^"\\]|\\.)*")="deny"/g)].map(m => JSON.parse(m[1]));
    assert.deepEqual(new Set(denies), new Set([
      require('node:os').homedir(), relay, cwd + '\\hidden', cwd + '\\reviews\\a.md', ...privateDirs, outside,
    ]));
  }
});

test('native Windows hides files without offering a shell, delegated tools or MCP', t => {
  for (const isolated of [false, true]) {
    const context = { mcpFile: 'existing.json' };
    t.after(() => context.cleanup?.());
    const deniedTools = [...win.pathRules('Read', cwd, 'private/*.md'), 'Edit(/locked/**)', 'Write(/locked/**)'];
    const args = buildArgs({ context, cwd, isolated, deniedTools, hidePaths: isolated ? [] : [cwd + '/private/*.md'] }, win);
    const value = flag => args[args.indexOf(flag) + 1];
    const settings = JSON.parse(fs.readFileSync(value('--settings'), 'utf8'));
    assert.equal(settings.sandbox.enabled, false);
    assert.deepEqual(settings.permissions.deny, [
      'Read(//c/Users/runneradmin/AppData/Local/Temp/My Project/private/*.md)',
      'Read(//c/Users/runneradmin/AppData/Local/Temp/My Project/private/*.md/**)',
      'Edit(//c/Users/runneradmin/AppData/Local/Temp/My Project/locked/**)',
      'Write(//c/Users/runneradmin/AppData/Local/Temp/My Project/locked/**)',
      'Bash', 'PowerShell', 'Agent', 'mcp__*',
    ]);
    assert.equal(value('--tools'), 'Read,Grep,Glob,Edit,Write,NotebookEdit');
    assert.ok(args.includes('--strict-mcp-config') && args.includes('--disable-slash-commands'));
    assert.deepEqual(JSON.parse(fs.readFileSync(value('--mcp-config'), 'utf8')), { mcpServers: {} });
  }
});

test('long Windows allow lists keep the same absolute rules when placed in the settings file', t => {
  const context = {};
  t.after(() => context.cleanup?.());
  const absolute = win.pathRules('Write', cwd, 'src/**')[0];
  const allowedTools = [absolute, 'Edit(/src/**)', ...Array.from({ length: 500 }, (_, i) => 'Read(//d/data/' + i + '/**)')];
  const args = buildArgs({ context, cwd, allowedTools }, win);
  assert.ok(!args.includes('--allowedTools'));
  const file = args[args.indexOf('--settings') + 1];
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).permissions.allow, [
    'Write(//c/Users/runneradmin/AppData/Local/Temp/My Project/src/**)',
    'Edit(//c/Users/runneradmin/AppData/Local/Temp/My Project/src/**)',
    ...allowedTools.slice(2),
  ]);
});

test('Windows file isolation rejects conflicting CLI flags before spawning a worker', () => {
  for (const extraArgs of [['--tools', 'default'], ['--mcp-config=other.json'], ['--permission-mode', 'bypassPermissions']]) {
    assert.throws(() => buildArgs({ cwd, isolated: true, extraArgs }, win), /Windows file isolation/);
  }
  assert.throws(() => buildArgs({ cwd, isolated: true, permissionMode: 'bypassPermissions' }, win), /Windows file isolation/);
});

test('Windows session folders include both the short and real cwd, even for truncated names', () => {
  const names = folderNames(cwd, win);
  assert.deepEqual(names, ['C--Users-RUNNER-1-AppData-Local-Temp-My-Project', 'C--Users-runneradmin-AppData-Local-Temp-My-Project']);
  for (const name of names) {
    assert.equal(isOwnProjectFolder(name.toLowerCase(), cwd, win), true);
    assert.equal(isOwnProjectFolder(name + '-sibling', cwd, win), false);
  }
  const suffix = '\\' + 'x'.repeat(220);
  const [a, b] = folderNames(cwd + suffix, win);
  assert.notEqual(a, b);
  assert.match(a, /^C--Users-RUNNER-1-.+-[0-9a-z]+$/);
  assert.match(b, /^C--Users-runneradmin-.+-[0-9a-z]+$/);
});

test('scope, edit attribution and git porcelain paths agree across case, 8.3 names and separators', () => {
  const file = cwd + '\\src\\New File.js';
  assert.equal(win.cwdForm('D:\\x\\proj', '/x/proj/src'), 'D:\\x\\proj\\src');
  assert.equal(win.cwdForm(cwd, full + '/src/New File.js'), file);
  assert.equal(win.cwdForm(cwd, '/c/Users/runneradmin/AppData/Local/Temp/My Project/src/New File.js'), file);
  const edited = win.fileMatcher(new Set([file]));
  assert.ok(edited(full.toLowerCase() + '/SRC/new file.js'));
  assert.equal(win.relative(cwd, full + '/SRC/New File.js'), 'SRC/New File.js');
  assert.ok(win.within(file, full + '/SRC'));
  assert.ok(!win.within(file, full + '/src-old'));
  assert.ok(!win.within('D:\\src\\New File.js', cwd));
  assert.equal(win.gitPathAbs(cwd, 'packages\\app\\', 'packages/app/old -> packages/app/src/New File.js'), file);
  assert.equal(win.gitPathAbs(cwd, 'packages/app/', 'packages/app/src/'), cwd + '\\src\\');
  assert.ok(!win.within(win.gitPathAbs(cwd, 'app/', 'other/src/file.js'), cwd));
});

test('macOS keeps // absolute rules, / sandbox paths and case-sensitive matching', () => {
  const mac = pathsFor(path.posix);
  assert.deepEqual(mac.pathRules('Read', '/Users/Alice/My Work', 'private'), [
    'Read(//Users/Alice/My Work/private)', 'Read(//Users/Alice/My Work/private/**)',
  ]);
  assert.equal(mac.fileRule('Edit(/src/**)', '/Users/Alice'), 'Edit(//Users/Alice/src/**)');
  assert.equal(mac.fileRule('Write(//tmp/**)', '/Users/Alice'), 'Write(//tmp/**)');
  assert.equal(mac.same('/tmp/A', '/tmp/a'), false);
  const { sandbox } = sandboxSettings(['/Users/Alice/.relay/**'], {}, mac);
  assert.equal(sandbox.enabled, true);
  assert.deepEqual(sandbox.filesystem.denyRead, ['/Users/Alice/.relay/**']);
});

test('file-restricted Windows jobs cannot regain a shell through a worker or project watch command', () => {
  const { resolve } = require('../src/core/probe');
  const config = { watchProbe: { cmd: 'echo status' } };
  for (const job of [{ isolated: true }, { hidePaths: ['private'] }]) {
    for (const watch of ['echo status', 'project', undefined]) {
      const options = { job, park: { watch }, config };
      const result = resolve(options, true);
      assert.equal(result.off, true);
      assert.match(result.why, /timer only/);
      assert.equal(resolve(options, false).probe.cmd, 'echo status');
      assert.equal(resolve({ ...options, job: {} }, true).probe.cmd, 'echo status');
    }
  }
});

test('Windows shells use Git Bash, including a custom install, and never the WSL launcher or cmd.exe', () => {
  const env = { PATH: 'C:\\Windows\\System32;D:\\PortableGit\\cmd' };
  const bins = new Set(['C:\\Windows\\System32\\bash.exe', 'D:\\PortableGit\\cmd\\git.exe', 'D:\\PortableGit\\bin\\bash.exe']);
  assert.equal(shellPath('win32', env, p => bins.has(p)), 'D:\\PortableGit\\bin\\bash.exe');
  assert.equal(shellPath('win32', { ...env, CLAUDE_CODE_GIT_BASH_PATH: 'D:\\custom bash.exe' }, () => true), 'D:\\custom bash.exe');
  assert.throws(() => shellPath('win32', env, () => false), /need Git Bash/);
  assert.equal(shellPath('darwin', env), '/bin/sh');
});

test('a timed-out check ends on time although its shell has exited and a background child holds the output', async () => {
  const config = { root: process.cwd(), postChecks: [{ name: 'background', cmd: 'sleep 20 & echo started', timeoutSec: 2 }] };
  const [r] = await require('../src/core/project').runPostChecks(config, { cwd: process.cwd(), changed: [] });
  assert.equal(r.timedOut, true);
  assert.match(r.tail, /started/);
  assert.ok(r.ms < 15000, `ended after ${r.ms} ms`);
});

test('Windows runner cleanup requires the complete job id and leaves reused or unverified pids alone', () => {
  const pid = process.pid + 100;
  const read = () => '"C:\\Program Files\\node.exe" "C:\\Relay app\\job-runner.js" job-123\r\n';
  assert.ok(windowsRunner(pid, 'job-123', read));
  assert.ok(!windowsRunner(pid, 'job-12', read));
  assert.ok(!windowsRunner(process.pid, 'job-123', read));
  assert.ok(!windowsRunner(pid, 'job-123', () => 'node another-job-runner.js job-123'));
  assert.ok(!windowsRunner(pid, 'job-123', () => { throw Error('process exited'); }));
});

test('native Windows refuses an unverified Codex sandbox before creating a canary or invoking the CLI', async t => {
  const cmd = process.env.RELAY_CODEX_CMD;
  delete process.env.RELAY_CODEX_CMD;
  t.after(() => { if (cmd !== undefined) process.env.RELAY_CODEX_CMD = cmd; });
  const result = await require('../src/core/backends/codex').preflight({}, { cwd: full }, 'win32');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'codex_sandbox_unsafe');
  assert.match(result.text, /cannot verify the Codex sandbox on native Windows/);
});
