'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function panel(script = ['../ui/app.js', '../src/panel-accounts.js'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n')) {
  class Element {
    constructor() { this.children = []; this.attrs = {}; this.style = { setProperty(k, v) { this[k] = v; } }; }
    append(child) { this.children.push(child); }
    querySelector(selector) {
      const index = this.children.findIndex(c => c.attrs?.['data-act'] && selector === `[data-act="${c.attrs['data-act']}"]`);
      return index < 0 ? null : { after: child => this.children.splice(index + 1, 0, child) };
    }
    setAttribute(key, value) { this.attrs[key] = value; }
    get textContent() { return this.children.map(c => c.textContent).join(' '); }
  }
  const document = {
    documentElement: { classList: { contains: () => false } }, hidden: true, addEventListener() {},
    createElement: () => new Element(), createElementNS: () => new Element(), createTextNode: text => ({ textContent: text }),
  };
  const context = vm.createContext({ document, Node: Element, window: { addEventListener() {} },
    matchMedia: () => ({ matches: true }), fetch: () => new Promise(() => {}) });
  const run = source => vm.runInContext(source, context);
  run(script);
  return { run, context };
}

function sandbox() {
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'relay-panel-'));
  Object.assign(process.env, {
    RELAY_HOME: path.join(root, 'home'), RELAY_HUB: path.join(root, 'hub'), FAKE_STATE: path.join(root, 'state'),
    RELAY_CLAUDE_CMD: JSON.stringify([process.execPath, path.join(__dirname, 'fake-claude.js')]),
    RELAY_DESKTOP_DIR: path.join(root, 'desktop'), RELAY_LOGOUT_ON_REMOVE: '1',
  });
  fs.mkdirSync(process.env.FAKE_STATE);
  return { store: require('../src/core/store'), memory: require('../src/core/memory') };
}

async function servedPanel(t) {
  // These cards use fixed readings. A slow startup can otherwise refresh the
  // fixtures or leave a reader finishing in the next test's Relay home.
  t.mock.method(require('../src/core/usage'), 'stale', () => []);
  const srv = await require('../src/server').createServer();
  t.after(() => srv.close());
  const cookie = 'relay=' + new URL(srv.url).searchParams.get('t');
  const request = (url, opts) => fetch(srv.origin + url, { ...opts, headers: { ...opts?.headers, cookie } });
  const { context, run } = panel(await (await request('/app.js')).text());
  context.fetch = request;
  context.state = await (await request('/api/state')).json();
  run('applyState(state)');
  return { context, run, request };
}

