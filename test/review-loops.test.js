'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const store = require('../src/core/store');
const jobs = require('../src/core/jobs');
const leaders = require('../src/core/leaders');
const reviews = require('../src/core/reviews');
const { spawnSync } = require('child_process');

const review = [
  '1. MAJOR Explain the baseline.', '2. MINOR Report uncertainty.',
  '## 优化意见', '1. Name the control group.', '2. Give confidence intervals.',
  '## 修改计划', '1. First add the control for point 1.', '2. Estimate intervals for point 2.',
  'Verdict: Revise',
].join('\n');

function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-review-')));
  // A detached prune pass started by relay_start may still be trimming task-doc history in this home.
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 }));
  Object.assign(process.env, { RELAY_HOME: path.join(root, 'home'), RELAY_HUB: path.join(root, 'hub'), RELAY_LEADER: 'ide',
    RELAY_CLAUDE_CMD: JSON.stringify([process.execPath, path.join(__dirname, 'fake-claude.js')]), FAKE_STATE: root,
    FAKE_REPORT: review });
  delete process.env.RELAY_TAKEOVER;
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  fs.mkdirSync(process.env.RELAY_HUB);
  store.save([store.newAccount('worker', path.join(root, 'worker'))]);
  leaders.change({ name: 'ide', provider: 'google', role: 'review' });
  return cwd;
}

