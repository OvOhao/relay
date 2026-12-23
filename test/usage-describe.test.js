'use strict';
// A Codex (or Claude) usage reading that failed must not look like 0%: `relay list`, relay_status and the panel say
// "usage unknown (<reason>)". Each worker's own token totals (tokens.jsonl) are shown next to the percentage, so a
// provider-side reset of the weekly window (the percentage back to 0) can be told apart from "nothing was used".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SRC = path.join(__dirname, '..', 'src');
const H = 3600;

function home() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-usage-describe-')));
  process.env.RELAY_HOME = path.join(root, 'home');
  fs.mkdirSync(process.env.RELAY_HOME, { recursive: true });
  return root;
}

const sample = fs.readFileSync(path.join(__dirname, 'fixtures', 'usage-2026-12.txt'), 'utf8');
const sampleAt = Date.UTC(2026, 11, 18, 12, 30); // 23:30 in Guadalcanal

test('December /usage reads both account windows, elapsed time and time-zone resets', () => {
  const usage = require(`${SRC}/core/usage`);
  const data = usage.parseUsage(sample, sampleAt);
  assert.deepEqual(data.session, {
    label: 'Current session', pct: 9, elapsedMin: 80, windowMin: 300,
    resetsText: 'Dec 19 at 3:10am (Pacific/Guadalcanal)', resetsAt: Date.UTC(2026, 11, 18, 16, 10) / 1000,
  });
  assert.deepEqual(data.week, {
    label: 'Current week (all models)', pct: 12, day: 2, windowDays: 7,
    resetsText: 'Dec 24 at 9am (Pacific/Guadalcanal)', resetsAt: Date.UTC(2026, 11, 23, 22) / 1000,
  });
  assert.deepEqual(data.others.map(r => [r.label, r.pct]), [['Current week (Fable)', 0]]);
  assert.doesNotMatch(usage.describe({ data }), /Fable/);
  assert.equal(usage.weekStartMs({ data }), Date.UTC(2026, 11, 16, 22));
});

test('old /usage, arbitrary intervening details, and optional resets', () => {
  const { parseUsage } = require(`${SRC}/core/usage`);
  const old = parseUsage('Current session: 2% used · resets 5pm (UTC)\r\nCurrent week (all models): 20% used - resets Dec 21, 4pm (UTC)', sampleAt);
  assert.deepEqual(old.session, { label: 'Current session', pct: 2, resetsText: '5pm (UTC)', resetsAt: Date.UTC(2026, 11, 18, 17) / 1000 });
  assert.equal(old.week.resetsAt, Date.UTC(2026, 11, 21, 16) / 1000);
  const data = parseUsage([
    'Current week (Opus): 0.5% used',
    'Current session: 6% used · today · 35m of 5h · extra · resets 4pm (UTC)',
    'Current week (all models): 27% used • day 3 of 7 · extra',
  ].join('\n'), sampleAt);
  assert.equal(data.session.elapsedMin, 35);
  assert.equal(data.session.resetsAt, Date.UTC(2026, 11, 18, 16) / 1000);
  assert.deepEqual(data.week, { label: 'Current week (all models)', pct: 27, day: 3, windowDays: 7, resetsText: '', resetsAt: null });
  assert.deepEqual(data.others, [{ label: 'Current week (Opus)', pct: 0.5, resetsAt: null, resetsText: '' }]);
  assert.match(require(`${SRC}/core/usage`).describe({ data }), /week 27% used, Opus week 0\.5% used/);
});

test('model weeks alone supply neither a cap nor a reset and cannot lift a limit', async t => {
  const root = home();
  const usage = require(`${SRC}/core/usage`);
  const store = require(`${SRC}/core/store`);
  const { dailyCap } = require(`${SRC}/core/engine`);
  const models = ['Fable', 'Opus', 'Sonnet'];
  const data = usage.parseUsage(models.map(m => `Current week (${m}): 100% used · resets 4pm (UTC)`).join('\n'), sampleAt);
  assert.equal(data.week, null);
  assert.equal(data.session, null);
  assert.deepEqual(data.others.map(r => r.label), models.map(m => `Current week (${m})`));
  assert.equal(dailyCap(data, sampleAt / 1000).unknown, true);
  assert.equal(usage.weekStartMs({ data }), null);
  assert.match(usage.describe({ data }), /usage unknown/);

  t.mock.method(store, 'nowSec', () => sampleAt / 1000);
  store.save([store.newAccount('a', path.join(root, 'a'))]);
  const backend = require(`${SRC}/core/backends/claude`);
  let reading = usage.parseUsage(sample.replace('9% used', '100% used'), sampleAt);
  t.mock.method(backend, 'readUsage', async () => ({ data: reading }));
  await usage.refresh('a');
  assert.equal(store.get('a').blockedUntil, reading.session.resetsAt);
  assert.equal(store.get('a').blockedReason, 'five_hour');
  reading = data;
  await usage.refresh('a', { recheck: true });
  assert.equal(store.get('a').blockedReason, 'five_hour');
  reading = usage.parseUsage(sample.replace('12% used', '99% used'), sampleAt);
  await usage.refresh('a', { recheck: true });
  assert.equal(store.get('a').blockedUntil, reading.week.resetsAt);
  assert.equal(store.get('a').blockedReason, 'seven_day');
});