test('served panel shows per-project health and removes a duplicate only after its running job finishes', async t => {
  const { store, memory } = sandbox();
  const dir = path.join(store.home(), 'accounts', 'copy');
  fs.mkdirSync(dir, { recursive: true });
  store.save([store.newAccount('main', path.join(store.home(), 'accounts', 'main'), 'test@x.com'),
    store.newAccount('copy', dir, 'test@x.com')]);
  store.saveSettings({ language: 'zh' });
  const main = store.get('main').configDir;
  fs.mkdirSync(main, { recursive: true });
  fs.writeFileSync(path.join(main, '.claude.json'), JSON.stringify({ projects: { [path.resolve('/work')]: { hasTrustDialogAccepted: true } } }));
  const at = Date.now();
  const rec = { account: 'main', at, trust: { trusted: false, known: true }, results: [] };
  fs.writeFileSync(require('../src/core/health').file(), JSON.stringify({
    'main|/work/alpha': { ...rec, root: '/work/alpha' },
    'main|/work/beta': { ...rec, root: '/work/beta', limited: { at } },
    'main|/work/gamma': { ...rec, root: '/work/gamma', results: [{ name: 'ssh', status: 'skipped', reason: 'untrusted' }] },
  }));
  memory.writeRun('existing', { account: 'copy', status: 'running', title: 'still running', updatedAt: at });
  const { context, run, request } = await servedPanel(t);
  const line = run('accountCard(acctOf("main")).children.find(el => el.attrs["data-key"] === "ah-main")');
  assert.match(line.textContent, /健康：未检查（额度用完）：beta；待复查：gamma ；其余 1 个正常/);
  assert.match(line.className, /acct-health pending/);
  assert.match(line.attrs.title, /\/work\/alpha · ok · \d+:\d\d\n\/work\/beta · 未检查（额度用完） · \d+:\d\d/);
  assert.match(line.attrs.title, /\/work\/gamma · 待复查 · \d+:\d\d/);
  const duplicate = run('acctOf("copy")');
  assert.equal(duplicate.worker, false);
  assert.equal(duplicate.acceptsJobs, false);
  assert.equal(duplicate.cap, null);
  const card = () => run('accountCard(acctOf("copy"))');
  assert.match(card().textContent, /copy.*main.*不接新任务.*移除重复项.*still running/);
  assert.equal(card().children[0].children.at(-1).attrs.disabled, '');
  assert.throws(() => store.remove('copy'), /in use/);
  assert.equal(memory.listRuns()[0].account, 'copy');
  memory.removeRun('existing');
  context.state = await (await request('/api/state')).json();
  run('applyState(state)');
  const button = card().children[0].children.at(-1);
  assert.equal(button.attrs.disabled, undefined);
  context.button = { dataset: { name: button.attrs['data-name'], act: button.attrs['data-act'] } };
  await run('ACT[button.dataset.act](button)');
  assert.equal(store.get('copy'), null);
  assert.ok(store.get('main'));
  assert.ok(fs.existsSync(dir));
  assert.equal(fs.existsSync(path.join(process.env.FAKE_STATE, 'logouts.log')), false);
  assert.deepEqual(await require('../src/core/reconcile').adoptOrphans(), []);
});

