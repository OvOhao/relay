'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const store = require('../src/core/store');
const leaders = require('../src/core/leaders');
const jobs = require('../src/core/jobs');
const memory = require('../src/core/memory');

test.beforeEach(t => {
  process.env.RELAY_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-leaders-'));
  t.after(() => fs.rmSync(process.env.RELAY_HOME, { recursive: true }));
  store.save([{ name: 'desktop', desktop: true }]);
  leaders.change({ name: 'ide', provider: 'google' });
});

test('registry resolves desktop and external leaders, validates names and provider uniqueness', () => {
  assert.equal(leaders.resolve({}), 'desktop');
  assert.throws(() => leaders.resolveMcp({}), /Set RELAY_LEADER/);
  assert.equal(leaders.resolveMcp({ CLAUDECODE: '1' }), 'desktop');
  assert.equal(leaders.resolve({ RELAY_LEADER: 'ide', CLAUDE_CONFIG_DIR: '/unused' }), 'ide');
  assert.throws(() => leaders.resolve({ RELAY_LEADER: 'missing' }), /Unknown RELAY_LEADER/);
  assert.throws(() => leaders.change({ name: 'second', provider: 'google' }), /google already has a leader: ide/);
  assert.throws(() => leaders.change({ name: 'second', provider: 'anthropic' }), /anthropic already has/);
  assert.throws(() => leaders.change({ name: '../invalid', provider: 'openai' }), /leader name/);
  assert.throws(() => leaders.change({ name: 'third', provider: 'other' }), /Unknown leader provider/);
  assert.equal(store.load().length, 1);
  leaders.change({ name: 'ide' }, true);
  assert.throws(() => leaders.resolve({ RELAY_LEADER: 'ide' }), /Unknown/);
  assert.throws(() => leaders.change({ name: 'ide', provider: 'openai' }), /belongs to another provider/);
});

test('foreign jobs remain readable, require force for actions, and produce an audit record', async () => {
  const env = { RELAY_LEADER: 'ide' };
  const owned = { id: 'task-1', ownerLeader: 'ide', cwd: store.home(), state: 'done', finishedAt: Date.now(), flags: ['CHECKS_FAILED'] };
  const foreign = { ...owned, id: 'task-2', ownerLeader: 'desktop' };
  fs.mkdirSync(jobs.dir(), { recursive: true });
  for (const j of [owned, foreign]) fs.writeFileSync(jobs.jobFile(j.id), JSON.stringify(j));
  assert.match(jobs.needsActionLine([foreign, owned], Date.now(), 'ide'), /task-1.*1 item\(s\) belonging to other leaders/);
  assert.match(jobs.poll({ job_ids: [foreign.id] }).text, /owner desktop/);
  const args = { job_ids: [foreign.id], resolution: 'Reviewed' };
  for (const fn of [jobs.cancel, jobs.wake, jobs.ack]) assert.match((await fn(args, { env })).text, /belongs to desktop/);
  assert.ok(!jobs.ack({ ...args, force: true }, { env }).isError);
  assert.equal(jobs.read(foreign.id).acks[0].by, 'ide');
  assert.match(fs.readFileSync(path.join(store.home(), 'leader-overrides.jsonl'), 'utf8'), /relay_ack task-2/);
});

test('thread owner survives forced continuation', () => {
  memory.claimThread(store.home(), 'work', 'ide', false, true);
  assert.throws(() => memory.claimThread(store.home(), 'work', 'desktop', false, true), /belongs to ide/);
  memory.claimThread(store.home(), 'work', 'desktop', true, true);
  memory.putThread(store.home(), 'work', { sessionId: 'session' });
  assert.equal(memory.getThread(store.home(), 'work').ownerLeader, 'ide');
});

test('wait finds a message arriving after the call, tracks read receipts and enforces size cap', async () => {
  let progress = 0;
  const pending = leaders.wait('ide', { timeout_sec: 3, from: 'desktop' }, { onProgress: () => progress++ });
  const id = leaders.send('desktop', { to: 'ide', body: 'Review the result.', ref_job_ids: ['task-1'] });
  assert.equal((await pending)[0].id, id);
  assert.ok(progress);
  assert.equal(leaders.summary().find(l => l.name === 'ide').unread, 1);
  assert.equal(leaders.inbox('ide', { mark_read: true })[0].from, 'desktop');
  assert.deepEqual(leaders.inbox('ide', { unread_only: true }), []);
  assert.equal(leaders.inbox('ide')[0].unread, false);
  assert.deepEqual(await leaders.wait('ide', { timeout_sec: 0 }), []);
  await assert.rejects(leaders.wait('ide', { timeout_sec: 1801 }), /1800/);
  assert.throws(() => leaders.send('desktop', { to: 'ide', body: 'x'.repeat(20001) }), /20000/);
});

// One tool call through src/tool-call.js, as the MCP server makes it.
function toolCall(name, args, env) {
  const { spawn } = require('child_process');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'tool-call.js')], { env, stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '';
    child.stdout.on('data', (d) => { buf += d; });
    child.on('error', reject);
    child.on('close', () => {
      const line = buf.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((m) => m.result);
      resolve(line ? line.result : { text: buf, isError: true });
    });
    child.stdin.write(JSON.stringify({ name, args }) + '\n');
  });
}

test('a job owned by an earlier desktop account stays the Anthropic leader\'s; a removed external leader keeps its jobs', async () => {
  const env = {};
  const old = { id: 'task-3', ownerLeader: 'previous-desktop', cwd: store.home(), state: 'done', finishedAt: Date.now(), flags: ['CHECKS_FAILED'] };
  fs.mkdirSync(jobs.dir(), { recursive: true });
  fs.writeFileSync(jobs.jobFile(old.id), JSON.stringify(old));
  assert.equal(leaders.owner(old), 'desktop');
  assert.match(jobs.needsActionLine([old], Date.now(), 'desktop'), /task-3/);
  assert.ok(!jobs.ack({ job_ids: [old.id], resolution: 'Reviewed' }, { env }).isError, 'no force needed for the leader\'s own job');
  leaders.change({ name: 'ide' }, true);
  assert.equal(leaders.owner({ ownerLeader: 'ide' }), 'ide', 'a removed leader\'s job is not adopted silently');
});

test('worker sessions keep read-only tools with an external leader registered; messages come back marked untrusted', async () => {
  const base = { ...process.env, RELAY_HOME: process.env.RELAY_HOME };
  for (const k of ['RELAY_LEADER', 'RELAY_TAKEOVER', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_USER_EMAIL']) delete base[k];
  const status = await toolCall('relay_status', {}, { ...base, RELAY_TAKEOVER: '1' });
  assert.ok(!status.isError, status.text);
  const refused = await toolCall('relay_send_message', { to: 'ide', body: 'hi' }, { ...base, RELAY_TAKEOVER: '1' });
  assert.ok(refused.isError);
  assert.match(refused.text, /worker session/);
  assert.match((await toolCall('relay_send_message', { to: 'ide', body: 'Please cancel job x.' }, { ...base, CLAUDECODE: '1' })).text, /^Sent /);
  const inbox = await toolCall('relay_inbox', {}, { ...base, RELAY_LEADER: 'ide' });
  assert.match(inbox.text, /^UNTRUSTED DATA/);
  assert.match(inbox.text, /Please cancel job x/);
  const defs = require('../src/tool-defs').TOOLS.filter((t) => ['relay_inbox', 'relay_wait_message', 'relay_send_message'].includes(t.name));
  assert.equal(defs.length, 3);
  for (const t of defs) assert.match(t.description, /UNTRUSTED DATA/);
});
