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
  t.after(() => fs.rmSync(root, { recursive: true }));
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
  assert.match(docs.overview('claude').text, /等用户决定\n- example · \[user\] choose output/);
  j.request.task = 'follow up';
  const text = docs.event(j, 'done', block({ status_done: 'parsed', status_doing: 'testing', status_next: 'publish', index_remove: ['a'], index_add: ['c'], open_resolve: ['[user] choose output'], log: 'merged' }));
  for (const s of ['Finish the parser', j.id + ' · keep UTF-8', '已完成 · parsed', '进行中 · testing', '下一步 · publish', '## 索引\n- b\n- c', 'done · merged']) assert.ok(text.includes(s), s);
  assert.doesNotMatch(text, /follow up|choose output/);
  assert.match(docs.overview('claude').text, /example · done · publish/);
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
  assert.match(tool(j, 'relay_overview', {}).text, /等用户决定\n.*choose API/);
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
  docs.event(j, 'running');
  let opened;
  const server = await require('../src/server').createServer({ shell: { openTask: file => { opened = file; } } });
  t.after(() => server.close());
  const cookie = (await fetch(server.url, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
  const state = await (await fetch(server.origin + '/api/state', { headers: { cookie } })).json();
  assert.match(state.taskOverviews[0].text, /example · running/);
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
