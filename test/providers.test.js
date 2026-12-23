'use strict';
// Provider backends: the registry, defaults for records saved before providers existed, and failover that never
// hands a session to an account of another provider.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { claudePath } = require('../src/core/paths');
const { shellPath } = require('../src/core/shell');
const FAKE = path.join(__dirname, 'fake-claude.js');
const SRC = path.join(__dirname, '..', 'src');

function sandbox(plan, accounts) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-')));
  Object.assign(process.env, {
    RELAY_HOME: path.join(root, 'home'),
    RELAY_HUB: path.join(root, 'hub'),
    FAKE_STATE: path.join(root, 'state'),
    FAKE_PLAN: JSON.stringify(plan),
    RELAY_CLAUDE_CMD: JSON.stringify([process.execPath, FAKE]),
    RELAY_TICK: '0.05',
    RELAY_SLACK: '0',
  });
  delete process.env.RELAY_TAKEOVER;
  fs.mkdirSync(process.env.FAKE_STATE, { recursive: true });
  fs.mkdirSync(path.join(root, 'project'), { recursive: true });
  fs.mkdirSync(process.env.RELAY_HUB, { recursive: true });
  const store = require(`${SRC}/core/store`);
  store.save(accounts.map(([n, extra]) => ({ ...store.newAccount(n, path.join(root, 'home', 'accounts', n), `${n}@x.com`), ...extra })));
  store.saveSettings({ jobsPerWorker: 0 });
  const invocations = () => {
    const f = path.join(process.env.FAKE_STATE, 'invocations.jsonl');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  };
  return { store, root, project: path.join(root, 'project'), invocations };
}

test('backend registry: claude is known, an unknown provider is a clear error', () => {
  const { getBackend, backendFor, PROVIDERS } = require(`${SRC}/core/backends`);
  assert.deepEqual(PROVIDERS, ['claude', 'codex']);
  const claude = getBackend('claude');
  assert.equal(claude.id, 'claude');
  assert.equal(getBackend(), claude, 'no name = the default provider');
  for (const m of ['buildArgs', 'env', 'spawn', 'killTree', 'prepare', 'parseEvent', 'sessionIdFrom', 'limitFromEvent', 'resultFrom', 'outcome', 'detectLimit', 'detectAuth', 'readUsage', 'loginStatus']) {
    assert.equal(typeof claude[m], 'function', `claude backend has ${m}()`);
  }
  assert.throws(() => getBackend('nope'), (e) => e.code === 'unknown_provider' && /Unknown provider "nope"/.test(e.message) && /claude/.test(e.message));
  assert.throws(() => getBackend('toString'), /Unknown provider/, 'no prototype names');
  assert.equal(backendFor({ provider: 'codex' }).id, 'codex');
  assert.throws(() => backendFor({ provider: 'otherprov' }), /Unknown provider "otherprov"/);
});