test('three fresh review jobs accept partial and summary-only responses and preserve exact revisions', async t => {
  const cwd = setup(t);
  const run = (tool, args) => reviews.call('relay_review_' + tool, args, 'ide');
  const args = { cwd, kind: 'paper', title: 'Baseline study', doc_paths: ['draft.md'] };
  const threads = new Set();
  for (let n = 1; n <= 3; n++) {
    fs.writeFileSync(path.join(cwd, 'draft.md'), 'Draft ' + n + '\n');
    await assert.rejects(run('start', { ...args, self_review: 'Private notes' }), /self_review.*author keeps.*themselves/i);
    const started = await run('start', args);
    args.loop_id = started.loop_id;
    const id = started.rounds.at(-1).job_id;
    const archive = path.join(store.home(), 'reviews', args.loop_id.split('-')[0], args.loop_id);
    const entry = JSON.parse(fs.readFileSync(path.join(archive, 'loop.json'))).rounds[n - 1].docs[0];
    const bytes = fs.readFileSync(path.join(archive, entry.snapshot));
    assert.equal(entry.sha256, require('crypto').createHash('sha256').update(bytes).digest('hex'));
    assert.equal(bytes.toString(), 'Draft ' + n + '\n');
    const req = jobs.read(id).request;
    assert.deepEqual([req.model, req.effort, req.agent, req.isolated, req.readOnly], ['opus', 'xhigh', 'claude', true, true]);
    threads.add(req.thread);
    assert.equal(req.sealed, true);
    assert.equal(req.web, true);
    assert.match(req.task, /only the supplied paper and code.*public literature.*novelty, related work and baselines/);
    assert.match(req.task, /every external claim.*title.*arXiv ID, DOI or URL/);
    assert.match(req.task, /Search by topic and method terms.*Never put unpublished text.*search queries/);
    assert.match(req.task, /Do not look online.*own data, supplementary files, repositories or run results.*Do not read server data/);
    assert.match(req.task, /own results solely from the supplied paper and code.*not verifiable from the paper and code/);
    assert.doesNotMatch(req.task, /paper-writing-principles|Author self-review/);
    assert.equal(req.task.includes('responses only explain changes'), n > 1);
    if (n > 1) {
      assert.match(req.task, /only in a response.*absent from the paper and code.*explicitly say.*does not count/);
      assert.match(req.task, /-Draft \d\n\+Draft \d/);
      assert.match(req.task, /Explain the baseline/);
      assert.match(req.task, /Revised comparison/);
      assert.match(req.task, /Point 2: MINOR Report uncertainty\.\nno response/);
      assert.match(req.task, n === 2 ? /Point 1: MAJOR Explain the baseline\.\npartial — Control group added/ : /Point 1: MAJOR Explain the baseline\.\nno response/);
    }
    const waited = await jobs.wait({ job_ids: [id], timeout_sec: 30 });
    assert.equal(jobs.read(id).state, 'done', waited.text);
    const calls = fs.readFileSync(path.join(process.env.FAKE_STATE, 'invocations.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(calls.length, n);
    const invocation = calls.at(-1);
    assert.deepEqual([invocation.model, invocation.effort, invocation.resume, invocation.memoryOffEnv], ['opus', 'xhigh', null, '1']);
    for (const tool of ['Write', 'Edit', 'NotebookEdit']) assert.ok(invocation.disallowedTools.includes(tool));
    assert.match(invocation.prompt, /ISOLATED job/);
    assert.match(invocation.prompt, /SEALED and READ-ONLY/);
    assert.doesNotMatch(invocation.prompt, /Do not use external sources|Only Read, Glob and Grep/);
    assert.equal(invocation.args[invocation.args.indexOf('--tools') + 1], 'Read,Grep,Glob,WebSearch,WebFetch');
    assert.equal(invocation.strictMcp, true);
    assert.deepEqual(invocation.mcpNames, []);
    assert.ok(invocation.args.includes('--restricted'));
    assert.ok(invocation.disallowedTools.some(rule => rule.includes('.relay-reviews')));
    await assert.rejects(run('start', args), /previous round|closed/);
    const response = { round: n, loop_id: args.loop_id, summary: 'Revised comparison.' };
    await assert.rejects(run('respond', { ...response, summary: ' ' }), /summary/);
    if (n !== 2) response.responses = [{ point: 1, decision: 'partial', explanation: 'Control group added.', change: 'Added a comparator.' }];
    else response.responses = null;
    await assert.rejects(run('respond', { ...response, responses: [{ point: 1, decision: 'accept', explanation: '   ' }] }), /explanation/);
    const result = await run('respond', response);
    assert.equal(result.next, n === 3 ? 'closed' : 'start');
  }
  assert.equal(threads.size, 3);
  await assert.rejects(run('start', args), /closed/);
  const summary = fs.readFileSync(path.join(cwd, '.relay-reviews', args.loop_id, 'final-summary.md'), 'utf8');
  assert.match(summary, /Round 3/);
  assert.match(summary, /Remaining disagreements[\s\S]*Round 3, point 1 \(partial\): Control group added/);
});

test('review tools list and direct calls enforce the role and job ownership', t => {
  setup(t);
  const invoke = (script, input) => {
    const r = spawnSync(process.execPath, [path.join(__dirname, '../src', script)], { input: JSON.stringify(input) + '\n', encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim()).result;
  };
  const list = invoke('mcp.js', { id: 1, method: 'tools/list' });
  assert.deepEqual(new Set(list.tools.map(v => v.name)), leaders.reviewTools);
  for (const name of ['relay_run', 'relay_start', 'relay_poll', 'relay_wait']) {
    const result = invoke('tool-call.js', { name, args: { job_ids: ['foreign'] } });
    assert.match(result.text, /review-only/);
  }
  assert.throws(() => store.upsert(store.newAccount('ide', 'unused')), /review leader/);
});

test('Claude identity changes cannot turn a paused Codex account into a desktop worker', t => {
  setup(t);
  const email = 'owner@example.test';
  store.save([{ ...store.newAccount('codex-a', 'codex', email), provider: 'codex', takesJobs: true }, store.newAccount('claude-a', 'claude', email)]);
  store.setTakesJobs('codex-a', false);
  store.observeLeader(email);
  assert.equal(store.get('claude-a').desktop, true);
  const { Engine } = require('../src/core/engine');
  const engine = new Engine();
  engine.provider = 'codex';
  assert.equal(engine._pick('codex-a'), null);
});

test('an early response closes the loop and full leader status includes the inbox sender', async t => {
  const cwd = setup(t);
  leaders.change({ name: 'desktop', provider: 'anthropic' });
  leaders.send('ide', { to: 'desktop', body: 'Requested review' });
  fs.writeFileSync(path.join(cwd, 'plan.md'), 'Compare treatments.');
  const args = { cwd, doc_paths: ['plan.md'], kind: 'experiment', title: 'Treatment comparison', self_review: 'Check sample sizes.' };
  const loop = await reviews.call('relay_review_start', args, 'ide');
  const req = jobs.read(loop.rounds[0].job_id).request;
  assert.ok(req.isolated && req.readOnly && !req.sealed && !req.web);
  assert.match(req.task, /Author self-review: Check sample sizes/);
  assert.doesNotMatch(req.task, /server data|not verifiable/);
  const status = spawnSync(process.execPath, [path.join(__dirname, '../src/tool-call.js')], {
    env: { ...process.env, RELAY_LEADER: 'desktop' }, input: JSON.stringify({ name: 'relay_status', args: { cwd } }) + '\n', encoding: 'utf8' });
  assert.equal(status.status, 0);
  const message = JSON.parse(status.stdout).result.text;
  assert.match(message, new RegExp(loop.loop_id));
  assert.match(message, /Inbox.*from ide/);
  await jobs.wait({ job_ids: [loop.rounds[0].job_id], timeout_sec: 30 });
  const closed = await reviews.call('relay_review_respond', { loop_id: loop.loop_id, round: 1, close: true, summary: 'Baseline documented.',
    responses: [{ point: 1, decision: 'accept', explanation: 'Added the missing comparator.' }] }, 'ide');
  assert.equal(closed.next, 'closed');
  assert.ok(!reviews.openLines().includes(loop.loop_id));
});

test('a round whose review is malformed is run again under the same number', async t => {
  const cwd = setup(t);
  process.env.FAKE_REPORT = review.replace('## 修改计划', 'Next steps');
  fs.writeFileSync(path.join(cwd, 'idea.md'), 'An idea.\n');
  const args = { cwd, doc_paths: ['idea.md'], kind: 'idea', title: 'Idea check', self_review: 'Baseline is tentative.' };
  const first = await reviews.call('relay_review_start', args, 'ide');
  await jobs.wait({ job_ids: [first.rounds[0].job_id], timeout_sec: 30 });
  const req = jobs.read(first.rounds[0].job_id).request;
  assert.ok(req.isolated && req.readOnly && !req.sealed && !req.web);
  assert.match(req.task, /Author self-review: Baseline is tentative/);
  assert.doesNotMatch(req.task, /server data|not verifiable/);
  const stuck = await reviews.call('relay_review_status', { loop_id: first.loop_id }, 'ide');
  assert.equal(stuck.next, 'invalid review');
  process.env.FAKE_REPORT = review.replace('## 优化意见', 'Suggestions');
  const second = await reviews.call('relay_review_start', { ...args, loop_id: first.loop_id }, 'ide');
  await jobs.wait({ job_ids: [second.rounds[0].job_id], timeout_sec: 30 });
  assert.equal((await reviews.call('relay_review_status', { loop_id: first.loop_id }, 'ide')).next, 'invalid review');
  process.env.FAKE_REPORT = 'Verdict: provisional, see below.\n' + review;
  const retried = await reviews.call('relay_review_start', { ...args, loop_id: first.loop_id }, 'ide');
  assert.equal(retried.rounds.length, 1);
  assert.notEqual(retried.rounds[0].job_id, first.rounds[0].job_id);
  await jobs.wait({ job_ids: [retried.rounds[0].job_id], timeout_sec: 30 });
  assert.equal((await reviews.call('relay_review_status', { loop_id: first.loop_id }, 'ide')).next, 'respond');
  assert.match(fs.readFileSync(path.join(cwd, '.relay-reviews', first.loop_id, 'round-1-review.md'), 'utf8'), /Explain the baseline/);
});
