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