test('claude backend: command line, settings file and event handling', (t) => {
  const claude = require(`${SRC}/core/backends`).getBackend('claude');
  assert.deepEqual(claude.buildArgs({}), ['-p', '--output-format', 'stream-json', '--verbose']);
  const context = {};
  const args = claude.buildArgs({ context, sessionId: 's1', model: 'haiku', effort: 'high', permissionMode: 'plan', allowedTools: ['Bash(ls)'], deniedTools: ['WebFetch'], appendSystemPrompt: 'bg', extraArgs: ['--x'] });
  t.after(context.cleanup);
  const file = args[args.indexOf('--settings') + 1];
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { permissions: { deny: ['WebFetch'] } });
  assert.deepEqual(
    args,
    ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'plan', '--model', 'haiku', '--effort', 'high', '--resume', 's1',
      '--allowedTools', 'Bash(ls)', '--append-system-prompt', 'bg', '--settings', file, '--x'],
  );
  const acct = { name: 'w' };
  assert.equal(claude.sessionIdFrom({ type: 'system', subtype: 'init', session_id: 'abc' }), 'abc');
  assert.equal(claude.sessionIdFrom({ type: 'assistant' }), null);
  assert.deepEqual(claude.parseEvent({ type: 'system', subtype: 'init', model: 'm' }, acct), [{ kind: 'init', account: 'w', model: 'm' }]);
  const info = { status: 'rejected', resetsAt: 123, rateLimitType: 'five_hour' };
  assert.equal(claude.limitFromEvent({ type: 'rate_limit_event', rate_limit_info: info }), info);
  assert.equal(claude.limitFromEvent({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }), null);
  assert.deepEqual(claude.outcome({ sid: 's', result: null, rejected: info, stderr: '' }), { kind: 'limited', sid: 's', resetAt: 123, limitType: 'five_hour', text: '' });
  assert.equal(claude.outcome({ sid: 's', result: { is_error: false }, rejected: null }).kind, 'done');
  assert.equal(claude.outcome({ sid: 's', result: { type: 'result', is_error: true, result: 'Not logged in · Please run /login' } }).kind, 'error');
  assert.equal(claude.outcome({ sid: 's', result: null, stderr: '', code: 3 }).text, 'claude exited with code 3');
  assert.equal(claude.detectLimit("You've hit your session limit · resets 3pm").limited, true);
  assert.equal(claude.detectAuth({ type: 'result', is_error: true, api_error_status: 401 }), true);
});

test('Claude writes large permission lists privately beside MCP settings and preserves cwd-relative anchors', (t) => {
  const s = sandbox({}, [['w1']]);
  const claude = require('../src/core/backends/claude');
  const context = claude.workerContext(s.store.get('w1'), { worker_mcp: [] }, s.project);
  t.after(context.cleanup);
  context.settings.permissions = { ask: ['Bash'], deny: ['WebFetch'] };
  const allowedTools = Array.from({ length: 3000 }, (_, i) => `Read(//shared/path-${i}/**)`);
  const deniedTools = Array.from({ length: 3000 }, (_, i) => `Read(//private/path-${i}/**)`);
  const args = claude.buildArgs({ context, cwd: s.project, allowedTools: [...allowedTools, 'Edit(/src/**)'], deniedTools: [...deniedTools, 'Read(/secret)'], stopFile: path.join(s.root, 'stop') });
  const file = args[args.indexOf('--settings') + 1];
  assert.equal(path.dirname(file), path.dirname(context.mcpFile));
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!args.includes('--allowedTools') && !args.includes('--disallowedTools'));
  assert.ok(Buffer.byteLength(JSON.stringify(args)) < 4096);
  const settings = JSON.parse(fs.readFileSync(file));
  assert.ok(settings.hooks.PostToolUse.length);
  const base = '/' + claudePath(s.project);
  assert.deepEqual(settings.permissions, {
    ask: ['Bash'], allow: [...allowedTools, `Edit(${base}/src/**)`], deny: ['WebFetch', ...deniedTools, `Read(${base}/secret)`],
  });
  context.cleanup();
  assert.ok(!fs.existsSync(path.dirname(file)));
  assert.throws(() => claude.buildArgs({ deniedTools: ['界'.repeat(700000)] }), /--settings exceeds the 2 MiB limit/);
});

