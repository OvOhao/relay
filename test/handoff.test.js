'use strict';
// Context handoff for long threads: a thread whose session is nearly full (proactive, from the usage the stream
// reports) or that fails with the context-limit error (reactive) continues in a new session that gets a handoff note.
// Driven with the fake Claude CLI (FAKE_CONTEXT reports the context size; RELAY_HANDOFF prompts get a note).
const test = require('node:test');
const assert = require('node:assert/strict');
const WAIT_SEC = require('./helpers/timing').sec(90); // relay_wait's ceiling: it returns as soon as the job is ready
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const FAKE_CLAUDE = path.join(__dirname, 'fake-claude.js');
const SRC = path.join(__dirname, '..', 'src');

function sandbox(plan = {}, { minuteMs = 200 } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-handoff-test-')));
  Object.assign(process.env, {
    RELAY_HOME: path.join(root, 'home'), RELAY_HUB: path.join(root, 'hub'), FAKE_STATE: path.join(root, 'state'),
    FAKE_PLAN: JSON.stringify(plan), RELAY_CLAUDE_CMD: JSON.stringify([process.execPath, FAKE_CLAUDE]),
    RELAY_TICK: '0.05', RELAY_SLACK: '0', RELAY_PARK_MINUTE_MS: String(minuteMs), RELAY_PARK_STEP_MS: '100',
  });
  for (const k of ['RELAY_TAKEOVER', 'FAKE_DELAY_MS', 'FAKE_REPORT', 'FAKE_TOOLS', 'FAKE_CONTEXT', 'FAKE_CONTEXT_WINDOW', 'FAKE_SIDE_WINDOW', 'FAKE_HANDOFF_TOOL', 'FAKE_HANDOFF_TOOL_RUNS', 'FAKE_HANDOFF_LONG', 'FAKE_HANDOFF_FAIL', 'FAKE_TRANSCRIPTS', 'FAKE_CONTEXT_START', 'RELAY_MAX_WAKES']) delete process.env[k];
  fs.mkdirSync(process.env.FAKE_STATE, { recursive: true });
  fs.mkdirSync(process.env.RELAY_HUB, { recursive: true });
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const store = require(`${SRC}/core/store`);
  store.save([['lead', { desktop: true }], ['w1']].map(([n, extra = {}]) => ({ ...store.newAccount(n, path.join(root, 'home', 'accounts', n), `${n}@x.com`), ...extra })));
  store.saveSettings({ jobsPerWorker: 0 });
  const invocations = () => {
    const f = path.join(process.env.FAKE_STATE, 'invocations.jsonl');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  };
  return { root, project, store, invocations };
}
function addWorker(s) {
  s.store.save([...s.store.load(), s.store.newAccount('w2', path.join(s.root, 'home', 'accounts', 'w2'))]);
}
const workers = () => require(`${SRC}/core/workers`);
const memory = () => require(`${SRC}/core/memory`);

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

test('backend: context size from assistant usage, the window from the result; "Prompt is too long" is a context limit, not a usage limit', () => {
  const be = require(`${SRC}/core/backends/claude`);
  const parse = require(`${SRC}/core/parse`);
  const acct = { name: 'w1' };
  const items = be.parseEvent({ type: 'assistant', message: { usage: { input_tokens: 5, cache_creation_input_tokens: 1000, cache_read_input_tokens: 139000 }, content: [{ type: 'text', text: 'hi' }] } }, acct);
  assert.deepEqual(items[0], { kind: 'context', account: 'w1', tokens: 140005 });
  assert.equal(be.parseEvent({ type: 'assistant', parent_tool_use_id: 'x', message: { usage: { input_tokens: 9 }, content: [] } }, acct).length, 0, 'a sub-agent\'s context is its own');
  const res = be.parseEvent({ type: 'result', is_error: false, modelUsage: { 'claude-x': { contextWindow: 1000000 } } }, acct);
  assert.deepEqual(res[0], { kind: 'context', account: 'w1', window: 1000000, windows: { 'claude-x': 1000000 } });
  // the shape a real 2.1.32x haiku run gave (live probe): the last call's input is 2 + 3164 + 26146; window 1M
  const live = be.parseEvent({ type: 'assistant', message: { usage: { input_tokens: 2, cache_creation_input_tokens: 3164, cache_read_input_tokens: 26146, output_tokens: 3 }, content: [] } }, acct);
  assert.deepEqual(live[0], { kind: 'context', account: 'w1', tokens: 29312 });
  const two = be.parseEvent({ type: 'result', is_error: false, modelUsage: { 'claude-haiku-5-5': { inputTokens: 4, contextWindow: 1000000 }, 'claude-small': { contextWindow: 200000 } } }, acct);
  assert.deepEqual(two[0].windows, { 'claude-haiku-5-5': 1000000, 'claude-small': 200000 }, 'each model\'s window: Relay takes the session model\'s');
  assert.equal(parse.looksLikeContextLimit('prompt is too long: 1012345 tokens > 1000000 maximum'), true);
  assert.equal(parse.looksLikeContextLimit('Input is too long for requested model.'), true);
  assert.equal(be.outcome({ sid: 's', result: { is_error: true, result: 'Prompt is too long' } }).code, 'context_limit');
  assert.equal(be.outcome({ sid: 's', result: { is_error: true, result: 'Context limit reached · /compact or /clear to continue' } }).code, 'context_limit');
  assert.equal(be.outcome({ sid: 's', result: { is_error: true, result: "You've hit your session limit · resets 3pm" } }).kind, 'limited');
  assert.equal(parse.looksLikeContextLimit('input length and `max_tokens` exceed context limit: 190000 + 32000 > 200000'), true);
  assert.equal(parse.looksLikeContextLimit('all good'), false);
});

