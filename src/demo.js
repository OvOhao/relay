'use strict';
// Throwaway demo accounts and a fake `claude`, so the panel can be looked at in every state without touching your
// real sign-ins or using any quota. Used by `node src/dev.js --demo` (a browser), `npm start -- --demo` (the app) and
// scripts/screenshots.js (the README pictures). Every name, project and number below is invented.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const MIN = 60e3;
const HOUR = 3600e3;

// Nothing of the shell the demo is started from may reach it: a Relay worker's or a Claude session's variables would
// point it at real folders. The home folder is a demo one too, so a path built from it cannot reach ~/.relay or ~/.claude.
function isolate(root) {
  for (const k of Object.keys(process.env)) {
    if (k !== 'RELAY_DEMO_SNAPSHOT' && /^(RELAY_|FAKE_|CLAUDE|CODEX_|ANTHROPIC_|OPENAI_)/.test(k)) delete process.env[k];
  }
  const user = path.join(root, 'user');
  for (const d of ['state', 'hub', 'desktop', 'user', path.join('home', 'runs'), path.join('home', 'jobs')]) fs.mkdirSync(path.join(root, d), { recursive: true });
  Object.assign(process.env, {
    HOME: user,
    USERPROFILE: user,
    RELAY_HOME: path.join(root, 'home'),
    RELAY_HUB: path.join(root, 'hub'),
    RELAY_DESKTOP_DIR: path.join(root, 'desktop'), // not the real Claude app's session folders
    RELAY_LOCAL_COMPUTE: 'off', // no look at this computer's processes
    RELAY_NO_BROWSER: '1',
  });
}

// The parked job's runner and the queue timer are processes of their own, which outlive the app on purpose. The demo's
// must not: they end with it, and its folder goes too.
function cleanUpOnExit(root) {
  // Node ends on Ctrl-C without an 'exit' event unless the signal is handled; the app (src/main.js) handles its own.
  if (!process.versions.electron) for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) process.on(sig, () => process.exit(code));
  process.on('exit', () => {
    const jobs = require('./core/jobs');
    const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
    const stop = (pid) => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } };
    let names = [];
    try { names = fs.readdirSync(path.join(root, 'home', 'jobs')).filter((n) => n.endsWith('.json')); } catch { /* none */ }
    for (const n of names) {
      const job = read(path.join(root, 'home', 'jobs', n));
      if (job?.pid && job.pid !== process.pid && jobs.runnerAlive(job)) stop(job.pid);
    }
    const timer = read(path.join(root, 'home', 'queue.json'))?.timer;
    if (timer && timer !== process.pid) stop(timer);
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* a file is still open: left in the temp folder */ }
    // Electron's helper processes write their caches once more while they end: remove the folder again after them.
    if (process.versions.electron && process.platform !== 'win32') {
      try { spawn('/bin/sh', ['-c', 'sleep 3; rm -rf -- "$1"', 'sh', root], { detached: true, stdio: 'ignore', cwd: '/' }).unref(); } catch { /* left in the temp folder */ }
    }
  });
}