test('sealed Claude uses only local file tools and its own outputs, including on resume', async t => {
  const s = sandbox({}, [['w1']]);
  const { runWorker } = require('../src/core/workers');
  const { workerRequest } = require('../src/core/jobs');
  const cwd = fs.realpathSync(s.project);
  const dir = s.store.get('w1').configDir;
  const outside = path.join(s.root, 'outside');
  fs.mkdirSync(path.join(cwd, '.relay'));
  fs.mkdirSync(path.join(cwd, '.git'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'paper.md'), 'Draft');
  fs.writeFileSync(outside, 'external instructions');
  fs.symlinkSync(outside, path.join(cwd, 'link'));
  fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ mcpServers: { queue: { command: 'remote' } } }));
  fs.writeFileSync(path.join(cwd, '.relay', 'project.json'), JSON.stringify({
    worker_mcp: ['queue', 'unregistered'], health_checks: ['ssh remote status'], isolated_hide_paths: ['private'],
    worker_git_snapshot: true, rules_file: outside,
  }));
  s.store.saveSettings({ allowedTools: ['Bash(python3 *)', 'mcp__queue__read', 'Read', 'WebSearch'],
    extraArgs: '--add-dir / --tools default --mcp-config other.json', deniedTools: ['Read(./forbidden)'] });
  process.env.FAKE_TRANSCRIPTS = '1';
  t.after(() => { delete process.env.FAKE_TRANSCRIPTS; });
  const req = workerRequest({ cwd, task: 'Review', sealed: ' true ', thread: 'check', account: 'w1', hide_paths: ['hidden'] });
  assert.ok(req.sealed && req.readOnly && req.isolated);
  const first = await runWorker(req);
  assert.ok(first.ok, first.text);
  const second = await runWorker(req);
  assert.ok(second.ok, second.text);
  const calls = s.invocations();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].resume, first.sessionId);
  for (const call of calls) {
    assert.ok(call.strictMcp && call.args.includes('--restricted'));
    assert.deepEqual(call.mcpNames, []);
    assert.equal(call.args[call.args.indexOf('--tools') + 1], 'Read,Grep,Glob');
    assert.equal(call.permissionMode, 'dontAsk');
    assert.ok(!call.args.includes('--add-dir') && !call.args.includes('other.json') && !call.appendSystem);
    assert.doesNotMatch(call.prompt, /external instructions|HTTP\(S\) works|watch:|Long-running work/);
    assert.equal(call.settings.permissions.blockReadsOutsideWorkingDirectories, true);
    assert.equal(call.settings.autoMemoryEnabled, false);
    assert.equal(call.settings.includeGitInstructions, false);
    assert.deepEqual(call.settings.sandbox.network.allowedDomains, []);
    assert.ok(call.allowedTools.length && call.allowedTools.every(rule => rule.startsWith('Read(') && rule.endsWith('/' + first.sessionId + '/tool-results/**)')));
    for (const tool of ['WebFetch', 'WebSearch', 'Bash', 'PowerShell', 'Edit', 'Write', 'mcp__*', 'Read(./forbidden)']) assert.ok(call.disallowedTools.includes(tool), tool);
    for (const name of ['private', 'hidden', '.git']) assert.ok(call.disallowedTools.includes('Read(/' + claudePath(cwd) + '/' + name + ')'), name);
    assert.ok(!fs.existsSync(path.dirname(call.settingsFile)));
  }
  const settings = calls[0].settings;
  const [outputs] = settings.permissions.additionalDirectories;
  const command = settings.hooks.PreToolUse[0].hooks[0].command;
  const { permitted } = require('../src/sealed-read');
  const check = (tool_name, tool_input) => permitted({ tool_name, tool_input }, cwd, [outputs]);
  assert.ok(check('Read', { file_path: 'paper.md' }));
  assert.ok(check('Glob', { pattern: '**/*.md' }));
  assert.ok(check('Grep', { path: cwd, pattern: 'Draft' }));
  assert.ok(!check('Read', { file_path: outside }));
  assert.ok(!check('Read', { file_path: 'link' }));
  assert.ok(!check('Glob', { path: '..', pattern: '*' }));
  assert.ok(!check('Glob', { pattern: '../*' }));
  assert.ok(!check('Grep', { path: s.root, pattern: '.' }));
  const saved = path.join(outputs, 'w1.txt');
  const other = path.resolve(outputs, '../../other/tool-results');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, 'data'), 'Other session');
  for (const [file_path, expected] of [[saved, 0], [path.join(other, 'data'), 2]]) {
    const result = require('child_process').spawnSync(shellPath(), ['-c', command], {
      cwd, input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path } }), encoding: 'utf8',
    });
    assert.equal(result.status, expected, file_path + ' ' + result.stderr);
  }
});