test('served account card shows the all-models week, slim session and pace at the time of the reading', async t => {
  const { store } = sandbox();
  store.save([store.newAccount('main', path.join(store.home(), 'accounts', 'main'))]);
  store.saveSettings({ language: 'zh' });
  const at = Date.UTC(2026, 11, 18, 12, 30);
  const sample = fs.readFileSync(path.join(__dirname, 'fixtures', 'usage-2026-12.txt'), 'utf8');
  const data = require('../src/core/usage').parseUsage(sample + '\nCurrent week (Sonnet): 3.5% used', at);
  fs.writeFileSync(path.join(store.home(), 'usage.json'), JSON.stringify({ main: { data, at, okAt: at } }));
  const { run, request } = await servedPanel(t);
  const css = await (await request('/style.css')).text();
  assert.match(css, /\.session \.u-bar \{ height: 3px/);
  assert.match(css, /\.u-pace \{/);
  const card = run('accountCard(acctOf("main"))');
  const rows = card.children.find(el => el.className === 'usage').children;
  assert.deepEqual(rows.map(r => r.className), ['u-row week', 'u-row session', 'u-models']);
  const [week, session] = rows.slice(0, 2).map(r => r.children[1]);
  assert.equal(week.attrs['aria-valuenow'], '12');
  assert.match(week.attrs['aria-label'], /所有模型/);
  assert.match(week.attrs.title, /第 2 天，共 7 天/);
  assert.equal(week.children[1].className, 'u-pace');
  assert.equal(Math.round(parseFloat(week.children[1].style.left)), 23);
  assert.equal(session.attrs['aria-valuenow'], '9');
  assert.equal(Math.round(parseFloat(session.children[1].style.left)), 27);
  assert.equal(rows[1].children[3].textContent, run('t("resets_at", fmtTime(acctOf("main").usage.session.resetsAt))'));
  assert.match(card.textContent, /本周.*12%.*5小时.*9%.*Sonnet 3\.5%/);
  assert.doesNotMatch(card.textContent, /Fable/);
  const onlyModels = run('accountCard({ ...acctOf("main"), usage: { others: acctOf("main").usage.others } })');
  assert.match(onlyModels.textContent, /Sonnet 3\.5%/);
  assert.ok(!onlyModels.children.some(el => el.className === 'usage'));
});

test('weekly pacing is next to Takes jobs, shows a reduced cap and saves immediately', async t => {
  const { store } = sandbox();
  store.save(['a', 'b'].map(n => store.newAccount(n, path.join(store.home(), 'accounts', n))));
  store.saveSettings({ language: 'zh', jobsPerWorker: 3 });
  fs.writeFileSync(path.join(store.home(), 'usage.json'), JSON.stringify({
    a: { data: { week: { pct: 92, resetsAt: store.nowSec() + 2 * 86400 } } },
  }));
  const { run, context, request } = await servedPanel(t);
  const card = () => run('accountCard(acctOf("a"))');
  const control = () => {
    const row = card().children.find(c => c.className === 'acct-ctl').children;
    return row[row.findIndex(c => c.attrs['data-act'] === 'takes-jobs') + 1];
  };
  const toggle = async () => {
    const attrs = control().children.at(-1).attrs;
    context.button = { dataset: { name: attrs['data-name'], act: attrs['data-act'] } };
    await run('ACT[button.dataset.act](button)');
    context.state = await (await request('/api/state')).json();
    run('applyState(state)');
  };
  assert.equal(run('acctOf("a").weeklyPacing'), true);
  assert.match(card().textContent, /限流中：最多 1 个/);
  assert.match(control().textContent, /每周限流/);
  assert.match(control().attrs.title, /开启.*关闭/);
  assert.equal(control().children.at(-1).attrs['aria-checked'], 'true');
  assert.doesNotMatch(run('accountCard({ ...acctOf("a"), desktop: true }).textContent'), /每周限流/);
  await toggle();
  assert.equal(store.get('a').weeklyPacing, false);
  assert.equal(run('acctOf("b").weeklyPacing'), true);
  assert.equal(run('acctOf("a").cap.cap'), 3);
  assert.doesNotMatch(card().textContent, /限流中/);
  assert.equal(control().children.at(-1).attrs['aria-checked'], 'false');
  assert.match(run('setLang("en"); statusLine(acctOf("a")).attrs.title'), /Weekly pacing off/);
  assert.match(run('accountCard({ ...acctOf("a"), provider: "codex" }).textContent'), /Weekly pacing.*Takes code jobs/i);
  await toggle();
  assert.equal(store.get('a').weeklyPacing, true);
  assert.match(run('setLang("en"); statusLine(acctOf("a")).textContent'), /Weekly pacing.*up to 1 job/);
  const bad = await request('/api/accounts/weekly-pacing', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'a', on: 'off' }) });
  assert.equal(bad.status, 400);
  assert.equal(store.get('a').weeklyPacing, true);
});