test('proactive: a thread over 70% of its window is handed off before the next call; the chain of sessions is kept', async () => {
  const s = sandbox({ w1: ['ok'] });
  process.env.FAKE_CONTEXT = '150000'; // 75% of the 200k window the fake reports
  const first = await workers().runWorker({ task: 'build the parser', cwd: s.project, thread: 'long' });
  assert.equal(first.ok, true, first.text);
  const t1 = memory().getThread(s.project, 'long');
  assert.deepEqual([t1.context.tokens, t1.context.window, t1.context.sessionId], [150000, 200000, first.sessionId]);
  const sessA = first.sessionId;

  process.env.FAKE_CONTEXT = '20000';
  const second = await workers().runWorker({ task: 'now add error recovery', cwd: s.project, thread: 'long' });
  assert.equal(second.ok, true, second.text);
  const inv = s.invocations();
  assert.deepEqual(inv.map((i) => i.behaviour), ['ok', 'handoff', 'ok']);
  assert.equal(inv[1].resume, sessA, 'the note is asked from the old session');
  for (const key of ['permissionMode', 'allowedTools', 'disallowedTools', 'appendSystem', 'extra']) assert.deepEqual(inv[1][key], inv[0][key], key);
  assert.match(inv[1].prompt, /^RELAY_HANDOFF/);
  assert.equal(inv[2].resume, null, 'the work continues in a NEW session');
  assert.match(inv[2].prompt, /## Handoff from this thread's previous session \(handoff 1\)/);
  assert.match(inv[2].prompt, new RegExp(`FAKE HANDOFF NOTE from ${sessA}`), 'the note is in the new session\'s first prompt');
  assert.match(inv[2].prompt, /## Task\nnow add error recovery/, 'together with the new task');
  assert.match(inv[2].prompt, /You are a worker agent dispatched by Relay/, 'a full first prompt, not a follow-up');
  assert.notEqual(second.sessionId, sessA);
  assert.match(second.text, /handed off \(1\)/);
  assert.match(second.text, /Context handoff 1 \(the session was at 75% \(150k of 200k tokens\) of its context window\): the old session wrote a handoff note/);

  const t2 = memory().getThread(s.project, 'long');
  assert.equal(t2.sessionId, second.sessionId);
  assert.equal(t2.handoffs, 1);
  assert.equal(t2.sessions.length, 1);
  assert.equal(t2.sessions[0].id, sessA);
  assert.equal(t2.sessions[0].reason, 'proactive');
  assert.equal(t2.sessions[0].tokens, 150000);
  assert.ok(t2.sessions[0].note.startsWith(path.join(process.env.RELAY_HOME, '.relay-handoff')), 'the note lives under Relay\'s home');
  assert.ok(t2.sessions[0].note.endsWith(`${path.sep}long-1.md`));
  assert.match(fs.readFileSync(t2.sessions[0].note, 'utf8'), /FAKE HANDOFF NOTE/);
  assert.ok(!fs.existsSync(path.join(s.project, '.relay-handoff')), 'nothing is written into the project');
  assert.equal(t2.context.tokens, 20000);

  // below the threshold: the new session simply continues
  const third = await workers().runWorker({ task: 'small fix', cwd: s.project, thread: 'long' });
  assert.equal(s.invocations().at(-1).resume, second.sessionId);
  assert.doesNotMatch(third.text, /Context handoff/);

  // over it again: a second handoff, the chain grows
  process.env.FAKE_CONTEXT = '160000';
  await workers().runWorker({ task: 'more', cwd: s.project, thread: 'long' });
  process.env.FAKE_CONTEXT = '1000';
  const fifth = await workers().runWorker({ task: 'last', cwd: s.project, thread: 'long' });
  const t3 = memory().getThread(s.project, 'long');
  assert.equal(t3.handoffs, 2);
  assert.deepEqual(t3.sessions.map((x) => x.id), [sessA, second.sessionId]);
  assert.ok(fs.existsSync(path.join(path.dirname(t2.sessions[0].note), 'long-2.md')));
  assert.match(fifth.text, /handed off \(2\)/);
  const status = workers().statusText(s.project);
  assert.match(status, /"long" \([^)]*\) · handed off \(2\) · context 1%/);
});

test('the threshold is a setting; the window comes from the stream when it says so', async () => {
  const s = sandbox({ w1: ['ok'] });
  s.store.saveSettings({ handoffAt: 0.9 });
  process.env.FAKE_CONTEXT = '150000';
  await workers().runWorker({ task: 'a', cwd: s.project, thread: 't' });
  await workers().runWorker({ task: 'b', cwd: s.project, thread: 't' });
  assert.deepEqual(s.invocations().map((i) => i.behaviour), ['ok', 'ok'], '75% is under 90%: no handoff');
  process.env.FAKE_CONTEXT_WINDOW = '160000'; // a smaller model window: 150k is now 94%
  await workers().runWorker({ task: 'c', cwd: s.project, thread: 't' });
  await workers().runWorker({ task: 'd', cwd: s.project, thread: 't' });
  assert.deepEqual(s.invocations().map((i) => i.behaviour), ['ok', 'ok', 'ok', 'handoff', 'ok']);
});

test('reactive: a call that fails with "Prompt is too long" is handed off and run again in a new session', async () => {
  const s = sandbox({ w1: ['ok', 'too-long', 'ok'] });
  const first = await workers().runWorker({ task: 'step one', cwd: s.project, thread: 'r' });
  const out = await workers().runWorker({ task: 'step two', cwd: s.project, thread: 'r' });
  assert.equal(out.ok, true, out.text);
  const inv = s.invocations();
  assert.deepEqual(inv.map((i) => i.behaviour), ['ok', 'too-long', 'handoff', 'ok']);
  assert.equal(inv[1].resume, first.sessionId);
  assert.equal(inv[2].resume, first.sessionId);
  assert.equal(inv[3].resume, null);
  assert.match(inv[3].prompt, /FAKE HANDOFF NOTE/);
  assert.match(inv[3].prompt, /## Task\nstep two/);
  assert.match(out.text, /Context handoff 1 \(the session ran out of context during the run\)/);
  const t = memory().getThread(s.project, 'r');
  assert.equal(t.sessions[0].reason, 'reactive');
  assert.equal(t.sessions[0].noteBy, 'worker');
});

test('reactive, and the old session cannot write a note: Relay builds one from the thread\'s reports and ledger', async () => {
  const s = sandbox({ w1: ['ok', 'too-long', 'ok'] });
  await workers().runWorker({ task: 'step one', cwd: s.project, thread: 'r', title: 'Parser step one' });
  process.env.FAKE_HANDOFF_FAIL = '1';
  const out = await workers().runWorker({ task: 'step two', cwd: s.project, thread: 'r' });
  assert.equal(out.ok, true, out.text);
  const inv = s.invocations();
  assert.deepEqual(inv.map((i) => i.behaviour), ['ok', 'too-long', 'handoff', 'ok']);
  const p = inv[3].prompt;
  assert.match(p, /# Handoff note \(built by Relay: the previous session could not write one\)/);
  assert.match(p, /## Last result Relay recorded for this thread\n.*split \*\*parseExpr\*\*/, 'the thread\'s stored report');
  assert.match(p, /## Ledger entries of this thread/);
  assert.match(p, /Working on it, reading more files/, 'and what the failed run said last');
  assert.match(out.text, /the old session could not write a note, so Relay built one/);
  assert.equal(memory().getThread(s.project, 'r').sessions[0].noteBy, 'relay');
});

test('a parked job whose session is full is handed off at its wake; poll shows "handed off (1)"', async () => {
  // park:5 at 2 s a minute: parked 10 s, so relay_wait sees the park before the wake on a loaded machine too
  const s = sandbox({ w1: ['park:5', 'ok'] }, { minuteMs: 2000 });
  process.env.FAKE_CONTEXT = '180000';
  const jobs = require(`${SRC}/core/jobs`);
  const started = await toolCall('relay_start', { task: 'launch the long run', cwd: s.project, title: 'Long run' });
  const id = started.text.match(/Started job ([a-z0-9-]+)/)[1];
  const parked = await toolCall('relay_wait', { job_ids: [id], timeout_sec: WAIT_SEC });
  assert.match(parked.text, /PARKED/, parked.text);
  const rec = jobs.read(id);
  assert.equal(rec.context.tokens, 180000);
  const done = await toolCall('relay_wait', { detail: 'full', job_ids: [id], timeout_sec: WAIT_SEC });
  assert.match(done.text, new RegExp(`Job ${id} · DONE`), done.text);
  assert.match(done.text, /handed off \(1\)/);
  const inv = s.invocations();
  assert.deepEqual(inv.map((i) => i.behaviour), ['park:5', 'handoff', 'ok']);
  assert.equal(inv[1].resume, rec.sessionId);
  assert.equal(inv[2].resume, null);
  assert.match(inv[2].prompt, /FAKE HANDOFF NOTE/);
  assert.match(inv[2].prompt, /Scheduled check \(wake 1 of the job\)/, 'the new session gets the scheduled check');
  assert.match(inv[2].prompt, /launch the long run/, 'and the job\'s original task');
  const fin = jobs.read(id);
  assert.equal(fin.handoffs, 1);
  assert.deepEqual(fin.handoffMetrics.intervals, [{ calls: 2, noteChars: fs.readFileSync(fin.sessions[0].note, 'utf8').trimEnd().length }]);
  assert.equal(fin.wakeLog[0].sessionMode, 'fresh');
  assert.equal(fin.wakeLog[0].contextTokens, 180000);
  assert.equal(fin.sessions[0].id, rec.sessionId);
  assert.ok(fin.sessions[0].note.endsWith(`job-${id}-1.md`));
  const poll = await toolCall('relay_poll', { detail: 'full', job_ids: [id] });
  assert.match(poll.text, /Job handoffs: 1 · #1: 2 work calls, \d+ note chars/);
  assert.match(poll.text, /handed off \(1\)/);
});

test('the context window is the session model\'s, not a larger one another model in the run reported', async () => {
  const s = sandbox({ w1: ['ok'] });
  process.env.FAKE_CONTEXT = '150000';
  process.env.FAKE_SIDE_WINDOW = '1000000';
  const r = await workers().runWorker({ task: 'build the parser', cwd: s.project, thread: 'win' });
  assert.equal(r.ok, true, r.text);
  const t = memory().getThread(s.project, 'win');
  assert.equal(t.context.window, 200000, JSON.stringify(t.context));
  assert.equal(t.context.tokens, 150000);
});

test('a tool round completes before a mid-run handoff at the absolute cap', async () => {
  for (const [tokens, isolated] of [[159999, false], [160000, false], [160001, true]]) {
    const s = sandbox({ w1: [tokens < 160000 ? 'tool-round' : 'tool-round:stop', 'ok'] });
    addWorker(s);
    // a first run learns its window only from its result event: until then the contextWindow setting counts
    s.store.saveSettings({ contextWindow: 1000000 });
    Object.assign(process.env, { FAKE_TRANSCRIPTS: '1', FAKE_CONTEXT: String(tokens), FAKE_CONTEXT_START: '20000', FAKE_CONTEXT_WINDOW: '1000000' });
    const out = await workers().runWorker({ task: 'check parser', cwd: s.project, thread: 'parser', isolated, account: 'w1', model: 'sonnet' });
    assert.ok(out.ok, out.text);
    const inv = s.invocations();
    assert.ok(inv.every(i => i.account === 'w1' && i.model === 'sonnet'));
    // the stop is a PostToolUse hook, armed only at the cap: no --max-turns, no CLI restart below it
    assert.ok(inv.every(i => !(i.extra || []).includes('--max-turns')));
    assert.ok(inv[0].settings.hooks.PostToolUse.length, 'the stop hook is in the run\'s settings');
    if (tokens < 160000) {
      assert.deepEqual(inv.map(i => i.behaviour), ['tool-round']);
      assert.match(out.text, /FAKE OK after the tool round/);
    } else {
      assert.deepEqual(inv.map(i => i.behaviour), ['tool-round:stop', 'handoff', 'ok']);
      const [old] = memory().getThread(s.project, 'parser').sessions;
      const note = fs.readFileSync(old.note, 'utf8');
      assert.ok(old.transcripts.length);
      if (isolated) {
        assert.match(old.transcripts[0], /tool-results/);
        assert.equal(fs.readFileSync(old.transcripts[0], 'utf8'), fs.readFileSync(old.transcripts[1], 'utf8'));
      }
      assert.ok(old.transcripts.every(p => fs.existsSync(p) && note.includes(p)));
      assert.ok(inv[2].prompt.includes(`Details from the previous session are in ${old.transcripts[0]}; grep it for specifics instead of guessing.`));
      assert.match(note, /check-parser \(exit 7\)/);
      for (const label of ['Files touched', 'Run ids', 'Decisions made', 'Open items']) assert.ok(note.includes(label));
      assert.equal(inv[1].resume, old.id);
      assert.equal(inv[2].resume, null);
    }
  }
});

test('fresh wakes require both a large context and an expired idle interval', async () => {
  for (const [tokens, idle, fresh] of [[80000, 61, false], [80001, 59, false], [80001, 61, true]]) {
    const s = sandbox({ w1: ['ok'] });
    Object.assign(process.env, { FAKE_TRANSCRIPTS: '1', FAKE_CONTEXT: String(tokens) });
    addWorker(s);
    const task = 'launch the parser experiment';
    const permissions = { scope: ['output'], writePaths: ['output/**'], hidePaths: ['secret'], isolated: true };
    const first = await workers().runWorker({ ...permissions, task, cwd: s.project, thread: 'p', account: 'w1', model: 'sonnet' });
    const thread = memory().getThread(s.project, 'p');
    const wake = { ...thread, watch: true, context: { ...thread.context, at: Date.now() - idle * 60000 }, wokeAt: Date.now(),
      jobId: 'parser', why: 'probe changed', report: 'Last result from the parser.', parkCheck: 'collect parser output', probeOut: 'parser: done' };
    const out = await workers().runWorker({ ...permissions, task, cwd: s.project, wake: { ...wake, account: 'w2' }, account: 'w1', model: 'sonnet' });
    assert.ok(out.ok, out.text);
    const inv = s.invocations();
    assert.equal(inv.length, 2);
    assert.ok(inv.every(i => i.account === 'w1' && i.model === 'sonnet'));
    assert.match(inv[1].prompt, /Relay holds the scope lock/);
    assert.equal(inv[1].permissionMode, inv[0].permissionMode);
    for (const rule of inv[0].allowedTools.filter(r => /^(Edit|Write)\(/.test(r))) assert.ok(inv[1].allowedTools.includes(rule), rule);
    assert.ok(inv[1].allowedTools.some(r => r.startsWith('Write(') && r.includes('output')));
    assert.ok(inv[1].disallowedTools.some(r => r.startsWith('Read(') && r.includes('secret')));
    assert.ok(!inv[1].disallowedTools.includes('Write'));
    assert.equal(out.meta.isolated, true);
    assert.equal(inv[1].resume, fresh ? null : first.sessionId);
    assert.equal(out.meta.wakeTiming.contextTokens, tokens);
    assert.equal(out.meta.wakeTiming.sessionMode, fresh ? 'fresh' : 'resumed');
    if (fresh) for (const part of [task, wake.report, wake.parkCheck, wake.probeOut, wake.why, '.jsonl']) assert.ok(inv[1].prompt.includes(part), part);
  }
});

test('handoff and wake settings validate writes and recover from invalid settings.json values', () => {
  const s = sandbox();
  for (const [key, value] of [['handoffAtTokens', 160000], ['wakeFreshAfterMin', 60]]) {
    assert.equal(s.store.loadSettings()[key], value);
    for (const invalid of [-1, 0, 1.2, 'yes', null]) assert.throws(() => s.store.saveSettings({ [key]: invalid }), /positive whole number/);
    s.store.saveSettings({ [key]: 5 });
    assert.equal(s.store.loadSettings()[key], 5);
    const file = path.join(process.env.RELAY_HOME, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ [key]: -9 }));
    assert.equal(s.store.loadSettings()[key], value);
  }
});

test('a cold parked job keeps its recovery plan and wake mode in the job record', async () => {
  // park:30 at 1 s a minute: the wake is 30 s away, room for the test to age the context first on a loaded machine
  const s = sandbox({ w1: ['park:30', 'ok'] }, { minuteMs: 1000 });
  Object.assign(process.env, { FAKE_CONTEXT: '90000', FAKE_TRANSCRIPTS: '1' });
  const jobs = require(`${SRC}/core/jobs`);
  addWorker(s);
  const parked = await toolCall('relay_run', { task: 'track parser run', cwd: s.project, account: 'w1', model: 'sonnet' });
  const id = parked.text.match(/Job ([a-z0-9-]+)/)[1];
  assert.match(parked.text, /PARKED/);
  let stillParked = false;
  const job = jobs.update(id, cur => { stillParked = cur.state === 'parked' && !cur.wakes; return { ...cur, context: { ...cur.context, at: Date.now() - 61 * 60000 } }; });
  assert.ok(stillParked, 'the context was aged before the wake started');
  const done = await toolCall('relay_wait', { job_ids: [id], timeout_sec: WAIT_SEC });
  assert.match(done.text, /DONE/, done.text);
  assert.deepEqual([job.pinnedAccount, job.pinnedModel, job.fromRun], ['w1', 'sonnet', true]);
  assert.ok(s.invocations().every(i => i.account === 'w1' && i.model === 'sonnet'));
  const [event] = jobs.read(id).wakeLog;
  assert.equal(event.sessionMode, 'fresh');
  assert.equal(event.contextTokens, 90000);
  assert.deepEqual(s.invocations().map(i => i.behaviour), ['park:30', 'ok']);
  assert.ok(s.invocations()[1].prompt.includes(job.parkCheck));
});

test('a fresh session that starts at the cap is not stopped again (no handoff loop); a user hook stop is not Relay\'s', async () => {
  const s = sandbox({ w1: ['tool-round:stop', 'tool-round'] });
  Object.assign(process.env, { FAKE_TRANSCRIPTS: '1', FAKE_CONTEXT: '170000', FAKE_CONTEXT_START: '20000', FAKE_CONTEXT_WINDOW: '1000000' });
  const out = await workers().runWorker({ task: 'check parser', cwd: s.project, thread: 'loop' });
  assert.ok(out.ok, out.text);
  assert.deepEqual(s.invocations().map(i => i.behaviour), ['tool-round:stop', 'handoff', 'tool-round']);
  assert.match(out.text, /FAKE OK after the tool round/);
  assert.equal(memory().getThread(s.project, 'loop').handoffs, 1);
});

test('the stop hook only fires once Relay has written its stop file', (t) => {
  const { stopHook, buildArgs } = require(`${SRC}/core/backends/claude`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay stop '"));
  const f = path.join(dir, 'stop');
  const hook = stopHook(f).hooks[0];
  if (process.platform === 'win32') {
    assert.equal(hook.shell, 'bash');
    assert.equal(hook.onFailure, 'block');
  }
  const run = () => require('child_process').execFileSync(require('../src/core/shell').shellPath(), ['-c', hook.command], { encoding: 'utf8' });
  assert.equal(run(), '');
  assert.ok(!fs.existsSync(`${f}.fired`));
  fs.writeFileSync(f, '');
  assert.equal(JSON.parse(run()).continue, false);
  assert.ok(fs.existsSync(`${f}.fired`));
  const context = {};
  const args = buildArgs({ context, stopFile: f, isolated: true, hidePaths: [] });
  t.after(context.cleanup);
  const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1]));
  assert.equal(settings.hooks.PostToolUse.length, 1);
  assert.equal(settings.autoMemoryEnabled, false, 'other settings are kept');
  assert.ok(!args.includes('--max-turns'));
  assert.ok(!buildArgs({}).includes('--settings'), 'no hook without a stop file');
  // noTools: a PreToolUse hook that denies every call, before the user's own PreToolUse hooks
  const note = { settings: { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [] }] } } };
  const noteArgs = buildArgs({ noTools: true, context: note });
  t.after(note.cleanup);
  const nt = JSON.parse(fs.readFileSync(noteArgs[noteArgs.indexOf('--settings') + 1]));
  assert.equal(nt.hooks.PreToolUse.length, 2);
  const deny = JSON.parse(require('child_process').execFileSync(require('../src/core/shell').shellPath(), ['-c', nt.hooks.PreToolUse[0].hooks[0].command], { encoding: 'utf8' }));
  assert.equal(deny.hookSpecificOutput.permissionDecision, 'deny');
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
});