test('sealed web adds only Claude search and fetch, keeps the file guard and resets to offline on the next request', async () => {
  const s = sandbox({}, [['w1']]);
  const { runWorker } = require('../src/core/workers');
  const { workerRequest } = require('../src/core/jobs');
  const cwd = fs.realpathSync(s.project);
  s.store.saveSettings({ allowedTools: ['Bash', 'Edit'], extraArgs: '--tools default', deniedTools: ['WebFetch(domain:blocked.example)'] });
  const req = workerRequest({ cwd, task: 'Find published work', thread: 'lit', sealed: true, web: ' true ', hide_paths: ['private'] });
  assert.ok(req.web && req.readOnly && req.isolated);
  for (const web of [true, true, false]) {
    const result = await runWorker({ ...req, web });
    assert.ok(result.ok, result.text);
  }
  const calls = s.invocations();
  assert.ok(calls[1].resume && calls[2].resume);
  const hook = (call, tool_name, tool_input) => require('node:child_process').spawnSync(shellPath(),
    ['-c', call.settings.hooks.PreToolUse[0].hooks[0].command], { cwd, input: JSON.stringify({ tool_name, tool_input }) }).status;
  for (const call of calls.slice(0, 2)) {
    assert.ok(call.strictMcp && call.args.includes('--restricted'));
    assert.deepEqual(call.mcpNames, []);
    assert.equal(call.args[call.args.indexOf('--tools') + 1], 'Read,Grep,Glob,WebSearch,WebFetch');
    assert.equal(call.permissionMode, 'dontAsk');
    assert.deepEqual(call.settings.sandbox.network.allowedDomains, []);
    assert.equal(call.settings.permissions.blockReadsOutsideWorkingDirectories, true);
    assert.deepEqual(call.allowedTools.filter(rule => !rule.endsWith('/tool-results/**)')), ['WebSearch', 'WebFetch']);
    for (const rule of ['Agent(web-fetch)', 'Bash', 'PowerShell', 'mcp__*', 'Edit', 'Write', 'WebFetch(domain:localhost)',
      'WebFetch(domain:*.local)', 'WebFetch(domain:blocked.example)', 'Read(/' + claudePath(cwd) + '/private)']) assert.ok(call.disallowedTools.includes(rule), rule);
    assert.ok(!call.disallowedTools.includes('WebFetch') && !call.disallowedTools.includes('WebSearch'));
    assert.match(call.prompt, /WebSearch and WebFetch for public sources/);
    assert.doesNotMatch(call.prompt, /Do not use external sources|HTTP\(S\) works|watch:/);
  }
  assert.equal(hook(calls[0], 'WebSearch', { query: 'topic' }), 0);
  assert.equal(hook(calls[0], 'WebFetch', { url: 'http://127.0.0.1/' }), 2);
  assert.equal(hook(calls[0], 'Bash', { command: 'echo' }), 2);
  assert.equal(hook(calls[0], 'Read', { file_path: '..' }), 2);
  assert.equal(hook(calls[0], 'Glob', { pattern: '*.md' }), 0);
  assert.equal(hook(calls[2], 'WebSearch', { query: 'topic' }), 2);
  assert.equal(hook(calls[2], 'WebFetch', { url: 'https://arxiv.org/' }), 2);
  assert.match(calls[2].prompt, /Do not use external sources/);
});