test('live jobs occupy slots once, parked checks and targeted queue entries have their own labels and icons', async t => {
  const { store, memory } = sandbox();
  const jobs = require('../src/core/jobs');
  store.save(['worker', 'idle'].map(n => store.newAccount(n, path.join(store.home(), 'accounts', n), n + '@x.com')));
  store.saveSettings({ language: 'zh', jobsPerWorker: 3 });
  const at = Date.now();
  fs.writeFileSync(path.join(store.home(), 'usage.json'), JSON.stringify({
    worker: { at, okAt: at, data: { week: { label: 'Current week (all models)', pct: 12, resetsAt: at / 1000 + 5 * 86400 } } },
  }));
  fs.mkdirSync(jobs.dir(), { recursive: true });
  const record = (id, state, extra) => fs.writeFileSync(jobs.jobFile(id), JSON.stringify({ id, title: id, state, createdAt: at, ...extra }));
  record('active-job', 'queued', { pinnedAccount: 'worker' });
  record('paused-job', 'parked', { account: 'worker', wakeAt: at + 3600e3,
    manualChecks: [{ at, state: 'done', outcome: 'parked again', short: 'Training continues' }] });
  record('pending-job', 'queued', { request: { account: 'worker@x.com' } });
  record('pending-before-run', 'queued', { pinnedAccount: 'idle' });
  record('old-wake', 'queued', { account: 'worker', wakes: 1 });
  record('done-job', 'done', { account: 'worker', finishedAt: at, manualChecks: [{ at, state: 'done', outcome: 'finished' }] });
  const live = { account: 'worker', status: 'running', lastLine: 'Verifying results', updatedAt: at, startedAt: at - 3600e3, workerAt: at - 65000 };
  for (const id of ['active-job', 'paused-job', 'done-job']) memory.writeRun(id + '-run', { ...live, jobId: id, title: id });
  memory.writeRun('waiting', { status: 'waiting', account: null, jobId: 'pending-job', updatedAt: at });
  memory.writeRun('waiting-direct', { status: 'waiting', account: null, pinnedAccount: 'idle', title: 'Direct', updatedAt: at });
  memory.writeRun('floating', { status: 'waiting', account: null, updatedAt: at });
  const { run, context } = await servedPanel(t);
  context.at = at;
  run('Date.now = () => at');
  const worker = run('acctOf("worker")');
  assert.deepEqual(worker.work.map(j => j.title), ['active-job']);
  assert.deepEqual(worker.parked.map(j => j.title), ['paused-job']);
  assert.deepEqual(worker.queued.map(j => j.title), ['pending-job']);
  assert.equal(worker.active, true);
  assert.equal(run('acctOf("idle").active'), false);
  assert.match(run('statusLine(acctOf("idle")).textContent'), /0 运行 · 2 排队/);
  const card = run('accountCard(acctOf("worker"))');
  assert.match(card.textContent, /1 运行 · 1 暂停 · 1 排队 \/ 上限 3/);
  assert.doesNotMatch(card.textContent, /done-job|old-wake|已完成/);
  const rows = card.children.find(el => el.className === 'acct-jobs').children;
  assert.deepEqual(rows.map(r => r.className), ['aj run', 'aj parked', 'aj queued']);
  assert.equal(rows[0].children[0].className, 'dot');
  assert.match(rows[0].textContent, /active-job.*Verifying results.*01:05/);
  assert.equal(rows[1].children[0].innerHTML, run('ICONS.pause'));
  assert.match(rows[1].textContent, /暂停 · .*:\d\d 唤醒.*paused-job.*Training continues/);
  assert.equal(rows[1].children.at(-1).attrs['data-act'], 'check-report');
  assert.equal(rows[2].children[0].innerHTML, run('ICONS.clock'));
  assert.match(rows[2].textContent, /排队中.*pending-job/);
  const time = { dataset: { started: rows[0].children.at(-1).attrs['data-started'] } };
  context.document.querySelectorAll = selector => selector === '[data-started]' ? [time] : [];
  run('at += 3600000; tick()');
  assert.equal(time.textContent, '1:01:05');
  assert.match(run('setLang("en"); statusLine(acctOf("worker")).textContent'), /1 running · 1 parked · 1 queued \/ cap 3/);
});