test('a continuation bounds long notes and tasks and preserves full task access', async () => {
  const s = sandbox({ w1: ['tool-round:stop', 'ok'] });
  Object.assign(process.env, { FAKE_CONTEXT: '160000', FAKE_CONTEXT_START: '20000', FAKE_HANDOFF_LONG: '1' });
  const task = 'Fix parser. ' + 'irrelevant detail '.repeat(200) + '\n## Constraints\nPreserve UTF-8.\n## Examples\n' + 'long example '.repeat(200) + 'Keep the public API.';
  const out = await workers().runWorker({ task, context: 'unique dispatcher background', cwd: s.project, thread: 'bounded' });
  assert.ok(out.ok, out.text);
  const [work, handoff, fresh] = s.invocations();
  for (const key of ['permissionMode', 'allowedTools', 'disallowedTools', 'appendSystem', 'extra']) assert.deepEqual(handoff[key], work[key], key);
  assert.doesNotMatch(fresh.prompt, /## Project ledger|unique dispatcher background|oversized section/);
  assert.match(fresh.prompt, /Fix parser/);
  assert.match(fresh.prompt, /Keep the public API/);
  assert.match(fresh.prompt, /Preserve UTF-8/);
  assert.match(fresh.prompt, /## Next step/);
  assert.ok(fresh.prompt.length < 16000);
  const file = fresh.prompt.match(/Full task and dispatcher background: (.+)/)[1];
  assert.equal(fs.readFileSync(file, 'utf8'), task + '\n\nunique dispatcher background');
  const note = fs.readFileSync(out.meta.sessions[0].note, 'utf8');
  assert.ok(note.length <= 8000);
  assert.match(note, /## Recovery index/);
  // the section left out is kept in full on disk, and the continuation may read it
  const full = note.match(/Full handoff note \(some sections are left out below\): (.+)/)[1];
  assert.match(fs.readFileSync(full, 'utf8'), /oversized section/);
  assert.ok(fresh.allowedTools.includes('Read(/' + require('../src/core/paths').claudePath(full) + ')'), 'readable by the new session');
  assert.ok(out.meta.handoffMetrics.intervals[0].calls > 0);
});

test('a handoff turn refuses every tool call before it runs (PreToolUse deny), with the work turn\'s tools; its note is kept', async () => {
  const s = sandbox({ w1: ['tool-round:stop', 'ok'] });
  Object.assign(process.env, { FAKE_CONTEXT: '160000', FAKE_CONTEXT_START: '20000', FAKE_HANDOFF_TOOL: '1' });
  const out = await workers().runWorker({ task: 'fix parser', cwd: s.project });
  const [work, handoff, fresh] = s.invocations();
  for (const key of ['permissionMode', 'allowedTools', 'disallowedTools']) assert.deepEqual(handoff[key], work[key], `${key}: same as the work turn (the prompt cache matches)`);
  assert.ok(!(work.settings?.hooks?.PreToolUse), 'the work turn has no deny hook');
  assert.equal(handoff.settings.hooks.PreToolUse[0].matcher, '*');
  assert.ok(!fs.existsSync(path.join(process.env.FAKE_STATE, 'handoff-tool-ran')), 'the tool did not run');
  assert.equal(out.meta.sessions[0].noteBy, 'worker');
  assert.match(fresh.prompt, /FAKE HANDOFF NOTE/);
});

test('a handoff turn whose tool call ran anyway (not refused) uses the Relay fallback', async () => {
  const s = sandbox({ w1: ['tool-round:stop', 'ok'] });
  Object.assign(process.env, { FAKE_CONTEXT: '160000', FAKE_CONTEXT_START: '20000', FAKE_HANDOFF_TOOL: '1', FAKE_HANDOFF_TOOL_RUNS: '1' });
  const out = await workers().runWorker({ task: 'fix parser', cwd: s.project });
  assert.equal(out.meta.sessions[0].noteBy, 'relay');
  assert.doesNotMatch(s.invocations()[2].prompt, /FAKE HANDOFF NOTE/);
});

test('a handoff right after RELAY_NEED_WRITE was granted: the new session is told it holds the lock, not that it is read-only', async () => {
  // seen in practice: the write turn hit the handoff cap, and the new session's prompt
  // still said "read-only ... end with RELAY_NEED_WRITE", so it asked again and the job ended without writing
  const s = sandbox({ w1: ['ok', 'needwrite', 'tool-round:stop', 'ok'] });
  s.store.saveSettings({ jobsPerWorker: 0, folderLock: true, permissionMode: 'auto' });
  const first = await workers().runWorker({ task: 'launch the parser run', cwd: s.project, thread: 'nw' });
  assert.ok(first.ok, first.text);
  Object.assign(process.env, { FAKE_CONTEXT: '170000', FAKE_CONTEXT_START: '20000', FAKE_CONTEXT_WINDOW: '1000000' });
  const thread = memory().getThread(s.project, 'nw');
  const wake = { ...thread, watch: true, wokeAt: Date.now(), jobId: 'nw', why: 'probe changed', report: 'Launched.', parkCheck: 'collect parser output' };
  const out = await workers().runWorker({ task: 'launch the parser run', cwd: s.project, wake });
  assert.ok(out.ok, out.text);
  assert.deepEqual(s.invocations().map(i => i.behaviour), ['ok', 'needwrite', 'tool-round:stop', 'handoff', 'ok']);
  const [, check, granted, , fresh] = s.invocations();
  assert.match(check.prompt, /starts read-only/);
  assert.ok(check.disallowedTools.includes('Edit'));
  assert.equal(granted.prompt, require(`${SRC}/core/park`).WRITE_GRANTED);
  assert.match(fresh.prompt, /Handoff from this thread's previous session/);
  assert.doesNotMatch(fresh.prompt, /starts read-only|end your reply with the single line RELAY_NEED_WRITE/);
  assert.match(fresh.prompt, /Relay holds the scope lock/);
  assert.equal(fresh.permissionMode, 'auto');
  assert.ok(!(fresh.disallowedTools || []).includes('Edit'));
  assert.equal(out.meta.wakeTiming.needWrite, true);
});

test('thread continuation and pipeline steps retain explicit pins until overridden', async () => {
  const s = sandbox();
  addWorker(s);
  const jobs = require(`${SRC}/core/jobs`);
  async function start(args) {
    const started = await toolCall('relay_start', { cwd: s.project, thread: 'parser', task: 'check parser', ...args });
    const id = started.text.match(/Started job ([a-z0-9-]+)/)?.[1];
    assert.ok(id, started.text);
    const queued = jobs.read(id);
    const continuation = jobs.workerRequest({ cwd: s.project, thread: 'parser' });
    assert.deepEqual([continuation.account, continuation.model], [queued.pinnedAccount, queued.pinnedModel]);
    const done = await toolCall('relay_wait', { job_ids: [id], timeout_sec: WAIT_SEC });
    assert.match(done.text, /DONE/, done.text);
    return jobs.read(id);
  }
  await start({ account: 'w2', model: 'sonnet' });
  const parent = await start({ steps: [{ task: 'review' }, { task: 'verify', account: 'w1' }] });
  const child = jobs.read(parent.followUp.id);
  const last = jobs.read(child.followUp.id);
  for (const [job, account] of [[parent, 'w2'], [child, 'w2'], [last, 'w1']]) {
    assert.deepEqual([job.pinnedAccount, job.pinnedModel, job.account], [account, 'sonnet', account]);
    const poll = await toolCall('relay_poll', { job_ids: [job.id] });
    assert.ok(poll.text.includes('pinnedAccount ' + account) && poll.text.includes('pinnedModel sonnet'), poll.text);
  }
  await start({ account: 'w1' });
  assert.deepEqual(s.invocations().map(i => [i.account, i.model]),
    ['w2', 'w2', 'w2', 'w1', 'w1'].map(account => [account, 'sonnet']));
});