test('sealed fetch checks URL syntax, local names and every DNS answer before allowing public literature', async () => {
  const { publicUrl } = require('../src/sealed-read');
  const answers = (...ips) => async () => ips.map(address => ({ address }));
  const ok = answers('93.184.216.34', '2606:4700::1111');
  assert.equal(await publicUrl('https://arxiv.org/abs/1234.5678', ok), true);
  assert.equal(await publicUrl('http://doi.org/10.1000/example', ok), true);
  for (const url of ['file:///etc/passwd', 'file://example.org/a', 'ftp://example.org/a', 'data:text/plain,hello', 'http://printer',
    'http://LOCALHOST.', 'https://docs.localhost', 'https://wiki.local', 'http://printer.lan', 'http://host.internal.',
    'https://user:secret@example.org', 'https://example.org@10.0.0.1', 'http://192.168.1.1', 'http://127.1', 'http://0x7f000001/',
    'https://[::1]/', 'https://[::ffff:10.1.2.3]/', 'http://169.254.169.254/', 'invalid']) assert.equal(await publicUrl(url, ok), false, url);
  const site = 'https://publisher.example/article';
  for (const ip of ['0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '172.31.0.1', '192.168.0.1', '169.254.169.254',
    '224.0.0.1', '::', '::1', '::ffff:127.0.0.1', 'fd00::1', 'fe80::1', '2002:7f00:1::', '2001:db8::1']) {
    assert.equal(await publicUrl(site, answers('93.184.216.34', ip)), false, ip);
  }
  assert.equal(await publicUrl(site, answers()), false);
  assert.equal(await publicUrl(site, async () => { throw Error('DNS failed'); }), false);
});

test('a sealed handoff passes the task inline without recovery files or a watch command', async () => {
  const s = sandbox({ w1: ['too-long', 'park:10'] }, [['w1']]);
  const job = { task: 'Review the submitted files.', context: 'Check the code.', cwd: s.project, sealed: true };
  const result = await require('../src/core/workers').runWorker(job);
  assert.ok(result.ok, result.text);
  assert.ok(!result.park);
  const calls = s.invocations();
  assert.deepEqual(calls.map(c => c.behaviour), ['too-long', 'handoff', 'park:10']);
  for (const call of calls) {
    assert.ok(call.strictMcp && call.args.includes('--restricted'));
    assert.ok(call.allowedTools.every(rule => rule.endsWith('/tool-results/**)')));
  }
  assert.match(calls.at(-1).prompt, /Review the submitted files\.[\s\S]*Check the code\./);
  assert.doesNotMatch(calls.at(-1).prompt, /recovery index|Full task and dispatcher background|\.jsonl/i);
  assert.deepEqual(result.meta.sessions[0].references, []);
  assert.deepEqual(result.meta.sessions[0].transcripts, []);
});

test('sealed requests refuse write options, network and prior unsealed history', async () => {
  const { project: cwd, invocations } = sandbox({}, [['w1']]);
  const jobs = require('../src/core/jobs');
  const args = { task: 'Read', cwd, sealed: true };
  require('../src/core/memory').putThread(cwd, 'old', { isolated: true, sessionId: 'old' });
  for (const opt of [{ read_only: false }, { scope: ['src'] }, { write_paths: ['src'] }, { network: true }, { thread: 'old' }]) {
    const result = await jobs.start({ ...args, ...opt });
    assert.ok(result.isError && !result.job);
    assert.match(result.text, /sealed/i);
  }
  assert.deepEqual(invocations(), []);
  const dialogue = { task: 'Review', rounds: 1, participants: [{ role: 'a', agent: 'claude' }, { role: 'b', agent: 'claude' }] };
  for (const opt of [{ web: true, sealed: false }, { web: true, sealed: false, dialogue }, { web: 'yes' }, { web: true, network: true }]) {
    const result = await jobs.start({ ...args, ...opt });
    assert.ok(result.isError && !result.job);
    assert.match(result.text, /sealed|web must be a boolean/i);
  }
  assert.ok(!jobs.workerRequest({ ...args, web: 'false' }).web);
  const first = await jobs.workflowRequest({ ...args, dialogue, hide_paths: ['hidden'], web: true });
  assert.ok(first.sealed && first.readOnly && first.isolated && first.web);
  assert.deepEqual(first.hidePaths, ['hidden']);
  dialogue.participants[1].scope = ['src'];
  await assert.rejects(jobs.workflowRequest({ ...args, dialogue }), /sealed dialogue/);
  const { TOOLS, helpText } = require('../src/tool-defs');
  for (const name of ['relay_start', 'relay_run']) {
    const p = TOOLS.find(t => t.name === name).inputSchema.properties;
    assert.equal(p.sealed.type, 'boolean');
    assert.equal(p.web.type, 'boolean');
  }
  assert.match(helpText(), /sealed \(boolean\).*isolated and read_only/);
  assert.match(helpText(), /web \(boolean\).*Requires sealed.*WebSearch and WebFetch.*Codex/);
});