test('a pinned quota wait shows the account and one short local time, keeping the ISO time for leaders', () => {
  const { run, context } = panel();
  const until = new Date().setHours(11, 30, 0, 0) / 1000;
  const dana = { name: 'dana', label: 'dana@example.com', status: 'limited', blockedUntil: until };
  const reason = require('../src/core/engine').pinWaitReason('dana', [dana], until - 3600, false);
  const iso = new Date(until * 1000).toISOString();
  assert.equal(reason, 'waiting for dana — limited until ' + iso);
  context.accounts = [dana, { name: 'casey', status: 'ready' }];
  context.job = { status: 'waiting', pinnedAccount: 'dana', waitingUntil: until, waitReason: reason,
    lastLine: 'Waiting for a worker: ' + reason + '.', title: 'Proofread the guide' };
  run('S.accounts = accounts');
  for (const [lang, label] of [['en', 'Waiting for dana · back 11:30 AM'], ['zh', '等待 dana · 11:30 恢复额度']]) {
    run(`setLang('${lang}')`);
    assert.equal(run('resetView(job).text'), label);
    assert.equal(run('resetView({ ...job, waitingUntil: null }).text'), label, 'live run has only the ISO reason');
    assert.equal(run('resetView({ status: job.status, lastLine: job.lastLine }).text'), label, 'only progress text is available');
    assert.equal(run('resetView({ ...job, waitReason: "", lastLine: "" }).text'), label, 'queue fields suffice');
    const card = run('runCard(job)');
    assert.ok(card.textContent.includes(label));
    assert.doesNotMatch(card.textContent, /Starting|正在启动|All accounts|所有账号|limited until|Waiting for a worker|\d{4}-\d\d-\d\dT/);
    assert.equal(card.children.find(c => c.className === 'job-meta').children.at(-1).attrs['data-cd'], until);
  }
  assert.equal(context.job.waitReason, reason);
  assert.doesNotMatch(run('workerControls({ ...accounts[0], worker: true }).textContent'), /恢复/);
});

test('only a pool-wide reset says all accounts are recharging, and a folder wait keeps its own reason', () => {
  const { run, context } = panel();
  context.job = { status: 'waiting', waitingUntil: Date.now() / 1000 + 3600 };
  run('S.accounts = [{ status: "limited" }, { status: "limited" }]');
  assert.match(run('runCard(job).textContent'), /All accounts are recharging/);
  assert.match(run('takeoverCard(job).textContent'), /All accounts are recharging/);
  run('S.accounts[1].status = "ready"');
  assert.match(run('resetView(job).text'), /^Waiting for quota/);
  assert.doesNotMatch(run('takeoverCard(job).textContent'), /All accounts|Starting/);
  const locked = run('runCard({ ...job, folderPos: 1, lastLine: "Waiting for another worker changing the same files…" }).textContent');
  assert.match(locked, /same files/);
  assert.doesNotMatch(locked, /quota|Starting/);
  assert.match(run('runCard({ status: "running" }).textContent'), /Starting/);
});

test('Recent reserves the row for the title, project and age and keeps the full account in the tooltip', () => {
  const { run, context } = panel();
  const title = 'Load product images faster';
  const email = 'long-account-name@example.com';
  context.recent = [{ title, account: email, project: 'web-shop', ok: true, at: Date.now(), flags: ['CHECKS_FAILED'] }];
  run('S.recent = recent; const item = recentItems()[0]');
  const view = run('recentView(item)');
  assert.equal(view.project, 'web-shop');
  assert.ok(view.tooltip.includes(email));
  assert.match(view.tooltip, /CHECKS_FAILED/);
  const row = run('recentRow(item)');
  assert.equal(row.children.find(c => c.className === 'recent-title').textContent, title);
  assert.equal(row.children.find(c => c.className === 'recent-meta').textContent, view.project);
  assert.equal(row.attrs.title, view.tooltip);
  assert.doesNotMatch(row.textContent, /long-account/);
  assert.equal(run('recentView({ ...item, title: item.project }).project'), '');
});

