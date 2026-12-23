'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const docs = require('../src/core/task-doc');
const jobs = require('../src/core/jobs');
const { buildPrompt } = require('../src/core/workers');

function fixture(t, thread = 'example') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-doc-'));
  const previous = process.env.RELAY_HOME;
  process.env.RELAY_HOME = root;
  t.after(() => { if (previous === undefined) delete process.env.RELAY_HOME; else process.env.RELAY_HOME = previous; });
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10 }));
  return { root, id: jobs.newId(), cwd: path.join(root, 'checkout'), request: { thread, task: 'Finish the parser' }, ownerLeader: 'claude' };
}
const block = u => '```relay-task-update\n' + JSON.stringify(u) + '\n```';
function tool(job, name, args) {
  const res = spawnSync(process.execPath, [path.resolve(__dirname, '../src/tool-call.js')], {
    input: JSON.stringify({ name, args }) + '\n', encoding: 'utf8',
    env: { ...process.env, RELAY_HOME: job.root, RELAY_TAKEOVER: '', RELAY_LEADER: '' },
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout.trim()).result;
}
test('thread updates replace status, append dated decisions, reconcile index and questions, and preserve the original goal', t => {
  const j = fixture(t);
  const file = docs.location(j);
  assert.ok(file.endsWith(path.join('tasks', 'example.md')));
  docs.event(j, 'queued');
  docs.event(j, 'parked', block({ decisions_add: ['keep UTF-8'], open_add: ['[user] choose output'], index_add: ['a', 'b', 'b'], log: 'parked' }));
  assert.match(docs.overview('claude').text, /等你决定\n### checkout\nexample\n- D\w+ · choose output/);
  j.request.task = 'follow up';
  const text = docs.event(j, 'done', block({ status_done: 'parsed', status_doing: 'testing', status_next: 'publish', index_remove: ['a'], index_add: ['c'], open_resolve: ['[user] choose output'], log: 'merged' }));
  for (const s of ['Finish the parser', j.id + ' · keep UTF-8', '已完成 · parsed', '进行中 · testing', '下一步 · publish', '## 索引\n- b\n- c', 'done · merged']) assert.ok(text.includes(s), s);
  assert.doesNotMatch(text, /follow up|choose output/);
  assert.match(docs.overview('claude').text, /example · 已完成 · publish/);
  assert.doesNotMatch(docs.overview('claude', null, Date.now() + 4 * 86400000).text, /example/);
  assert.match(fs.readFileSync(path.join(j.root, 'leaders/claude/overview.history.md'), 'utf8'), /example/);
});
test('one-off documents, validated fallback, byte cap, log and index archives', t => {
  const j = fixture(t, '');
  const file = docs.location(j);
  assert.equal(path.basename(file), j.id + '.md');
  j.request.task = '目标'.repeat(1200) + '\n完成标准：可读取';
  const summary = { status: 'partial', next_step: 'retry', decisions_needed: ['choose'], run_ids: ['run-one'] };
  for (let i = 0; i <= 21; i++) docs.event(j, 'parked', '', summary);
  const fallback = docs.event(j, 'done', block({ index_add: 'invalid' }), summary);
  assert.match(fallback, /可读取/);
  assert.match(fallback, /下一步 · retry/);
  assert.match(fallback, /\[user\] choose/);
  assert.equal(fallback.split('## 变更记录\n')[1].trim().split('\n').length, 20);
  const digest = docs.event(j, 'done', block({ index_add: Array.from({ length: 35 }, (_, i) => i + '数据'.repeat(100)) }));
  assert.ok(Buffer.byteLength(digest) <= 6144);
  assert.match(docs.read(file, true), /parked · retry/);
  assert.match(docs.read(file, true), /索引 · run-one/);
});
test('leader tools read the one-off by job id, edit sections and resolve names within the owner', t => {
  const j = fixture(t, '');
  jobs.finishedRun({ ...j.request, jobId: j.id, cwd: j.cwd, ownerLeader: 'claude' }, { ok: true, text: 'finished' }, Date.now(), false);
  const args = { job_id: j.id };
  assert.match(tool(j, 'relay_task_doc', args).text, /Finish the parser/);
  for (const [section, text] of [['goal', 'new goal'], ['decisions', 'keep old API'], ['open', '[user] choose API']]) {
    assert.ok(tool(j, 'relay_task_note', { ...args, section, text }).text.includes(text));
  }
  assert.match(tool(j, 'relay_overview', {}).text, /等你决定[\s\S]*choose API/);
  assert.match(tool(j, 'relay_task_doc', { thread: j.id }).text, /claude · keep old API/);
  assert.throws(() => docs.resolve('another', args));
});
test('continuation, wake, fresh handoff and follow-up prompts carry only the selected document', t => {
  const j = fixture(t);
  docs.event({ ...j, request: { thread: 'other', task: 'foreign goal' } }, 'running');
  docs.event(j, 'parked', block({ status_next: 'verify outputs' }));
  const child = jobs.prepareFollowUp({ parentId: j.id, req: { ...j.request, cwd: j.cwd, then: { task: 'review' } }, out: { ok: true, text: 'finished' } });
  const record = jobs.read(child.id);
  assert.equal(docs.location(record), docs.location(j));
  const taskDoc = docs.read(docs.location(record));
  for (const options of [{ resumed: true }, { wakeTask: 'scheduled check' }, { handoff: { n: 1, note: 'handoff evidence' } }, { task: record.request.task }]) {
    const prompt = buildPrompt({ isolated: true, task: 'continue', ledger: 'foreign goal', taskDoc, ...options });
    assert.ok(prompt.includes(taskDoc));
    assert.match(prompt, /verify outputs/);
    assert.doesNotMatch(prompt, /foreign goal/);
    if (options.handoff) assert.match(prompt, /handoff evidence/);
  }
});
test('panel returns the leader overview and opens the resolved Markdown file', async t => {
  const j = fixture(t);
  docs.event({ ...j, title: 'Verify the parser', account: 'worker', provider: 'codex' }, 'parked',
    block({ open_add: ['[user] Pick a format?', '[user] Pick a format!'], status_next: 'Check output', log: 'Ready for review' }));
  let opened;
  const server = await require('../src/server').createServer({ shell: { openTask: file => { opened = file; } } });
  t.after(() => server.close());
  const cookie = (await fetch(server.url, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
  const state = await (await fetch(server.origin + '/api/state', { headers: { cookie } })).json();
  const overview = state.taskOverviews.find(o => o.owner === 'claude');
  assert.equal(overview.threads.length, 1);
  const [card] = overview.threads;
  assert.deepEqual([card.project, card.title, card.thread, card.status, card.account, card.agent, card.next],
    ['checkout', 'Verify the parser', 'example', 'decision', 'worker', 'codex', 'Check output']);
  assert.deepEqual(card.jobs, [j.id]);
  assert.match(card.log[0], /Ready for review/);
  assert.equal(card.questions.length, 1);
  assert.match(card.questions[0].id, /^D/);
  const resolved = await fetch(server.origin + '/api/tasks/resolve', {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ owner: overview.owner, id: card.questions[0].id }),
  });
  assert.equal(resolved.status, 200);
  const refreshed = await (await fetch(server.origin + '/api/state', { headers: { cookie } })).json();
  assert.deepEqual(refreshed.taskOverviews.find(o => o.owner === 'claude').threads[0].questions, []);
  const response = await fetch(server.origin + '/api/tasks/document', {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ owner: 'claude', thread: 'example', open: true }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).text, docs.read(docs.location(j)));
  assert.equal(opened, docs.location(j));
});
test('every section at its limit stays under the byte cap, and update blocks are data', t => {
  const j = fixture(t);
  const long = n => Array.from({ length: n }, (_, i) => i + ' ' + '决定'.repeat(120));
  docs.event(j, 'parked', block({ status_done: 'x'.repeat(9000), status_doing: 'y\n## 索引\n- injected', status_next: 'z'.repeat(9000), decisions_add: long(15), open_add: long(15), index_add: long(15), log: 'l'.repeat(9000) }));
  const text = docs.read(docs.location(j));
  assert.ok(Buffer.byteLength(text) <= 6400, String(Buffer.byteLength(text)));
  assert.equal(text.match(/^## 索引$/gm).length, 1, 'a value cannot open a section of its own');
  assert.match(text, /另有 \d+ 条，见历史文档/);
  assert.match(docs.read(docs.location(j), true), /## 完整条目/);
  const huge = docs.event(j, 'done', block({ index_add: long(200) }), { next_step: 'oversized block ignored' });
  assert.match(huge, /下一步 · oversized block ignored/, 'a block over 64 KB is not read');
  for (const bad of ['{"__proto__":{"status_next":"x"}}', '{"status_next":5}', '{"open_add":[1]}', '[]', 'not json']) {
    const out = docs.event(j, 'done', '```relay-task-update\n' + bad + '\n```', { next_step: 'from summary' });
    assert.match(out, /下一步 · from summary/, bad);
  }
});
test('thread names cannot leave the tasks folder; isolated jobs get their own document', t => {
  const j = fixture(t, '../../etc/passwd');
  const file = docs.location(j);
  assert.equal(path.dirname(file), path.join(require('../src/core/memory').projectDir(j.cwd), 'tasks'));
  assert.match(path.basename(file), /^~[0-9a-f]{64}\.md$/);
  const parent = fixture(t, '');
  const child = { ...parent, id: jobs.newId(), request: { docThread: parent.id, task: 'review', isolated: true } };
  assert.notEqual(docs.location(child), docs.location(parent));
  const named = { ...parent, request: { thread: 'audit', task: 'review', isolated: true } };
  assert.notEqual(docs.location(named), docs.location({ ...parent, request: { thread: 'audit', task: 'x' } }));
});
test('a new line of work gets no document in its prompt; a broken document never throws', t => {
  const j = fixture(t);
  docs.event(j, 'running');
  assert.equal(docs.forPrompt(j), '', 'the document would only repeat the task');
  docs.event(j, 'parked', block({ status_next: 'check the run' }));
  assert.match(docs.forPrompt(j), /^## Task document[^\n]*\n## 目标和完成标准[\s\S]*check the run/);
  assert.equal(docs.stripUpdate('## Goal\nx\n\n' + block({ log: 'y' }) + '\n'), '## Goal\nx');
  const meta = docs.location(j).replace(/\.md$/, '.json');
  fs.rmSync(meta);
  fs.mkdirSync(meta);
  assert.equal(docs.event(j, 'done', block({ log: 'z' })), '');
  assert.equal(docs.forPrompt(j), '');
  const record = { id: j.id, state: 'done', request: j.request, cwd: j.cwd, report: 'r', finishedAt: Date.now() };
  require('../src/core/fslock').writeJson(jobs.jobFile(j.id), { ...record, state: 'running' });
  jobs.update(j.id, cur => ({ ...cur, state: 'done' }));
  assert.equal(jobs.read(j.id).state, 'done', 'the job record is saved even though its document cannot be');
});

test('overview orders projects and sections, uses local time and bounds the default digest', t => {
  const j = fixture(t);
  const now = new Date(2026, 5, 12, 13, 25).getTime();
  const row = (thread, state, n, project = 'project-a/some-area/review_packets/x') => ({
    cwd: path.join(j.root, project), thread, state, file: path.join(j.root, thread), questions: [],
    at: new Date(now - n).toISOString(), next: '测试'.repeat(45), wakeAt: now,
  });
  const rows = [row('pending', 'blocked', 1000), row('sleep', 'parked', 2000), row('new', 'queued', 0, 'second'),
    ...Array.from({ length: 5 }, (_, i) => row('finished-' + i, 'done', i + 100)),
    row('old', 'done', 4 * 86400000)];
  const render = require('../src/core/leader-overview').render;
  const { text } = render(rows, now);
  assert.match(text, /^进行中 2 · 等你决定 0 · 今天完成 5 · 失败\/受阻 1/);
  assert.match(text, /## second[\s\S]+## project-a\n### 需要处理[\s\S]+### 进行中[\s\S]+### 今天完成 5/);
  assert.match(text, /sleep · 已暂停（唤醒 06-12 13:25） · [测试]{69}… · 06-12 13:24/);
  assert.doesNotMatch(text, /some-area|finished-3|old/);
  rows.push(...Array.from({ length: 100 }, (_, i) => row('run-' + i, 'running', i)));
  const large = render(rows, now).text;
  assert.ok(Buffer.byteLength(large) <= 6144);
  assert.match(large, /relay_overview/);
  assert.doesNotMatch(large, /finished-0/);
  assert.match(render(rows, now, true).text, /finished-4[\s\S]*old/);
});

test('a long path keeps most of the next step, and the size cut leaves no thread without its decisions', t => {
  const j = fixture(t);
  const now = new Date(2026, 5, 12, 13, 25).getTime();
  const render = require('../src/core/leader-overview').render;
  const base = { cwd: path.join(j.root, 'p'), state: 'running', at: new Date(now).toISOString() };
  const next = 'From an ssh-capable session: delete /srv/data/tmp/some-very-long-folder-name-20261203/ on the server';
  assert.match(render([{ ...base, file: 'a', thread: 'a', questions: [], next }], now).text, /delete \/srv\/data\/tmp\/\S+… · /);
  for (let n = 1; n < 40; n++) {
    const rows = Array.from({ length: n }, (_, i) => ({ ...base, file: 'q' + i, thread: 'thread-' + i, state: 'blocked',
      questions: ['[user] ' + 'long question about budget '.repeat(4) + i, '[user] another unrelated choice ' + i] }));
    const lines = render(rows, now).text.trimEnd().split('\n');
    const before = lines.at(-2);
    if (lines.at(-1).includes('relay_overview')) assert.match(before, /^- D/, 'last line before the hint: ' + before);
  }
});

test('stable decision ids merge spelling variants, resolve aliases and preserve dated notes', t => {
  const j = fixture(t);
  const add = text => docs.note('claude', { thread: 'example', section: 'open', text: '[user] ' + text });
  docs.event(j, 'done');
  add('Choose the public API version?');
  const first = tool(j, 'relay_overview', {}).text.match(/- (D\w+) · Choose/)[1];
  add('Choose THE public API version now!');
  add('When to publish?');
  const updated = tool(j, 'relay_overview', {}).text;
  assert.match(updated, /等你决定 2/);
  assert.ok(updated.includes(first + ' · Choose THE public API version now!'));
  assert.doesNotMatch(updated, /version\?/);
  assert.equal(updated, fs.readFileSync(path.join(j.root, 'leaders/claude/overview.md'), 'utf8'));
  const closed = tool(j, 'relay_overview', { resolve: [first], note: 'Use v2' }).text;
  assert.match(closed, /等你决定 1/);
  assert.match(docs.read(docs.location(j)), /已解决.*\d{4}-\d\d-\d\d.*Use v2/);
  assert.match(tool(j, 'relay_overview', { resolve_thread: 'example' }).text, /等你决定 0/);
});

test('older completed threads show only questions explicitly reopened after completion', t => {
  const j = fixture(t);
  docs.event(j, 'done', block({ open_add: ['[user] first question'] }));
  const meta = docs.location(j).replace(/\.md$/, '.json');
  const d = JSON.parse(fs.readFileSync(meta));
  d.stateAt = d.at = new Date(Date.now() - 4 * 86400000).toISOString();
  d.questionGroups[0].at = d.at;
  fs.writeFileSync(meta, JSON.stringify(d));
  docs.note('claude', { thread: 'example', section: 'open', text: '[user] new question' });
  assert.doesNotMatch(docs.overview('claude').text, /first question|今天完成 1/);
  assert.match(docs.overview('claude').text, /new question/);
  assert.match(tool(j, 'relay_overview', { all: true }).text, /first question/);
});

test('legacy index rows deduplicate on read and retain their id on the first edit', t => {
  const j = fixture(t);
  const a = '[user] Should we publish now?';
  const b = '[user] Should we publish now!';
  docs.event(j, 'done', block({ open_add: [a, b] }));
  const index = path.join(j.root, 'leaders/claude/threads.json');
  const rows = JSON.parse(fs.readFileSync(index));
  delete rows[0].decisions;
  fs.writeFileSync(index, JSON.stringify(rows));
  const meta = docs.location(j).replace(/\.md$/, '.json');
  const data = JSON.parse(fs.readFileSync(meta));
  delete data.questionGroups;
  fs.writeFileSync(meta, JSON.stringify(data));
  const legacy = docs.overview('claude').text;
  const id = legacy.match(/- (D\w+) · Should we publish now!/)[1];
  docs.note('claude', { thread: 'example', section: 'goal', text: 'Release' });
  assert.ok(docs.overview('claude').text.includes(id));
  docs.event(j, 'done', block({ open_resolve: [b] }));
  assert.match(docs.overview('claude').text, /等你决定 0/);
});

test('an outstanding flag brings an old completed thread back until acknowledged', t => {
  const j = fixture(t);
  docs.event(j, 'done');
  const job = { ...j, state: 'done', flags: ['CHECKS_FAILED'] };
  require('../src/core/fslock').writeJson(jobs.jobFile(j.id), job);
  const later = Date.now() + 4 * 86400000;
  assert.match(docs.overview('claude', null, later).text, /需要处理\n- example · 已完成 · CHECKS_FAILED/);
  job.acks = [{ at: Date.now(), flags: job.flags }];
  require('../src/core/fslock').writeJson(jobs.jobFile(j.id), job);
  assert.doesNotMatch(docs.overview('claude', null, later).text, /需要处理|example/);
});

test('overdue wakes keep the digest label and give the panel a translatable flag', t => {
  const j = fixture(t);
  const now = Date.now();
  const job = { ...j, state: 'parked', wakeAt: now - jobs.overdueGraceMs() - 1000 };
  require('../src/core/fslock').writeJson(jobs.jobFile(j.id), job);
  docs.event(job, 'parked');
  assert.match(docs.overview('claude', null, now).text, /需要处理\n- example .*唤醒逾期/);
  const records = new Map([[j.id, job]]);
  const [card] = docs.panelThreads('claude', records, now);
  assert.deepEqual([card.status, card.flags], ['action', ['wake_overdue']]);
  assert.deepEqual(docs.panelThreads('claude', records, job.wakeAt)[0].flags, []);
});

test('card status prioritizes attention, decisions, worker state and local calendar completion', () => {
  const { cardStatus } = require('../src/core/leader-overview');
  const now = new Date(2026, 9, 2, 0, 5).getTime();
  const beforeMidnight = now - 600000;
  for (const [state, at, flag, question, expected] of [
    ['running', now, true, true, 'action'], ['blocked', now, false, true, 'action'],
    ['failed', beforeMidnight, false, false, 'action'], ['failed', now - 86400001, false, false, null],
    ['done', beforeMidnight, false, true, 'decision'], ['queued', now, false, false, 'queued'],
    ['running', now, false, false, 'running'], ['parked', now, false, false, 'parked'],
    ['done', now, false, false, 'today'], ['done', beforeMidnight, false, false, 'older'],
  ]) assert.equal(cardStatus(state, at, now, flag, question, ''), expected);
});

test('panel cards drop questions on threads done more than 3 days ago, as the digest does, and keep long briefs short', () => {
  const { panelCard } = require('../src/core/leader-overview');
  const now = Date.now();
  const end = new Date(now - 4 * 86400000).toISOString();
  const row = { file: '/x/t.md', cwd: '/x/proj', thread: 't', state: 'done', at: end, stateAt: end, jobs: [],
    decisions: [{ id: 'Dold', question: 'old?', at: new Date(now - 5 * 86400000).toISOString() }] };
  const stale = panelCard(row, new Map(), now);
  assert.deepEqual([stale.status, stale.questions], ['older', []]);
  const late = panelCard({ ...row, decisions: [...row.decisions, { id: 'Dnew', question: 'new?', at: new Date(now - 86400000).toISOString() }] }, new Map(), now);
  assert.deepEqual([late.status, late.questions.map(q => q.id)], ['decision', ['Dnew']]);
  const long = panelCard({ ...row, goal: 'g'.repeat(5000) }, new Map(), now);
  assert.ok([...long.title].length <= 160 && [...long.goal].length <= 400 && long.goal.endsWith('…'));
});
