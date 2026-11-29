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
  const req = { ...jobs.workerRequest(plan.args), remaining: plan.remaining };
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