test('leader settings use the panel controls and translated labels, including inbox and job details', () => {
  const { run } = panel();
  run(`S.leaders = [{ name: 'editor', provider: 'google', unread: 2 }];
    S.inboxName = S.jobsName = 'editor'; S.inboxMessages = [];
    S.leaderJobs = [{ ownerLeader: 'editor', state: 'queued', title: 'Build' }]`);
  const group = () => run('settingsView()[1].children[0].children.find(g => g.attrs["aria-labelledby"] === "g-leaders")');
  assert.match(group().textContent, /Leaders.*Never connected.*Inbox \(2\).*Jobs.*Remove.*Empty.*Queued.*Add leader/);
  run('setLang("zh")');
  const section = group();
  assert.match(section.textContent, /领队.*尚未连接.*收件箱（2）.*任务.*移除.*暂无消息.*排队中.*添加领队/);
  const [name, provider, add] = section.children.at(-1).children;
  assert.equal(name.attrs.placeholder, '领队名称');
  assert.equal(name.attrs.type, 'text');
  assert.equal(provider.attrs['aria-label'], '服务商');
  assert.deepEqual(provider.children.map(c => c.attrs.value), ['google', 'openai', 'anthropic']);
  for (const button of [...section.children[1].children[1].children, add]) assert.match(button.className, /\bbtn\b/);
});

test('desktop leaders, other leaders, workers in registry order, then Codex workers', () => {
  const { run, context } = panel();
  const names = ['z-worker', 'cx2', 'other', 'desktop', 'a-worker', 'cx1'];
  context.state = {
    accounts: names.map(name => ({ name, label: name, status: 'ready', desktop: name === 'desktop',
      role: ['other', 'desktop'].includes(name) ? 'leader' : 'worker', provider: name.startsWith('cx') ? 'codex' : 'claude' })),
    leaders: [{ name: 'desktop', automatic: true }, { name: 'ide', provider: 'google' }],
    settings: { language: 'zh' },
  };
  run('applyState(state)');
  const cards = run('accountsPanel()[0].children[1].children');
  assert.deepEqual(cards.map(c => c.attrs['data-key']), ['a-desktop', 'a-other', 'leader-ide', 'a-z-worker', 'a-a-worker', 'a-cx2', 'a-cx1']);
  assert.match(cards[2].textContent, /ide.*领队.*google/);
  assert.deepEqual(context.state.accounts.map(a => a.name), names);
});