test('discard mislabelled cache entries before scheduling, status and even a failed refresh', async t => {
  const root = home();
  const usage = require(`${SRC}/core/usage`);
  const store = require(`${SRC}/core/store`);
  const { pickOrder, workerCaps } = require(`${SRC}/core/engine`);
  t.mock.method(store, 'nowSec', () => sampleAt / 1000);
  const accounts = ['broken', 'valid', 'cx'].map(n => store.newAccount(n, path.join(root, n), n + '@x.com'));
  accounts[2].provider = 'codex';
  store.save(accounts);
  store.saveSettings({ jobsPerWorker: 3 });
  const data = usage.parseUsage(sample, sampleAt);
  const entry = { at: Date.now(), okAt: Date.now(), data };
  fs.writeFileSync(path.join(process.env.RELAY_HOME, 'usage.json'), JSON.stringify({
    broken: { ...entry, data: { session: null, week: data.others[0], others: [] } },
    valid: entry,
    cx: { ...entry, data: { week: { label: 'Current week', pct: 0, windowMins: 10080 } } },
  }));
  assert.deepEqual(usage.stale(60000), ['broken']);
  assert.equal(usage.readCache().broken, undefined);
  const caps = workerCaps(accounts);
  assert.equal(caps.get('broken').unknown, true);
  assert.equal(caps.get('valid').cap, 3);
  assert.equal(caps.get('valid').spare.toFixed(1), '16.3');
  assert.equal(pickOrder(accounts)[0].x.name, 'valid');
  const text = require(`${SRC}/core/workers`).statusText();
  assert.match(text, /broken@x.com .*usage unknown .*usage unknown → cap 2/);
  assert.match(text, /valid@x.com .*5h window 9% used, week 12% used, resets .*daily spare 16\.3%\/day → cap 3 .*next in line/);
  t.mock.method(require(`${SRC}/core/backends/claude`), 'readUsage', async () => ({ error: 'timeout', timedOut: true }));
  assert.equal((await usage.refresh('broken')).data, null);
  assert.deepEqual(usage.readCache().valid, entry);
});

test('describe: numbers, numbers after a failed try, and no numbers at all', () => {
  home();
  const { describe } = require(`${SRC}/core/usage`);
  const when = (s) => `T${s}`;
  const now = 1796205600000;
  const week = { label: 'Current week', pct: 0, resetsAt: 1796791560, windowMins: 10080 };
  assert.equal(describe(undefined), 'usage unknown (not read yet)');
  assert.equal(describe({ at: now, okAt: null, error: 'timed out after 60 s', data: null }), 'usage unknown (timed out after 60 s)');
  assert.equal(describe({ at: now, okAt: null, data: null }), 'usage unknown (no numbers in the last reading)');
  assert.equal(describe({ at: now, okAt: now, data: { session: null, week, others: [] } }, { provider: 'codex', when, now }), 'week 0% used, resets T1796791560');
  assert.equal(describe({ at: now, okAt: now - 3 * H * 1000, error: 'codex app-server stopped', data: { session: { pct: 5 }, week, others: [] } }, { provider: 'codex', when, now }),
    'session window 5% used, week 0% used, resets T1796791560; last reading failed (codex app-server stopped), numbers from 3 h ago');
  // an error older than the last good reading is history, not a failure
  assert.equal(describe({ at: now, okAt: now, error: 'old', data: { session: { pct: 12 }, week: { pct: 20 }, others: [] } }), '5h window 12% used, week 20% used');
});

