'use strict';
// Keeping Relay light: the tray app and every tool call read job records incrementally (a changed file is parsed
// again, an unchanged one is not), finished records past their retention shrink, and the panel's server builds nothing
// while no panel listens and stops every timer when the app quits.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');

function sandbox() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-light-test-')));
  Object.assign(process.env, { RELAY_HOME: path.join(root, 'home'), RELAY_HUB: path.join(root, 'hub') });
  fs.mkdirSync(process.env.RELAY_HUB, { recursive: true });
  for (const k of Object.keys(require.cache)) if (k.startsWith(SRC)) delete require.cache[k];
  const jobs = require(`${SRC}/core/jobs`);
  const fslock = require(`${SRC}/core/fslock`);
  // count the records parsed: jobs.read goes through fslock.readJson
  let parses = 0;
  const readJson = fslock.readJson;
  fslock.readJson = (f, fb) => { if (f.startsWith(jobs.dir())) parses++; return readJson(f, fb); };
  // a record written the way jobs.js writes one (an atomic rename)
  jobs.write = (rec) => { fs.mkdirSync(jobs.dir(), { recursive: true }); fslock.writeJson(jobs.jobFile(rec.id), rec); };
  return { root, jobs, parses: () => { const n = parses; parses = 0; return n; } };
}
const record = (id, state, extra = {}) => ({ id, state, title: `t-${id}`, project: 'p', cwd: '/tmp/p', createdAt: Date.now(), report: 'x'.repeat(2000), checks: [{ out: 'y'.repeat(2000) }], ...extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T = require('./helpers/timing');

test('listLight parses a record once and again only when it changes; heavy fields are left out', async () => {
  const { jobs, parses } = sandbox();
  for (let i = 0; i < 5; i++) jobs.write(record(`job-${i}`, 'done', { finishedAt: Date.now(), violations: [{ path: 'a', kind: 'changed' }] }));
  jobs.write(record('job-p', 'parked', { wakeAt: Date.now() + 60000, manualChecks: [{ at: Date.now() }] }));

  const first = jobs.listLight();
  assert.equal(first.length, 6);
  assert.equal(parses(), 6);
  const p = first.find((j) => j.id === 'job-p');
  assert.equal(p.state, 'parked');
  assert.equal(p.manualChecks.length, 1);
  for (const j of first) for (const k of ['report', 'checks', 'violations', 'request']) assert.equal(j[k], undefined, `${k} is not kept`);

  assert.equal(jobs.listLight().length, 6);
  assert.equal(parses(), 0, 'nothing changed: nothing parsed');

  await sleep(20); // a new mtime
  jobs.write(record('job-1', 'done', { finishedAt: Date.now(), title: 'renamed' }));
  assert.equal(jobs.listLight().find((j) => j.id === 'job-1').title, 'renamed');
  assert.equal(parses(), 1, 'only the changed record');

  fs.rmSync(jobs.jobFile('job-2'));
  assert.equal(jobs.listLight().length, 5);
  assert.equal(parses(), 0);

  // the once-a-minute re-check stats every file but parses none that did not change
  assert.equal(jobs.listLight({ now: Date.now() + 61000 }).length, 5);
  assert.equal(parses(), 0);
});

test('listParked reads 4 KB of each record and parses only the parked ones; a state past the first 4 KB is still found', () => {
  const { jobs, parses } = sandbox();
  for (let i = 0; i < 8; i++) jobs.write(record(`done-${i}`, 'done', { finishedAt: Date.now() }));
  jobs.write(record('park-a', 'parked'));
  // a record whose top-level state comes after a long field: the peek finds no state and the record is parsed
  jobs.write({ id: 'park-b', big: 'z'.repeat(9000), nested: { state: 'done' }, state: 'parked' });
  assert.equal(jobs.peekState(jobs.jobFile('done-0')), 'done');
  assert.equal(jobs.peekState(jobs.jobFile('park-b')), null);

  assert.deepEqual(jobs.listParked().map((j) => j.id).sort(), ['park-a', 'park-b']);
  assert.equal(parses(), 3, 'park-b once to learn its state, then both parked records in full');
  assert.deepEqual(jobs.listParked().map((j) => j.id).sort(), ['park-a', 'park-b']);
  assert.equal(parses(), 0, 'warm: nothing changed, nothing parsed');
  jobs.write(record('park-a', 'parked', { wakeAt: 1 }));
  assert.equal(jobs.listParked().find((j) => j.id === 'park-a').wakeAt, 1);
  assert.equal(parses(), 1, 'only the parked record that changed');
  jobs.write(record('park-a', 'done', { finishedAt: Date.now() }));
  assert.deepEqual(jobs.listParked().map((j) => j.id), ['park-b'], 'a record that leaves parked is dropped');
  assert.equal(jobs.listParked().find((j) => j.id === 'park-b').big.length, 9000, 'parked records come back in full');
});

test('listRecent: unfinished jobs and jobs finished in the last day, in full; older finished ones are not parsed', () => {
  const { jobs, parses } = sandbox();
  const old = Date.now() - 3 * 86400e3;
  jobs.write(record('old-done', 'done', { finishedAt: old }));
  fs.utimesSync(jobs.jobFile('old-done'), new Date(old), new Date(old));
  jobs.write(record('new-done', 'failed', { finishedAt: Date.now(), flags: ['CHECKS_FAILED'] }));
  jobs.write(record('queued-1', 'queued'));
  parses();
  const got = jobs.listRecent();
  assert.deepEqual(got.map((j) => j.id).sort(), ['new-done', 'queued-1']);
  assert.ok(got.every((j) => typeof j.report === 'string'), 'in full');
  assert.equal(parses(), 2);
});

test('prune keeps a summary past 30 days and expires old orphan logs too', () => {
  const { jobs } = sandbox();
  const old = Date.now() - 31 * 86400e3;
  jobs.write(record('gone-1', 'done', { finishedAt: old }));
  fs.writeFileSync(jobs.logFile('gone-1'), 'log');
  jobs.write(record('keep-1', 'done', { finishedAt: Date.now() }));
  fs.writeFileSync(jobs.logFile('keep-1'), 'log');
  jobs.write(record('park-1', 'parked', { createdAt: old }));
  fs.writeFileSync(jobs.logFile('orphan-old'), 'log');
  fs.utimesSync(jobs.logFile('orphan-old'), new Date(old), new Date(old));
  fs.writeFileSync(jobs.logFile('orphan-new'), 'log');
  jobs.prune();
  const left = fs.readdirSync(jobs.dir()).sort();
  assert.deepEqual(left, ['gone-1.json', 'keep-1.json', 'keep-1.log', 'orphan-new.log', 'park-1.json']);
  assert.equal(jobs.read('gone-1').report, undefined);
  assert.equal(jobs.read('gone-1').reportPreview.length, 1500);
});

test('the panel server builds nothing while no panel listens, pushes a change to one that does, and stops every timer on close', async () => {
  const { root } = sandbox();
  const memory = require(`${SRC}/core/memory`);
  const recent = memory.recentRuns;
  let built = 0;
  memory.recentRuns = (...a) => { built++; return recent(...a); };
  const { createServer } = require(`${SRC}/server`);
  const srv = await createServer({ shell: {} });
  try {
    assert.ok(srv.timerCount() > 5, 'the background timers are registered');
    // a worker run appears: with no panel listening, the 2 s tick only updates the count (nothing is built)
    const runs = path.join(process.env.RELAY_HOME, 'runs');
    fs.mkdirSync(runs, { recursive: true });
    fs.writeFileSync(path.join(runs, 'r1.json'), JSON.stringify({ id: 'r1', pid: process.pid, status: 'running', account: 'w1', updatedAt: Date.now() }));
    await sleep(2600);
    assert.equal(built, 0, 'no panel: the runs event was not built');

    // a panel connects; the next change reaches it
    const token = new URL(srv.url).searchParams.get('t');
    const ctl = new AbortController();
    const res = await fetch(`${srv.origin}/api/events`, { headers: { cookie: `relay=${token}` }, signal: ctl.signal });
    const reader = res.body.getReader();
    let text = '';
    const pump = (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; text += Buffer.from(value).toString(); } } catch { /* closed */ } })();
    await T.until(() => srv.clientCount() === 1).catch(() => {});
    assert.equal(srv.clientCount(), 1);
    fs.writeFileSync(path.join(runs, 'r1.json'), JSON.stringify({ id: 'r1', pid: process.pid, status: 'running', account: 'w2', updatedAt: Date.now() }));
    await T.until(() => /"type":"runs"/.test(text)).catch(() => {});
    assert.match(text, /"type":"runs"/);
    assert.ok(built >= 1);

    srv.close();
    assert.equal(srv.timerCount(), 0, 'every timer stopped');
    assert.equal(srv.clientCount(), 0, 'the event stream ended');
    await pump;
    ctl.abort();
    await assert.rejects(fetch(`${srv.origin}/api/state`), 'the port is closed');
  } finally {
    srv.close();
    memory.recentRuns = recent;
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); } catch { /* a helper the server started may still be writing */ }
  }
});

test('the panel draws nothing while hidden and runs no endless animation', () => {
  const ui = fs.readFileSync(path.join(__dirname, '..', 'ui', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'ui', 'style.css'), 'utf8');
  // hidden: the event stream closes and the poll and the ticker stop; schedule/render only mark the panel dirty
  const hide = ui.slice(ui.indexOf('function setShown(v)'), ui.indexOf('const updateShown'));
  assert.match(hide, /es\.close\(\)/);
  assert.match(hide, /clearTimeout\(pollTimer\)/);
  assert.match(hide, /clearInterval\(tickTimer\)/);
  assert.match(ui, /function schedule\(\) \{\r?\n {2}if \(!SHOWN\) \{ S\.dirty = true; return; \}/);
  assert.match(ui, /window\.relayShown = /);
  // only the small spinner (shown during a sign-in, a reading or a pending check) may loop
  const loops = css.split('\n').filter((l) => /infinite/.test(l));
  assert.deepEqual(loops.map((l) => l.trim().split(' ')[0]), ['.spin']);
  const main = fs.readFileSync(path.join(SRC, 'main.js'), 'utf8');
  assert.match(main, /visualEffectState: 'followWindow'/);
  assert.match(main, /app\.on\('before-quit', shutDown\)/);
});