// signedOut: also list an account that needs a sign-in (left out of the README pictures).
function seedDemo({ claudeCmd = [process.execPath, path.join(__dirname, '..', 'test', 'fake-claude.js')], signedOut = true } = {}) {
  const root = path.join(os.tmpdir(), `relay-demo-${process.pid}`); // fresh folder every run
  fs.rmSync(root, { recursive: true, force: true });
  isolate(root);
  cleanUpOnExit(root);

  // [5-hour %, hours to its reset, week %, hours to its reset]. blake has plenty left; casey has little of the week
  // left for the days that remain, so weekly pacing holds it to one job; dana is at its 5-hour limit.
  const numbers = { alex: [38, 2.6, 46, 74], blake: [46, 3.2, 31, 98], casey: [22, 4.1, 88, 80], dana: [100, 1.7, 57, 52], 'codex-team': [28, 3.4, 40, 90] };
  Object.assign(process.env, {
    FAKE_STATE: path.join(root, 'state'),
    FAKE_DELAY_MS: '1800',
    FAKE_LOGIN_MS: '8000',
    FAKE_PLAN: JSON.stringify({ blake: ['ok', 'limit:9000', 'ok'], casey: ['ok'] }),
    FAKE_SIGNED_OUT: 'eli',
    FAKE_USAGE: JSON.stringify(numbers), // what /usage says for each
    RELAY_CLAUDE_CMD: JSON.stringify(claudeCmd),
    // the same way of starting Node as for the fake `claude`: in the app, process.execPath alone is Electron
    RELAY_CODEX_CMD: JSON.stringify([...claudeCmd.slice(0, -1), path.join(__dirname, '..', 'test', 'fake-codex.js')]),
  });

  const store = require('./core/store');
  const memory = require('./core/memory');
  const taskDoc = require('./core/task-doc');
  const now = Date.now();
  const home = path.join(root, 'home');
  const write = (name, value) => fs.writeFileSync(path.join(home, name), JSON.stringify(value));
  const folder = (name) => { const d = path.join(root, name); fs.mkdirSync(d, { recursive: true }); return d; };
  const shop = folder('web-shop');
  const docs = folder('docs-site');

  /* accounts: the leader (alex), its workers, and a Codex worker */
  const resetAt = (hrs) => Math.ceil((now / 1000 + hrs * 3600) / 600) * 600; // on a round ten minutes
  const mk = (name, extra = {}) => ({ ...store.newAccount(name, path.join(home, 'accounts', name), `${name}@example.com`), plan: 'max', ...extra });
  const codexHome = path.join(home, 'codex', 'codex-team');
  fs.mkdirSync(codexHome, { recursive: true });
  store.save([
    mk('alex', { desktop: true }),
    mk('blake', { model: 'sonnet' }),
    mk('casey', { model: 'opus', weeklyPacing: true }),
    mk('dana', { model: 'haiku', tier: 2, blockedUntil: resetAt(numbers.dana[1]), blockedReason: 'five_hour' }),
    ...(signedOut ? [mk('eli', { plan: 'pro', needsLogin: true })] : []),
    { ...store.newAccount('codex-team', codexHome, ''), provider: 'codex', plan: 'pro', model: 'gpt-6-astra', effort: 'high' },
  ]);
  write('leader.json', { email: 'alex@example.com', registered: true, at: now });

  /* the numbers the panel would have read from `claude -p /usage` */
  const row = (label, pct, hrs, windowMins) => ({ label, pct, resetsAt: resetAt(hrs), resetsText: '', windowMins });
  const others = { alex: 12, blake: 9 };
  write('usage.json', Object.fromEntries(Object.entries(numbers).map(([name, [s, sh, w, wh]]) => [name, { at: now, okAt: now, data: {
    session: row('Current session', s, sh, 300),
    week: row('Current week (all models)', w, wh, 7 * 1440),
    others: others[name] ? [row('Current week (Fable)', others[name], wh, 7 * 1440)] : [],
  } }])));

  /* two running jobs (no process behind them; a later updatedAt keeps them listed) */
  const running = (id, job) => write(path.join('runs', `${id}.json`), {
    id, pid: null, updatedAt: now + 24 * HOUR, kind: 'worker', status: 'running', ownerLeader: 'alex', project: path.basename(job.cwd), ...job,
  });
  running('demo-cart', { cwd: shop, thread: 'saved-cart', title: 'Add a saved-cart page', account: 'blake', model: 'claude-sonnet-5-6',
    startedAt: now - 14 * MIN, workerAt: now - 14 * MIN, lastLine: 'Edit src/cart/SavedCart.jsx' });
  running('demo-tests', { cwd: shop, thread: 'checkout-tests', title: 'Write tests for the checkout API', account: 'codex-team', provider: 'codex', model: 'gpt-6-astra',
    startedAt: now - 6 * MIN, workerAt: now - 6 * MIN, lastLine: 'Bash npm test' });

  /* a parked job on casey (wakes in 40 min; "Check progress" on its card wakes it now) and one queued for dana, which
     starts when dana's 5-hour window resets */
  const job = (id, state, cwd, thread, title, task, extra) => ({
    id, state, request: { task, cwd, thread, ...(extra.pinnedAccount ? { account: extra.pinnedAccount } : {}) }, cwd, project: path.basename(cwd), title,
    provider: 'claude', priority: 'normal', ownerLeader: 'alex', pid: null, wakes: 0, ...extra,
  });
  const parked = job('demo-index', 'parked', shop, 'search-index', 'Rebuild the product search index', 'Rebuild the product search index and check that search finds new products', {
    account: 'casey', sessionId: 'sess-demo', createdAt: now - 50 * MIN, wakeAt: now + 40 * MIN, parkedAt: now - 20 * MIN, parkSeenAt: now,
    parkCheck: 'whether the index build finished', report: 'Started the index build and verified that it runs. Log: logs/index-build.log.',
  });
  const queued = job('demo-guide', 'queued', docs, 'getting-started', 'Proofread the getting-started guide', 'Proofread the getting-started guide and fix unclear steps', {
    createdAt: now - 9 * MIN, pinnedAccount: 'dana',
  });
  for (const j of [parked, queued]) write(path.join('jobs', `${j.id}.json`), j);

  /* the task overview: one card per line of work, one of them with a decision for you */
  const done = (id, cwd, thread, title, account, extra = {}) => ({ id, cwd, title, account, provider: 'claude', ownerLeader: 'alex', request: { task: title, thread }, ...extra });
  const update = (u) => `\`\`\`relay-task-update\n${JSON.stringify(u)}\n\`\`\`\n`;
  const cart = done('demo-cart-1', shop, 'saved-cart', 'Add a saved-cart page', 'blake');
  const tests = done('demo-tests-1', shop, 'checkout-tests', 'Write tests for the checkout API', 'codex-team', { provider: 'codex' });
  const events = [ // [minutes ago, job, state, report]
    [260, done('demo-links', docs, 'broken-links', 'Fix broken links in the docs', 'casey'), 'done', update({ status_done: 'All links work', log: 'Fixed 14 links' })],
    [150, done('demo-images', shop, 'image-loading', 'Load product images faster', 'blake'), 'done', update({ status_done: 'Images load lazily', log: 'Product page loads faster' })],
    [35, done('demo-guest', shop, 'guest-checkout', 'Plan guest checkout', 'casey'), 'done', update({
      status_done: 'Compared both options', status_next: 'Build the option you choose', log: 'Plan is ready',
      open_add: ['[user] Should guest checkout ask for an email address before or after payment?'],
    })],
    [20, parked, 'parked', update({ status_doing: 'Index build is running', status_next: 'Check that search finds new products', log: 'Started the index build' })],
    [14, cart, 'handoff', update({ status_doing: 'Building the saved-cart page', status_next: 'Connect it to the checkout form', log: 'Cart data is stored' })],
    [14, cart, 'running'],
    [9, queued, 'queued'],
    [6, tests, 'handoff', update({ status_doing: 'Covering failed payments', status_next: 'Add tests for discount codes', log: 'Basic checkout is covered' })],
    [6, tests, 'running'],
  ];
  const at = new Map();
  for (const [ago, j, state, report] of events) {
    taskDoc.event(j, state, report);
    at.set(j.request.thread, new Date(now - ago * MIN).toISOString());
  }
  const threads = path.join(home, 'leaders', 'alex', 'threads.json'); // written just now: give each its own time
  const rows = JSON.parse(fs.readFileSync(threads, 'utf8'));
  fs.writeFileSync(threads, JSON.stringify(rows.map((r) => ({ ...r, at: at.get(r.thread), stateAt: at.get(r.thread) }))));

  /* finished worker runs, for the panel's "Recent" list */
  const finished = (cwd, ago, thread, account, title, ok = true) => memory.appendLedger(cwd, { at: now - ago * MIN, thread, account: `${account}@example.com`, title, summary: 'demo', ok });
  finished(docs, 260, 'broken-links', 'casey', 'Fix broken links in the docs');
  finished(shop, 190, 'ci', 'dana', 'Fix the flaky browser test', false);
  finished(shop, 150, 'image-loading', 'blake', 'Load product images faster');
  finished(shop, 35, 'guest-checkout', 'casey', 'Plan guest checkout');

  console.log(`demo project folder: ${shop}`);
  return root;
}

module.exports = { seedDemo };
