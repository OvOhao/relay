'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const t0 = Date.UTC(2025, 0, 1);
const day = 86_400_000;
const hour = 3_600_000;

function sandbox(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-prune-'));
  const { RELAY_HOME, RELAY_PRUNE_INTERVAL_MS } = process.env;
  process.env.RELAY_HOME = home;
  delete process.env.RELAY_PRUNE_INTERVAL_MS;
  t.after(() => {
    for (const [key, value] of Object.entries({ RELAY_HOME, RELAY_PRUNE_INTERVAL_MS })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const jobs = require('../src/core/jobs');
  function write(id, at, state = 'done') {
    fs.mkdirSync(jobs.dir(), { recursive: true });
    // A report large enough to shrink when retention replaces it with a summary.
    const job = { id, state, createdAt: at, finishedAt: state === 'done' ? at : undefined, report: 'x'.repeat(3000) };
    fs.writeFileSync(jobs.jobFile(id), JSON.stringify(job));
  }
  const stamp = path.join(home, 'prune.json');
  const startedAt = () => JSON.parse(fs.readFileSync(stamp, 'utf8')).startedAt;
  return { jobs, write, stamp, startedAt };
}

test('first pass summarizes expired jobs, keeps recent and parked jobs, and stamps outside jobs/', (t) => {
  const { jobs, write, startedAt } = sandbox(t);
  write('old-1', t0 - 31 * day);
  write('recent-1', t0 - 29 * day);
  write('parked-1', t0 - 31 * day, 'parked');
  assert.equal(jobs.prune(t0).jobs, 1);
  assert.equal(jobs.read('old-1').pruned, true);
  assert.equal(jobs.read('recent-1').report.length, 3000);
  assert.equal(jobs.read('parked-1').report.length, 3000);
  assert.deepEqual(fs.readdirSync(jobs.dir()).sort(), ['old-1.json', 'parked-1.json', 'recent-1.json']);
  assert.equal(startedAt(), t0);
});

test('one minute later scheduling only reads the stamp and launches no maintenance process', (t) => {
  const { jobs, write, stamp } = sandbox(t);
  jobs.prune(t0);
  write('uncached-1', t0);
  let now = t0 + 60_000;
  t.mock.method(Date, 'now', () => now);
  const spawn = t.mock.method(childProcess, 'spawn', () => ({ on() {}, unref() {} }));
  const read = t.mock.method(fs, 'readFileSync');
  const readdir = t.mock.method(fs, 'readdirSync');
  jobs.schedulePrune();
  assert.deepEqual(read.mock.calls.map(call => call.arguments[0]), [stamp]);
  assert.equal(readdir.mock.callCount(), 0);
  assert.equal(spawn.mock.callCount(), 0);
  now = t0 + hour;
  jobs.schedulePrune();
  assert.equal(spawn.mock.callCount(), 1);
  assert.equal(spawn.mock.calls[0].arguments[2].detached, true);
});

test('a competing cold start skips the scan while another process holds the prune lock', (t) => {
  const { jobs, write, stamp } = sandbox(t);
  write('old-1', t0 - 31 * day);
  fs.writeFileSync(`${stamp}.lock`, JSON.stringify({ at: Date.now() }));
  const readdir = t.mock.method(fs, 'readdirSync');
  assert.equal(jobs.prune(t0).skipped, true);
  assert.equal(readdir.mock.callCount(), 0);
  assert.equal(jobs.read('old-1').pruned, undefined);
  assert.equal(fs.existsSync(stamp), false);
});

test('after an hour the next pass summarizes a job that crossed the 30-day boundary', (t) => {
  const { jobs, write, startedAt } = sandbox(t);
  write('boundary-1', t0 - 30 * day);
  assert.equal(jobs.prune(t0).jobs, 0);
  assert.equal(jobs.prune(t0 + hour - 1).skipped, true);
  assert.equal(jobs.read('boundary-1').pruned, undefined);
  assert.equal(jobs.prune(t0 + hour).jobs, 1);
  assert.equal(jobs.read('boundary-1').pruned, true);
  assert.equal(startedAt(), t0 + hour);
});

test('a poll after a maintenance pass checks the shared stamp and reads just the requested job', (t) => {
  const { jobs, write, stamp } = sandbox(t);
  jobs.prune();
  // Leave all records out of the light cache, as in a fresh tool process.
  write('target-1', Date.now());
  for (let i = 0; i < 50; i++) write(`other-${i}`, Date.now());
  const read = t.mock.method(fs, 'readFileSync');
  const readdir = t.mock.method(fs, 'readdirSync');
  const result = jobs.poll({ job_ids: ['target-1'] });
  assert.equal(result.isError, false);
  const files = read.mock.calls.map(call => call.arguments[0]);
  assert.ok(files.includes(stamp));
  assert.deepEqual(files.filter(file => path.dirname(file) === jobs.dir()), [jobs.jobFile('target-1')]);
  assert.ok(!readdir.mock.calls.some(call => call.arguments[0] === jobs.dir()));
});

test('dry runs bypass the throttle without resetting it and a backward clock starts a fresh interval', (t) => {
  const { jobs, write, startedAt } = sandbox(t);
  jobs.prune(t0);
  write('old-1', t0 - 31 * day);
  assert.equal(jobs.prune(t0 + 1, { dryRun: true }).jobs, 1);
  assert.equal(jobs.prune(t0 + 1).skipped, true);
  assert.equal(jobs.read('old-1').pruned, undefined);
  assert.equal(startedAt(), t0);
  assert.equal(jobs.prune(t0 - 1).jobs, 1);
  assert.equal(startedAt(), t0 - 1);
  assert.equal(jobs.prune(t0).skipped, true);
});

test('a corrupt stamp falls back to its mtime until the interval expires', (t) => {
  const { jobs, stamp, startedAt } = sandbox(t);
  fs.writeFileSync(stamp, 'invalid');
  fs.utimesSync(stamp, new Date(t0), new Date(t0));
  assert.equal(jobs.prune(t0 + 60_000).skipped, true);
  assert.equal(jobs.prune(t0 + hour).errors, 0);
  assert.equal(startedAt(), t0 + hour);
});

test('the interval accepts non-negative overrides and defaults to an hour for invalid values', (t) => {
  const { jobs } = sandbox(t);
  jobs.prune(t0);
  for (const invalid of ['-1', 'Infinity', 'invalid', '']) {
    process.env.RELAY_PRUNE_INTERVAL_MS = invalid;
    assert.equal(jobs.prune(t0 + hour - 1).skipped, true);
  }
  process.env.RELAY_PRUNE_INTERVAL_MS = '100';
  assert.equal(jobs.prune(t0 + 99).skipped, true);
  assert.equal(jobs.prune(t0 + 100).errors, 0);
  process.env.RELAY_PRUNE_INTERVAL_MS = '0';
  assert.equal(jobs.prune(t0 + 100).errors, 0);
});