test('both launchers count argv and env in UTF-8 before spawn, identifying large parts without values', (t) => {
  sandbox({}, [['w1']]);
  const old = process.env.RELAY_CODEX_CMD;
  process.env.RELAY_CODEX_CMD = JSON.stringify([process.execPath, path.join(__dirname, 'fake-codex.js')]);
  t.after(() => { if (old == null) delete process.env.RELAY_CODEX_CMD; else process.env.RELAY_CODEX_CMD = old; });
  const { getBackend } = require('../src/core/backends');
  const secret = 'never-print-this' + '界'.repeat(140000);
  const env = { LARGE_VARIABLE: secret };
  for (const [provider, args, flag] of [
    ['claude', ['-p', '--append-system-prompt', secret], '--append-system-prompt'],
    ['codex', ['exec', '-c', 'developer_instructions=' + secret], '-c developer_instructions'],
  ]) {
    const backend = getBackend(provider);
    assert.throws(() => backend.spawn(args, { env }), e => {
      assert.equal(e.code, 'worker_spawn_size');
      assert.match(e.message, /argv \d+, env \d+, limit 819200/);
      assert.ok(e.message.includes('LARGE_VARIABLE') && e.message.includes(flag), e.message);
      assert.ok(!e.message.includes('never-print-this'));
      return true;
    });
  }
});

test('the engine cleans the Claude settings and MCP files on a rejected spawn', async (t) => {
  const s = sandbox({ w1: ['ok'] }, [['w1']]);
  const claude = require('../src/core/backends/claude');
  const original = claude.workerContext;
  let context;
  t.mock.method(claude, 'workerContext', (...args) => (context = original(...args)));
  const engine = new (require('../src/core/engine').Engine)();
  await engine.send({ prompt: 'go', cwd: s.project, workerConfig: { worker_mcp: [] }, deniedTools: ['Edit'], appendSystemPrompt: 'x'.repeat(830000) });
  assert.equal(engine.lastError?.code, 'worker_spawn_size');
  assert.equal(s.invocations().length, 0);
  assert.ok(!fs.existsSync(path.dirname(context.mcpFile)));
});

test('records saved before providers existed are Claude\'s: accounts and threads', () => {
  const s = sandbox({}, [['w1']]);
  const { providerOf } = require(`${SRC}/core/backends`);
  assert.equal(s.store.newAccount('x', '/tmp/x').provider, 'claude', 'new accounts say so');
  // an accounts.json written by an older Relay: no provider field, and loading it does not rewrite it
  const file = path.join(process.env.RELAY_HOME, 'accounts.json');
  const old = [{ name: 'old', configDir: path.join(s.root, 'home', 'accounts', 'old'), email: '', plan: '', blockedUntil: 0, blockedReason: '', needsLogin: false, lastUsed: 0, desktop: false }];
  fs.writeFileSync(file, JSON.stringify(old));
  const loaded = s.store.load();
  assert.equal(loaded[0].provider, undefined);
  assert.equal(providerOf(loaded[0]), 'claude');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), old, 'the file is left as it was');
  assert.equal(providerOf(null), 'claude');
  assert.equal(providerOf({ provider: '' }), 'claude');
  assert.equal(providerOf({ provider: 'codex' }), 'codex');
});