test('Codex cards offer effort next to model and send the selected level or reset', async () => {
  const { run, context } = panel();
  const cx = { name: 'cx', label: 'Codex worker', provider: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh', status: 'ready' };
  context.state = { accounts: [cx], effortLevels: require('../src/core/store').EFFORT_LEVELS };
  run('applyState(state)');
  const [model, effort] = run('accountCard(S.accounts[0]).children.at(-1).children');
  assert.equal(model.attrs['data-act'], 'model');
  assert.equal(effort.attrs['data-act'], 'effort');
  assert.match(effort.textContent, /Effort xhigh/);
  const calls = [];
  context.fetch = async (url, opts) => {
    calls.push([url, JSON.parse(opts.body)]);
    return { ok: true, json: async () => ({ ok: true }) };
  };
  run("openMenu = (anchor, items) => { globalThis.items = items; }; ACT.effort({ dataset: { name: 'cx' } })");
  assert.equal(context.items.find(i => i.checked).label, 'xhigh');
  await context.items.find(i => i.label === 'low').run();
  await context.items.find(i => i.label === 'Default').run();
  assert.deepEqual(calls, [
    ['/api/accounts/effort', { name: 'cx', effort: 'low' }],
    ['/api/accounts/effort', { name: 'cx', effort: '' }],
  ]);
  assert.match(run("setLang('zh'); accountCard({ ...S.accounts[0], effort: '' }).textContent"), /思考强度 默认/);
  assert.doesNotMatch(run("accountCard({ ...S.accounts[0], provider: 'claude' }).textContent"), /思考强度/);
});

test('a healthy Codex card keeps sign-in in its menu; one that needs a sign-in shows the buttons', async () => {
  const { run, context } = panel();
  const cx = { name: 'cx', label: 'Codex worker', provider: 'codex', status: 'ready' };
  context.state = { accounts: [cx], effortLevels: require('../src/core/store').EFFORT_LEVELS };
  run('applyState(state); openMenu = (anchor, items) => { globalThis.items = items; };');
  const look = (extra) => {
    context.extra = extra;
    run('card = { ...S.accounts[0], ...extra }; moreMenu(null, card)');
    return {
      card: [...run('accountCard(card).children.at(-1).children')].map(c => c.attrs['data-act']).filter(act => /^codex-/.test(act)),
      menu: context.items.filter(i => /^(Sign in again|Use device code)$/.test(i.label)).length,
    };
  };
  for (const healthy of [{}, { status: 'limited' }, { codexLogin: { phase: 'signedIn' } }]) assert.deepEqual(look(healthy), { card: [], menu: 2 });
  for (const broken of [{ status: 'login' }, { codexLogin: { phase: 'failed' } }, { codexLogin: { phase: 'cancelled' } }]) {
    assert.deepEqual(look(broken), { card: ['codex-signin', 'codex-device'], menu: 0 });
  }
  assert.deepEqual(look({ codexLogin: { phase: 'waiting' } }), { card: ['codex-signin', 'codex-cancel'], menu: 0 });
  look({});
  run('globalThis.calls = []; codexSignIn = (...args) => calls.push(args);');
  for (const label of ['Sign in again', 'Use device code']) await context.items.find(i => i.label === label).run();
  assert.equal(run('JSON.stringify(calls)'), '[["cx",false],["cx",true]]');
});

test('overview renders task previews, disclosure controls and the decision filter', () => {
  const { run, context } = panel();
  const card = { projectId: 'project', project: 'parser', thread: 'feature-1', title: 'Verify parser',
    status: 'decision', id: 'one', at: Date.now(), agent: 'codex', account: 'worker', doing: 'Checking fixtures',
    next: 'Review /checkout/parser/output.txt', log: ['Checked fixtures'], flags: [], jobs: ['job-one'],
    questions: [{ id: 'D12', text: 'Publish the output?' }] };
  context.overviews = [{ owner: 'lead', threads: [card, { ...card, id: 'two', title: 'Old work', status: 'older', questions: [] }] }];
  run("S.taskOverviews = overviews; setLang('zh')");
  const render = () => run('taskOverview().textContent');
  assert.match(render(), /等你决定 1/);
  assert.match(render(), /Verify parser.*feature-1.*Checking fixtures.*Codex/);
  assert.doesNotMatch(render(), /Old work|Checked fixtures/);
  run("ACT['task-toggle']({ dataset: { id: 'one' } })");
  assert.match(render(), /Review output.txt.*D12.*Checked fixtures.*job-one/);
  assert.doesNotMatch(render(), /\/checkout/);
  run("ACT['task-filter']({ dataset: { id: 'decision' } })");
  assert.match(render(), /D12 · parser.*Verify parser.*Publish the output\?.*已解决/);
  run("ACT['task-filter']({ dataset: { id: 'decision' } }); ACT['task-toggle']({ dataset: { id: 'older' } })");
  assert.match(render(), /Old work/);
});

test('overdue wakes use the current panel language without changing other flags', () => {
  const { run, context } = panel();
  const now = Date.now();
  const row = { file: '/project/guide.md', cwd: '/project', thread: 'guide', state: 'parked', at: new Date(now).toISOString(), jobs: ['one'] };
  const records = new Map([['one', { state: 'parked', wakeAt: now - 3600e3, flags: ['CHECKS_FAILED'] }]]);
  context.card = require('../src/core/leader-overview').panelCard(row, records, now);
  assert.equal(context.card.status, 'action');
  assert.deepEqual(context.card.flags, ['CHECKS_FAILED', 'wake_overdue']);
  run('taskOpen.add(card.id)');
  assert.match(run('threadCard(card).textContent'), /CHECKS_FAILED WAKE OVERDUE/);
  assert.match(run('setLang("zh"); threadCard(card).textContent'), /CHECKS_FAILED 唤醒超时/);
});