test('Codex reader: the codex limit from rateLimits, or from rateLimitsByLimitId when rateLimits has no window', () => {
  const codex = require(`${SRC}/core/backends/codex`);
  const win = { usedPercent: 20, windowDurationMins: 10080, resetsAt: 1796549093 };
  // the Codex CLI 0.170 answer carries both shapes
  assert.equal(codex.rowsFromRateLimits(codex.codexLimit({ rateLimits: { limitId: 'codex', primary: win, secondary: null }, rateLimitsByLimitId: { codex: { primary: win } } })).week.pct, 20);
  assert.equal(codex.rowsFromRateLimits(codex.codexLimit({ rateLimits: { limitId: 'codex', primary: null, secondary: null }, rateLimitsByLimitId: { codex: { limitId: 'codex', primary: win } } })).week.pct, 20);
  assert.equal(codex.rowsFromRateLimits(codex.codexLimit({ rateLimitsByLimitId: { other: { primary: { ...win, usedPercent: 7 } } } })).week.pct, 7);
  assert.equal(codex.rowsFromRateLimits(codex.codexLimit({ rateLimits: { primary: null, credits: { hasCredits: true } } })), null, 'credits only: no numbers, so the reading fails instead of showing 0%');
});

test('relay list and relay_status: usage unknown (reason) for a failed reading, and token totals since the week began', () => {
  const root = home();
  const store = require(`${SRC}/core/store`);
  store.save([
    { ...store.newAccount('lead', path.join(root, 'home', 'accounts', 'lead'), 'lead@x.com'), desktop: true },
    { ...store.newAccount('cx-ok', path.join(root, 'home', 'codex', 'ok'), 'ok@x.com'), provider: 'codex', model: 'gpt-test' },
    { ...store.newAccount('cx-bad', path.join(root, 'home', 'codex', 'bad'), 'bad@x.com'), provider: 'codex', model: 'gpt-test' },
  ]);
  const now = Date.now();
  const nowSec = Math.floor(now / 1000);
  // cx-ok: its weekly window began 2 hours ago (the provider reset it); cx-bad: its only reading failed
  fs.writeFileSync(path.join(process.env.RELAY_HOME, 'usage.json'), JSON.stringify({
    'cx-ok': { at: now, okAt: now, data: { session: null, week: { label: 'Current week', pct: 0, resetsAt: nowSec + 7 * 24 * H - 2 * H, windowMins: 10080 }, others: [] } },
    'cx-bad': { at: now, okAt: null, error: 'Failed to synchronize managed preferences (code -32600)', data: null },
  }));
  const line = (account, agoSec, input) => JSON.stringify({ at: now - agoSec * 1000, provider: 'codex', category: 'worker', account, jobId: 'j', tokens: { input, cacheWrite: 0, cached: 0, output: 0, reasoning: 0, costUsd: 0, calls: 1 } });
  fs.writeFileSync(path.join(process.env.RELAY_HOME, 'tokens.jsonl'), [
    line('cx-ok', 3 * H, 5e6), // before the reset: last 7 days only
    line('cx-ok', 1 * H, 2e6), // after it
    line('cx-ok', 8 * 24 * H, 9e6), // older than 7 days
    line('cx-bad', 5 * H, 3e6),
  ].join('\n') + '\n');

  const tokens = require(`${SRC}/core/tokens`);
  const per = tokens.byAccount({ now });
  assert.deepEqual([per['cx-ok'].runs, per['cx-ok'].input, per['cx-bad'].input], [2, 7e6, 3e6]);

  const env = { ...process.env, RELAY_TEST: '1' };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [path.join(SRC, 'cli.js'), 'list'], { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /cx-bad[^\n]*\n {4}usage unknown \(Failed to synchronize managed preferences \(code -32600\)\)\n {4}tokens last 7 days: 3\.0M tokens in 1 run\n/);
  assert.match(r.stdout, /cx-ok[^\n]*\n {4}week 0% used, resets [^\n]+\n {4}tokens since the week began .+?: 2\.0M tokens in 1 run; last 7 days: 7\.0M tokens in 2 runs\n/);
  assert.doesNotMatch(r.stdout.split('cx-bad')[1].split('\n').slice(0, 2).join('\n'), /0% used/);

  const { statusText } = require(`${SRC}/core/workers`);
  const text = statusText();
  assert.match(text, /bad@x\.com[^\n]*\(usage unknown \(Failed to synchronize managed preferences \(code -32600\)\); tokens last 7 days: 3\.0M tokens in 1 run\)/);
  assert.match(text, /ok@x\.com[^\n]*\(week 0% used, resets [^;]+; tokens since the week began .+?: 2\.0M tokens in 1 run; last 7 days: 7\.0M tokens in 2 runs\)/);
});