test('a thread saved without a provider resumes on Claude, and a new thread records its provider', async () => {
  const s = sandbox({ w1: ['ok', 'ok'] }, [['lead', { desktop: true }], ['w1']]);
  const memory = require(`${SRC}/core/memory`);
  const { runWorker } = require(`${SRC}/core/workers`);
  const first = await runWorker({ task: 'one', cwd: s.project, thread: 't' });
  assert.equal(first.ok, true);
  assert.equal(memory.getThread(s.project, 't').provider, 'claude');
  // as an older Relay would have saved it
  const f = path.join(memory.projectDir(s.project), 'threads.json');
  const all = JSON.parse(fs.readFileSync(f, 'utf8'));
  delete all.t.provider;
  fs.writeFileSync(f, JSON.stringify(all));
  const second = await runWorker({ task: 'two', cwd: s.project, thread: 't' });
  assert.equal(second.ok, true);
  assert.equal(s.invocations()[1].resume, first.sessionId, 'it resumed the same Claude session');
  assert.equal(memory.getThread(s.project, 't').provider, 'claude');
});

test('failover on a limit never moves a session to an account of another provider', async () => {
  // 'other' is ready, least used and listed first, but runs a different CLI: it must never be picked.
  const s = sandbox({ w1: ['limit:2', 'ok'], other: ['ok'] }, [['other', { provider: 'otherprov' }], ['w1']]);
  const { Engine } = require(`${SRC}/core/engine`);
  const engine = new Engine();
  await engine.send({ prompt: 'job' });
  assert.equal(engine.status, 'idle');
  const used = s.invocations().map((i) => i.account);
  assert.deepEqual(used, ['w1', 'w1'], 'it waited for w1 to reset instead of switching provider');
  assert.ok(!used.includes('other'));
  assert.equal(engine.account, 'w1');
});

test('worker runs: another provider\'s account is neither picked nor a failover target', async () => {
  const s = sandbox({ w1: ['limit:3600'], other: ['ok'] }, [['lead', { desktop: true }], ['other', { provider: 'otherprov' }], ['w1']]);
  const { runWorker } = require(`${SRC}/core/workers`);
  const named = await runWorker({ task: 'job', cwd: s.project, account: 'other' });
  assert.equal(named.code, 'bad_request', 'an account of another provider never matches a Claude job');
  assert.deepEqual(s.invocations(), []);
  const r = await runWorker({ task: 'job', cwd: s.project, account: 'other', accountFallback: true });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'workers_limited', 'its only Claude worker is limited: it reports instead of using the other provider');
  assert.deepEqual(s.invocations().map((i) => i.account), ['w1']);

  s.store.save(s.store.load().filter((a) => a.name !== 'w1'));
  const none = await runWorker({ task: 'job', cwd: s.project });
  assert.equal(none.code, 'no_workers', 'an account of another provider does not count as a Claude worker');
  assert.deepEqual(s.invocations().map((i) => i.account), ['w1']);
});

test('a thread recorded on an unknown provider is never resumed by a Claude account', async () => {
  const s = sandbox({ w1: ['ok'] }, [['lead', { desktop: true }], ['w1']]);
  const memory = require(`${SRC}/core/memory`);
  memory.putThread(s.project, 'x', { sessionId: 'foreign-session', account: 'gone', provider: 'otherprov', title: 'x' });
  const { runWorker } = require(`${SRC}/core/workers`);
  const r = await runWorker({ task: 'more', cwd: s.project, thread: 'x' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'no_workers');
  assert.deepEqual(s.invocations(), [], 'nothing was started');
});

test('a queued job records both signed-in failures and finishes with an environment action', async () => {
  const s = sandbox({ w1: ['auth'], w2: ['auth'] }, [['w1'], ['w2']]);
  const jobs = require('../src/core/jobs');
  const started = await jobs.start({ task: 'check the project', cwd: s.project, then: { task: 'report' } });
  assert.ok(started.job, started.text);
  const id = started.job.id;
  await require('./helpers/timing').until(() => jobs.read(id)?.state === 'failed');
  const job = jobs.read(id);
  assert.equal(job.code, 'job_auth_env');
  assert.deepEqual(job.authFailures.map((f) => f.account), ['w1', 'w2']);
  assert.ok(job.authFailures.every((f) => f.reason === 'auth error in job environment, account login OK'));
  assert.match(jobs.needsAction(job).join(' '), /check its environment/);
  assert.ok(s.store.load().every((a) => !a.needsLogin));
});
