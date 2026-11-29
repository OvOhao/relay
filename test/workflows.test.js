'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const jobs = require('../src/core/jobs');
const { compile, recordTurn } = require('../src/core/workflows');

test('record transitions stop on failure, recover with always, and cancel a descendant', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-chain-'));
  process.env.RELAY_HOME = cwd;
  const args = { cwd, task: 'goal', steps: [{ task: 'review', agent: 'claude' }, { task: 'fix', agent: 'codex' }] };
  const plan = compile(args);
  const req = { ...jobs.workerRequest(plan.args), remaining: plan.remaining, originalGoal: 'goal' };
  const parentId = 'test-root';
  const out = { ok: false, code: 'failed', text: 'broken' };
  const finish = () => jobs.prepareFollowUp({ parentId, req, out });
  assert.match(finish().skipped, /did not succeed/);
  req.then.on = 'always';
  const second = finish().id;
  const childReq = jobs.read(second).request;
  assert.match(childReq.task, /Original goal: goal/);
  assert.match(childReq.task, /broken/);
  const third = jobs.prepareFollowUp({ parentId: second, req: childReq, out: { ok: true, report: 'review' } }).id;
  jobs.update(second, cur => ({ ...cur, state: 'done', followUp: { id: third } }));
  fs.writeFileSync(jobs.jobFile(parentId), JSON.stringify({ id: parentId, state: 'done', followUp: { id: second } }));
  await jobs.cancel({ job_ids: [parentId], force: true }, { env: {}, timeoutMs: 0 });
  assert.ok(fs.existsSync(jobs.cancelFile(third)));
});

test('dialogue context and final positions are bounded across six rounds', () => {
  const d = { participants: [{ agent: 'codex', role: 'writer' }, { agent: 'claude', role: 'reviewer' }], task: 'Discuss', rounds: 6 };
  const plan = compile({ dialogue: d });
  let state = plan.dialogue;
  for (let i = 0; i < 12; i++) {
    const turn = recordTurn(state, { ok: true, report: 'SUMMARY: ' + 'x'.repeat(9000) + '\nDISAGREE: unresolved' });
    assert.equal(turn.input.length, 8000);
    assert.equal(turn.next.summary.length, 2000);
    assert.equal(turn.result.rounds, Math.floor(i / 2) + 1);
    assert.equal(turn.stop, false);
    state = turn.next;
  }
  const one = recordTurn(state, { ok: true, report: 'SUMMARY: agreed point\nAGREE' });
  assert.equal(one.stop, false);
  assert.equal(recordTurn(one.next, { ok: true, report: 'SUMMARY: agreed point\nAGREE' }).stop, true);
});

test('a plain then keeps its own task; a step gets the goal clipped; verdicts tolerate Markdown', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-chain-'));
  process.env.RELAY_HOME = cwd;
  const out = { ok: true, report: 'built' };
  const plain = { ...jobs.workerRequest({ cwd, task: 'long parent brief', then: { task: 'analyse' } }) };
  const a = jobs.read(jobs.prepareFollowUp({ parentId: 'p-plain', req: plain, out }).id).request;
  assert.doesNotMatch(a.task, /Original goal|long parent brief/);
  const plan = compile({ cwd, task: 'g'.repeat(9000), steps: [{ task: 'review' }] });
  const req = { ...jobs.workerRequest(plan.args), remaining: plan.remaining, originalGoal: 'g'.repeat(9000) };
  const b = jobs.read(jobs.prepareFollowUp({ parentId: 'p-step', req, out }).id).request;
  assert.ok(b.originalGoal.length <= 4000);
  assert.match(b.task, /^Original goal: g+…/);
  const d = compile({ dialogue: { participants: [{ agent: 'codex', role: 'w' }, { agent: 'claude', role: 'r' }], task: 'T', rounds: 1 } }).dialogue;
  const t1 = recordTurn(d, { ok: true, report: '**SUMMARY:** fine\n\n**AGREE**\n' });
  assert.equal(t1.next.positions[0].agreed, true);
  assert.equal(t1.next.positions[0].summary, 'fine');
  assert.equal(recordTurn(t1.next, { ok: true, report: 'SUMMARY: ok\nAGREE.' }).stop, true);
  assert.equal(recordTurn(d, { ok: true, report: 'DISAGREE: no tests' }).next.positions[0].disagreement, 'no tests');
});
