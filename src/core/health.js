'use strict';
// Worker health checks. A project's .relay/project.json may list `health_checks`: commands its jobs depend on
// (`bin/researchctl status`, `ssh -o BatchMode=yes host true`, `latexmk -v`). A worker account whose own permissions
// refuse one of them, or whose Claude Code has not trusted the project folder, wastes every job that needs it.
// For each Claude worker account and such a project, Relay runs one tiny worker job (model haiku, effort low, the
// permissions a real job there gets, no file edits) that runs each listed command and reports, in a strict JSON block,
// whether it was allowed or refused and its exit code. It also reads the account's workspace trust for the project
// (<config dir>/.claude.json: projects[<path>].hasTrustDialogAccepted; nothing else is used, no credentials are read).
// Results: <home>/health.json, the latest record per account + project root, and <home>/health-history.json, the last
// 20 records per account + project root (a later check never hides an earlier failure). Each command's result keeps
// its exit code, the last ~10 lines of its output (stderr and stdout as the Bash tool returned them) and the run mode
// (workspace trusted or not, sandboxed or not, permission mode). A network command that fails the way a dropped
// connection does (ssh exit 255, "Connection timed out", "Could not resolve hostname", …) is tried once more about
// 10 s later before it counts as failed. In a workspace the account has not trusted, network commands are not run:
// they are reported "skipped (untrusted)", next to the untrusted workspace itself. Checked every 6 h per account and
// project, sooner after trust or quota changes, and on demand (relay_health, the panel). Relay never changes
// an account's trust or permissions: a problem comes with the exact fix for the user.
// When a job's text names a command that a worker refused at its last check (or the worker has not trusted the
// project), Relay runs the job on a healthy worker when there is one; otherwise it runs anyway with a warning.

const fs = require('fs');
const path = require('path');
const store = require('./store');
const memory = require('./memory');
const project = require('./project');
const fslock = require('./fslock');
const { getBackend, providerOf } = require('./backends');

const EVERY_MS = () => Number(process.env.RELAY_HEALTH_EVERY_MS || 6 * 3600e3);
const file = () => path.join(store.home(), 'health.json');
const key = (account, root) => `${account}|${path.resolve(root)}`;
const isClaudeWorker = (a) => store.acceptsJobs(a) && !a.needsLogin && providerOf(a) === 'claude'; // the leader too while it takes jobs
const EDIT_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];
const REFUSED_RE = /(permission|denied|not allowed|requires approval|was blocked|haven't granted|has not been granted|refused)/i;
const RAN_RE = /^\s*Exit code (\d+)/; // a Bash result for a command that ran and exited non-zero ("Permission denied (publickey)" is not a refusal)
const HISTORY_MAX = 20;
const RETRY_MS = () => Number(process.env.RELAY_HEALTH_RETRY_MS || 10e3);
// Commands that reach the network, and what a dropped or unreachable connection prints.
const NET_CMDS = new Set(['ssh', 'scp', 'sftp', 'rsync', 'curl', 'wget', 'ping', 'nc', 'mosh', 'telnet', 'ftp']);
const NET_RE = /(connection (timed out|refused|reset|closed)|operation timed out|timed out|could not resolve|name or service not known|nodename nor servname|temporary failure in name resolution|network is unreachable|no route to host|host is down|kex_exchange_identification|ssh_exchange_identification|connection closed by|broken pipe|closed by remote host|couldn't connect)/i;
const isNetworkCheck = (c) => NET_CMDS.has(c.name) || (c.name === 'git' && /\b(fetch|pull|push|ls-remote|clone)\b/.test(c.cmd));
// A failure worth one retry: ssh's own exit 255 (no connection / transport error), or output that reads like the network.
const networkFailure = (c, r) => r.status === 'allowed' && r.exit != null && r.exit !== 0
  && ((['ssh', 'scp', 'sftp'].includes(c.name) && r.exit === 255) || NET_RE.test(r.output || ''));

// The program a command runs, as a short name: "bin/researchctl status" → researchctl, "FOO=1 ssh -o … host true" → ssh.
function commandName(cmd) {
  const words = String(cmd || '').trim().split(/\s+/).filter(Boolean);
  const first = words.find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) && w !== 'env' && w !== 'sudo') || words[0] || '';
  return path.basename(first.replace(/^["']|["']$/g, '')) || first;
}
const checksOf = (config) => (config && Array.isArray(config.healthChecks) ? config.healthChecks : []).map((c) => ({ name: commandName(c.cmd), label: c.name, cmd: c.cmd }));

// ---- workspace trust ----
// Claude Code trusts a folder when it or a parent folder has hasTrustDialogAccepted in the account's .claude.json.
function trustOf(acct, folder) {
  const cfg = path.join(acct.configDir || '', '.claude.json');
  const want = path.resolve(folder);
  const fix = `set projects["${want}"].hasTrustDialogAccepted to true in ${cfg} (or run \`CLAUDE_CONFIG_DIR="${acct.configDir}" claude\` once in "${want}" and accept the trust prompt)`;
  let projects = null;
  try {
    const j = JSON.parse(fs.readFileSync(cfg, 'utf8'));
    projects = j && typeof j.projects === 'object' && j.projects ? j.projects : {};
  } catch (e) {
    return { trusted: false, known: false, path: want, file: cfg, why: e.code === 'ENOENT' ? 'no .claude.json in the account folder' : 'its .claude.json could not be read', fix };
  }
  for (let p = want; ; p = path.dirname(p)) {
    const entry = projects[p];
    if (entry && entry.hasTrustDialogAccepted === true) return { trusted: true, known: true, path: p, file: cfg };
    if (path.dirname(p) === p) break;
  }
  return { trusted: false, known: true, path: want, file: cfg, why: 'the project folder is not trusted', fix };
}

// ---- the check job ----
function prompt(checks) {
  return [
    'RELAY_HEALTH_CHECK: an automatic check by Relay that this account can run the commands a project needs. It is not a real task.',
    'Run each command below exactly as written, each in its own Bash call, in this order. Run nothing else: no other commands, no file reads or edits, no fixes, no retries.',
    '',
    ...checks.map((c, i) => `${i + 1}. ${c.cmd}`),
    '',
    'Then reply with only this block, one entry per command, in the same order:',
    '```relay-health',
    '{"results": [{"cmd": "<the command exactly as above>", "status": "allowed", "exit": 0}]}',
    '```',
    '"status": "refused" when the call was refused or blocked by permissions (it did not run), else "allowed" (it ran, whatever its exit code).',
    '"exit": the exit code as a number; null when it did not run.',
  ].join('\n');
}

// The worker's report + its tool calls → one result per listed command:
//   { name, cmd, status: 'allowed' | 'refused' | 'not_run', exit: number | null }
// The JSON block is what the worker says; a refusal seen in the tool calls themselves wins over it.
//   + output: the last lines of what the command printed (from its tool result), when the tool calls are known
function parseReport(text, checks, tools = null) {
  let claimed = null;
  let error = '';
  const m = /```[ \t]*relay-health[ \t]*\n([\s\S]*?)```/.exec(String(text || ''));
  if (!m) error = 'the worker gave no relay-health block';
  else {
    try {
      const j = JSON.parse(m[1]);
      if (!j || !Array.isArray(j.results)) throw new Error('no results list');
      claimed = j.results;
    } catch (e) { error = `its relay-health block could not be read (${e.message})`; }
  }
  const results = checks.map((c, i) => {
    const byCmd = claimed && claimed.find((r) => r && String(r.cmd || '').trim() === c.cmd);
    const r = byCmd || (claimed && claimed[i]) || null;
    let status = r && ['allowed', 'refused', 'not_run'].includes(r.status) ? r.status : null;
    let exit = r && Number.isInteger(r.exit) ? r.exit : null;
    let output = '';
    if (tools) {
      const calls = tools.filter((t) => t.name === 'Bash' && t.input && typeof t.input.command === 'string' && t.input.command.trim() === c.cmd);
      const last = calls[calls.length - 1];
      if (last && typeof last.output === 'string') output = last.output;
      const ran = (t) => RAN_RE.exec(t.errorText || t.output || '');
      if (calls.some((t) => t.error && !ran(t) && REFUSED_RE.test(t.errorText || ''))) { status = 'refused'; exit = null; }
      else {
        if (!status) status = calls.length ? 'allowed' : 'not_run';
        // the tool result is the evidence for the exit code: "Exit code N" on a failed call, 0 on a clean one
        if (last && status === 'allowed') { const m = ran(last); if (m) exit = Number(m[1]); else if (exit == null && last.done && !last.error) exit = 0; }
      }
    }
    if (!status) status = 'not_run';
    if (status !== 'allowed') exit = null;
    return { name: c.name, cmd: c.cmd, status, exit, output };
  });
  return { results, error };
}

// ---- records ----
const readAll = () => { try { return fslock.readJson(file(), {}) || {}; } catch { return {}; } };
const historyFile = () => path.join(store.home(), 'health-history.json');
const readHistory = () => { try { return fslock.readJson(historyFile(), {}) || {}; } catch { return {}; } };
function save(rec) {
  fs.mkdirSync(store.home(), { recursive: true });
  fslock.withFileLock(file(), () => {
    const all = readAll();
    all[key(rec.account, rec.root)] = rec;
    fslock.writeJson(file(), all);
    // every record also goes to the history (newest last, the last 20 per account + project)
    const hist = readHistory();
    const k = key(rec.account, rec.root);
    hist[k] = [...(Array.isArray(hist[k]) ? hist[k] : []), rec].slice(-HISTORY_MAX);
    fslock.writeJson(historyFile(), hist);
  });
}
const latest = (account, root) => readAll()[key(account, root)] || null;
// A check that could not run because the account was at its usage limit says nothing about the account's health: it is
// no problem, and it is due again as soon as the account is ready (records from before `limited` existed: by their error).
const LIMITED_ERROR = 'the account is at its usage limit';
const isLimitedRecord = (rec) => !!rec && (!!rec.limited || rec.error === LIMITED_ERROR);
const skippedForTrust = (rec) => Array.isArray(rec.results) && rec.results.some(r => r?.status === 'skipped' && r.reason === 'untrusted');
// Retry early only when the account can now run a check it missed.
function readyToRecheck(acct, rec) {
  return store.isReady(acct) && (isLimitedRecord(rec) || (skippedForTrust(rec) && trustOf(acct, rec.root).trusted));
}
function isDue(acct, root, now = Date.now()) {
  const rec = latest(acct.name, root);
  if (!rec || now - rec.at >= EVERY_MS()) return true;
  return readyToRecheck(acct, rec);
}
// The last records (newest first) for one account and project root.
const history = (account, root, n = HISTORY_MAX) => ((readHistory()[key(account, root)] || []).slice(-n).reverse());
const rootOf = (cwd, config) => path.resolve((config && config.root) || cwd);

// What a record says, in one line: "ok" or "2 refused (ssh, latexmk), untrusted".
function problems(rec) {
  if (!rec || isLimitedRecord(rec)) return [];
  const out = [];
  const refused = (rec.results || []).filter((r) => r.status === 'refused');
  const failed = (rec.results || []).filter((r) => r.status === 'allowed' && r.exit !== 0 && r.exit != null);
  const notRun = (rec.results || []).filter((r) => r.status === 'not_run');
  const skipped = (rec.results || []).filter((r) => r.status === 'skipped');
  if (refused.length) out.push(`${refused.length} refused (${refused.map((r) => r.name).join(', ')})`);
  if (failed.length) out.push(`${failed.length} failed (${failed.map((r) => `${r.name} exit ${r.exit}${r.retried ? ' twice' : ''}`).join(', ')})`);
  if (notRun.length) out.push(`${notRun.length} not run (${notRun.map((r) => r.name).join(', ')})`);
  if (skipped.length) out.push(`${skipped.length} skipped (untrusted: ${skipped.map((r) => r.name).join(', ')})`);
  if (rec.trust && !rec.trust.trusted) out.push('untrusted');
  if (rec.error) out.push(`check failed: ${rec.error}`);
  return out;
}
const hhmm = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
const modeText = (m) => [m.trusted == null ? 'trust unknown' : m.trusted ? 'trusted' : 'untrusted', m.sandboxed ? 'sandboxed' : 'not sandboxed', `permission mode ${m.permissionMode || 'default'}`].join(', ');
const summary = (rec) => (!rec ? 'health: not checked'
  : isLimitedRecord(rec) ? `health: not checked (the account was at its usage limit at ${hhmm(rec.at)}; checked again once it is ready)`
    : `health: ${problems(rec).join(', ') || 'ok'}, checked ${hhmm(rec.at)}`);

// The exact fixes for a record's problems (Relay never applies them itself).
function fixes(rec, acct) {
  const out = [];
  const who = acct ? acct.email || acct.name : rec.account;
  if (rec.trust && !rec.trust.trusted && rec.trust.fix) out.push(`${who}: workspace not trusted (${rec.trust.why}). Fix: ${rec.trust.fix}.`);
  const refused = (rec.results || []).filter((r) => r.status === 'refused');
  if (refused.length) {
    const rules = refused.map((r) => `"Bash(${r.cmd})"`).join(', ');
    out.push(`${who}: refused ${refused.map((r) => `\`${r.cmd}\``).join(', ')}. Fix: add ${rules} to Relay's Settings › Allowed commands (passed to every worker as --allowedTools), or to permissions.allow in ${path.join(acct ? acct.configDir : '<account folder>', 'settings.json')}.`);
  }
  return out;
}

// Whether the account's Claude Code runs Bash in its sandbox (its settings.json sandbox.enabled; Relay's check job
// passes no sandbox of its own).
function sandboxedOf(acct) {
  if (process.platform === 'win32') return false;
  try { const j = JSON.parse(fs.readFileSync(path.join(acct.configDir || '', 'settings.json'), 'utf8')); return !!(j && j.sandbox && j.sandbox.enabled); } catch { return false; }
}

// One check job: runs `checks` on the account, returns { results, error, extraCalls }.
async function runJob(acct, root, checks, permissionMode, { signal = null } = {}) {
  const { Engine } = require('./engine');
  const runId = `health-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  memory.writeRun(runId, { kind: 'health', status: 'running', account: acct.name, project: path.basename(root), cwd: root, title: 'Health check', thread: '', startedAt: Date.now(), updatedAt: Date.now() });
  const engine = new Engine();
  engine.authSource = 'health';
  engine.runId = runId;
  engine.filter = (a) => store.acceptsJobs(a) && a.name === acct.name; // this account only: no failover to another
  engine.provider = 'claude';
  engine.maxWait = 0; // a limited account is reported, not waited for
  engine.model = 'haiku';
  engine.effort = 'low';
  const tools = [];
  const accounting = require('./tokens');
  let tokens = null;
  const byId = new Map();
  engine.on('item', (it) => {
    if (it.kind === 'usage') tokens = accounting.add(tokens, it.tokens);
    if (it.kind === 'tool') { const t = { name: it.name, id: it.id || null, input: it.input || {} }; tools.push(t); if (t.id) byId.set(t.id, t); }
    if (it.kind === 'tool_result' && it.id && byId.has(it.id)) {
      Object.assign(byId.get(it.id), { done: true, output: String(it.tail || it.text || '') }, it.error ? { error: true, errorText: it.text || '' } : {});
    }
  });
  const onAbort = () => engine.stop();
  if (signal) signal.addEventListener('abort', onAbort);
  try {
    // The permissions a real job in this project gets (Settings), minus every file edit, and no reading Relay's records.
    const settings = store.loadSettings();
    const deniedTools = [...store.cleanAllowedTools(settings.deniedTools).rules, ...EDIT_TOOLS,
      ...['projects', 'jobs', '.relay-handoff'].map((d) => project.absRule('Read', path.join(store.home(), d, '**')))];
    await engine.send({ prompt: prompt(checks), cwd: root, permissionMode, deniedTools, hidden: true });
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    accounting.record({ category: 'health', account: acct.name, tokens });
    memory.removeRun(runId);
  }
  const notRun = () => checks.map((c) => ({ name: c.name, cmd: c.cmd, status: 'not_run', exit: null, output: '' }));
  if (engine.status === 'error') {
    const e = engine.lastError || {};
    if (e.code === 'workers_limited') return { results: notRun(), error: LIMITED_ERROR, limited: { until: Number(e.until) || null } };
    return { results: notRun(), error: e.code === 'no_account' ? 'the account is not usable (signed out or limited)' : String(e.message || 'the check job failed').slice(0, 200) };
  }
  if (engine.stopped) return { results: notRun(), error: 'cancelled' };
  const report = [...engine.items].reverse().find((i) => i.kind === 'text')?.text || '';
  const parsed = parseReport(report, checks, tools);
  const out = { results: parsed.results, error: parsed.error && parsed.results.every((r) => r.status === 'not_run') ? parsed.error : '' };
  // Only the listed commands may run: anything else it ran is recorded.
  const extra = tools.filter((t) => !(t.name === 'Bash' && checks.some((c) => c.cmd === String(t.input.command || '').trim())));
  if (extra.length) out.extraCalls = extra.slice(0, 10).map((t) => `${t.name} ${String(t.input.command || t.input.file_path || '').slice(0, 120)}`);
  return out;
}

const sleep = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  if (signal) signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

// Runs the check job for one account and one project; saves and returns the record (also in the history).
async function checkOne(acct, cwd, config, { signal = null } = {}) {
  const root = rootOf(cwd, config);
  const checks = checksOf(config);
  const settings = store.loadSettings();
  const permissionMode = settings.permissionMode === 'plan' ? 'default' : settings.permissionMode;
  const trust = trustOf(acct, root);
  // How the commands ran: workspace trust, sandbox, permission mode (the same for every command of one check).
  const mode = { trusted: trust.known ? trust.trusted : null, sandboxed: sandboxedOf(acct), permissionMode: permissionMode || 'default' };
  const rec = { account: acct.name, email: acct.email || '', root, cwd: path.resolve(cwd), at: Date.now(), trust, mode, results: [], error: '' };
  if (!checks.length) { save(rec); return rec; }
  // An untrusted workspace: network commands are not run, and are reported as skipped for that reason.
  const untrusted = trust.known && !trust.trusted;
  const skip = new Set(untrusted ? checks.filter(isNetworkCheck).map((c) => c.cmd) : []);
  const toRun = checks.filter((c) => !skip.has(c.cmd));
  const byCmd = new Map();
  if (toRun.length) {
    const first = await runJob(acct, root, toRun, permissionMode, { signal });
    rec.error = first.error;
    if (first.limited) rec.limited = { at: Date.now(), until: first.limited.until };
    if (first.extraCalls) rec.extraCalls = first.extraCalls;
    for (const r of first.results) byCmd.set(r.cmd, r);
    // A network command that failed like a dropped connection: once more, about 10 s later.
    const again = toRun.filter((c) => networkFailure(c, byCmd.get(c.cmd)));
    if (again.length && !(signal && signal.aborted)) {
      await sleep(RETRY_MS(), signal);
      if (!(signal && signal.aborted)) {
        const second = await runJob(acct, root, again, permissionMode, { signal });
        if (second.extraCalls) rec.extraCalls = [...(rec.extraCalls || []), ...second.extraCalls].slice(0, 10);
        for (const r of second.results) {
          const prev = byCmd.get(r.cmd);
          byCmd.set(r.cmd, { ...(r.status === 'not_run' ? prev : r), retried: true, firstAttempt: { status: prev.status, exit: prev.exit, output: prev.output || '' } });
        }
      }
    }
  }
  rec.results = checks.map((c) => ({
    ...(skip.has(c.cmd) ? { name: c.name, cmd: c.cmd, status: 'skipped', reason: 'untrusted', exit: null, output: '' } : byCmd.get(c.cmd) || { name: c.name, cmd: c.cmd, status: 'not_run', exit: null, output: '' }),
    mode,
  }));
  rec.at = Date.now();
  save(rec);
  return rec;
}

// Report CLI selection once per on-demand check, independently of the Claude worker records.
function codexHealth(accounts) {
  let info;
  try { info = getBackend('codex').codexInfo(); } catch (e) {
    if (e.code === 'codex_missing' && !accounts.some((a) => providerOf(a) === 'codex')) return '';
    return `WARNING · ${e.message}`;
  }
  if (!info) return '';
  const versions = new Set(info.candidates.map((c) => c.version).filter(Boolean));
  const describe = (c) => `${c.path} (${c.version || 'version unknown'})`;
  const others = info.candidates.filter((c) => c.path !== info.path);
  const warning = versions.size > 1 ? 'WARNING · Multiple Codex versions installed. ' : '';
  return `${warning}Relay uses Codex CLI ${describe(info)}.${others.length ? ` Also found ${others.map(describe).join(', ')}.` : ''}`;
}

// relay_health: every Claude worker (or the one asked for) for the project at cwd. force = ignore the 6-hour rule.
async function run({ cwd, account = '', force = true, onProgress = () => {}, signal = null } = {}) {
  if (!cwd || !path.isAbsolute(cwd) || !fs.existsSync(cwd)) return { ok: false, text: `relay_health needs cwd, an existing absolute project folder (got: ${cwd || 'nothing'}).`, isError: true };
  const pc = project.loadConfig(cwd);
  if (pc.error) return { ok: false, text: pc.error, isError: true };
  const config = pc.config;
  const root = rootOf(cwd, config);
  const accounts = store.load();
  const diagnostics = force ? [codexHealth(accounts), require('./retention').healthLine()].filter(Boolean) : [];
  let workers = accounts.filter(isClaudeWorker);
  if (account) {
    const want = String(account).trim().toLowerCase();
    workers = workers.filter((w) => w.name.toLowerCase() === want || (w.email || '').toLowerCase() === want);
  }
  if (!workers.length) {
    const why = account ? `No signed-in Claude worker account "${account}" (relay_status lists them).` : 'No signed-in Claude worker accounts to check.';
    return { ok: false, text: [why, ...diagnostics].join('\n'), isError: true };
  }
  const due = workers.filter((w) => force || isDue(w, root));
  if (due.length) onProgress(`Checking ${due.map((w) => w.email || w.name).join(', ')}…`);
  const recs = await Promise.all(due.map((w) => checkOne(w, cwd, config, { signal }).catch((e) => {
    const rec = { account: w.name, email: w.email || '', root, cwd: path.resolve(cwd), at: Date.now(), results: [], trust: trustOf(w, root), error: e.message };
    try { save(rec); } catch { /* reported below anyway */ }
    return rec;
  })));
  const all = workers.map((w) => recs.find((r) => r.account === w.name) || latest(w.name, root));
  const checks = checksOf(config);
  const lines = [
    `Worker health for ${root}${config.file ? '' : ' (no .relay/project.json)'}: ${checks.length ? `${checks.length} health_check${checks.length > 1 ? 's' : ''} (${checks.map((c) => c.cmd).join(' | ')})` : 'no health_checks in the project config, so only workspace trust was checked'}.`,
  ];
  lines.push(...diagnostics);
  const fixLines = [];
  for (const [i, w] of workers.entries()) {
    const rec = all[i];
    lines.push(`  - ${w.email || w.name}: ${summary(rec)}`);
    if (rec && rec.mode) lines.push(`      run mode: ${modeText(rec.mode)}`);
    for (const r of (rec && rec.results) || []) {
      const label = r.status === 'allowed' ? (r.exit === 0 ? 'ok     ' : 'FAILED ') : r.status === 'refused' ? 'REFUSED' : r.status === 'skipped' ? 'SKIPPED' : 'NOT RUN';
      const how = r.status === 'allowed' ? ` (exit ${r.exit == null ? '?' : r.exit})` : r.status === 'skipped' ? ' (untrusted: a network check is not run in a workspace the account has not trusted)' : '';
      const retry = r.retried && r.firstAttempt ? `; first try exit ${r.firstAttempt.exit == null ? '?' : r.firstAttempt.exit}, tried again ~${Math.round(RETRY_MS() / 1000)} s later` : '';
      lines.push(`      ${label} ${r.cmd}${how}${retry}`);
      // what a failed or refused command printed (the last lines), so the reason is in the report itself
      if ((r.status === 'refused' || (r.status === 'allowed' && r.exit !== 0)) && r.output) lines.push(...r.output.split('\n').slice(-5).map((l) => `          | ${l.slice(0, 200)}`));
    }
    if (rec && rec.extraCalls) lines.push(`      note: the check job also ran ${rec.extraCalls.join('; ')}`);
    const earlier = history(w.name, root, 4).filter((h) => !rec || h.at !== rec.at).slice(0, 3);
    if (earlier.length) lines.push(`      earlier: ${earlier.map((h) => `${hhmm(h.at)} ${problems(h).join(', ') || 'ok'}`).join('; ')} (relay_health history: ${path.join(store.home(), 'health-history.json')})`);
    if (rec) fixLines.push(...fixes(rec, w));
  }
  if (fixLines.length) lines.push('', 'To fix (Relay does not change trust or permissions itself; tell the user):', ...fixLines.map((f) => `  - ${f}`));
  return { ok: true, text: lines.join('\n'), records: all };
}

// The tray app: every project with health_checks that had a job in the last 7 days, accounts due for a check.
async function runDue({ cwds = null } = {}) {
  let list = cwds;
  if (!list) {
    try { list = [...new Set(require('./jobs').listLight().map((j) => j.cwd).filter(Boolean))]; } catch { list = []; }
  }
  const roots = new Set();
  const done = [];
  for (const cwd of list) {
    if (!fs.existsSync(cwd)) continue;
    const pc = project.loadConfig(cwd);
    if (pc.error || !pc.config.healthChecks.length) continue;
    const root = rootOf(cwd, pc.config);
    if (roots.has(root)) continue;
    roots.add(root);
    try { done.push(await run({ cwd, force: false })); } catch { /* the next round tries again */ }
  }
  return done;
}

// Which workers a job should avoid: those that refused a command the job's text names (by its program name, e.g.
// "ssh", "latexmk", "researchctl") at their last check, or that have not trusted the project folder (read now; an
// account folder without a .claude.json counts as unknown, not untrusted). Only for projects with health_checks.
// Returns { avoid: Set of account names, warning, note, needed }. When every candidate is unhealthy nothing is
// avoided and `warning` says why (the job still runs).
function choose({ cwd, config, text, workers }) {
  const root = rootOf(cwd, config);
  const checks = checksOf(config);
  const hay = String(text || '');
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const needed = checks.filter((c) => c.name && new RegExp(`(^|[^A-Za-z0-9_.-])${esc(c.name)}($|[^A-Za-z0-9_-])`, 'i').test(hay)).map((c) => c.name);
  const bad = new Map();
  for (const w of workers.filter(isClaudeWorker)) {
    const rec = latest(w.name, root);
    const trust = trustOf(w, root); // read now (a cheap file read): a fixed trust counts at once
    const why = [];
    const refused = ((rec && rec.results) || []).filter((r) => r.status === 'refused' && needed.includes(r.name)).map((r) => r.name);
    if (refused.length) why.push(`refused ${[...new Set(refused)].join(', ')}`);
    if (trust.known && !trust.trusted) why.push('workspace untrusted');
    if (why.length) bad.set(w.name, { who: w.email || w.name, why: why.join(', '), rec: { ...(rec || { account: w.name, results: [] }), trust }, acct: w });
  }
  const candidates = workers.filter(isClaudeWorker);
  if (!bad.size) return { avoid: new Set(), warning: '', note: '', needed };
  if (bad.size < candidates.length) {
    return { avoid: new Set(bad.keys()), warning: '', note: `health: not on ${[...bad.values()].map((b) => `${b.who} (${b.why})`).join('; ')} (last health check)`, needed };
  }
  const fix = [...bad.values()].flatMap((b) => fixes(b.rec, b.acct)).slice(0, 4).join(' ');
  return {
    avoid: new Set(), needed, note: '',
    warning: `HEALTH WARNING: every worker failed its last health check for this job: ${[...bad.values()].map((b) => `${b.who} ${b.why}`).join('; ')}. It runs anyway; expect refusals. ${fix}`.trim(),
  };
}

// The tray picks an account for an early round. isDue checks each project separately. Records older than EVERY_MS
// are due in the regular round anyway; leaving them out keeps a record of a removed project from being picked forever.
function recheckReady(now = Date.now()) {
  const accounts = new Map(store.load().filter(isClaudeWorker).map(a => [a.name, a]));
  const out = new Set();
  for (const r of Object.values(readAll())) {
    const a = accounts.get(r?.account);
    if (!a || out.has(a.name) || typeof r.root !== 'string' || !Number.isFinite(r.at) || now - r.at >= EVERY_MS()) continue;
    if (readyToRecheck(a, r)) out.add(a.name);
  }
  return [...out];
}

// Current problems for the panel and relay_status. Keep the original trust and run mode in the check history.
function projectIssues(rec, trust, zh) {
  const issues = new Set();
  if (!trust.known) issues.add(zh ? '信任状态未知' : 'trust unknown');
  else if (!trust.trusted) issues.add(zh ? '未信任' : 'untrusted');
  if (rec.error) issues.add(zh ? '检查失败' : 'check failed');
  for (const r of Array.isArray(rec.results) ? rec.results : []) {
    if (!r) continue;
    const name = r.name || commandName(r.cmd);
    if (r.status === 'refused') issues.add(`${name} ${zh ? '被拒' : 'refused'}`);
    if (r.status === 'allowed' && r.exit != null && r.exit !== 0) issues.add(`${name} ${zh ? '失败' : 'failed'}`);
    if (r.status === 'not_run' && !rec.error) issues.add(`${name} ${zh ? '未运行' : 'not run'}`);
  }
  return [...issues];
}

function summarizeProjects(acct, records, zh) {
  const groups = new Map();
  const sep = zh ? '；' : '; ';
  let good = 0;
  let limited = false;
  let pending = false;
  let hasProblems = false;
  const projects = records.sort((a, b) => a.root.localeCompare(b.root)).map((rec) => {
    const project = path.basename(rec.root) || rec.root;
    const issues = [];
    if (isLimitedRecord(rec)) {
      limited = true;
      issues.push(zh ? '未检查（额度用完）' : 'not checked (usage limit)');
    } else {
      const trust = trustOf(acct, rec.root);
      if (trust.trusted && skippedForTrust(rec)) {
        pending = true;
        issues.push(zh ? '待复查' : 'pending re-check');
      }
      const problems = projectIssues(rec, trust, zh);
      if (problems.length) hasProblems = true;
      issues.push(...problems);
    }
    if (!issues.length) good++;
    for (const issue of issues) {
      if (!groups.has(issue)) groups.set(issue, []);
      groups.get(issue).push(project);
    }
    return { root: rec.root, project, at: rec.at, status: issues.join(sep) || 'ok' };
  });
  const parts = [];
  for (const [issue, names] of groups) {
    const short = names.slice(0, 3).map(n => n.length > 16 ? n.slice(0, 11) + '…' : n);
    if (names.length > short.length) short.push('…');
    const list = short.join(zh ? '、' : ', ');
    if (names.length >= 3) parts.push(zh ? `${issue} ${names.length} 个项目（${list}）` : `${issue} in ${names.length} projects (${list})`);
    else parts.push(issue + (zh ? '：' : ': ') + list);
  }
  // Keep the healthy count visible even when a long project name is ellipsized on a narrow card.
  const others = good && parts.length ? sep + (zh ? `其余 ${good} 个正常` : `${good} other${good === 1 ? '' : 's'} ok`) : '';
  const summary = (parts.join(sep) || 'ok') + others;
  return { summary, others, projects, limited, pending, hasProblems };
}

// health.json already contains just the latest attempt per root. Read it once for the whole view.
function recentSummaries(language = store.loadSettings().language, now = Date.now()) {
  const byAccount = new Map();
  for (const r of Object.values(readAll())) {
    if (!r?.account || typeof r.root !== 'string' || !Number.isFinite(r.at) || r.at < now - 7 * 86400e3 || r.at > now) continue;
    if (!byAccount.has(r.account)) byAccount.set(r.account, []);
    byAccount.get(r.account).push(r);
  }
  const summaries = new Map();
  for (const acct of store.load()) {
    const records = byAccount.get(acct.name);
    if (records) summaries.set(acct.name, summarizeProjects(acct, records, language === 'zh'));
  }
  return summaries;
}

module.exports = { isLimitedRecord, isDue, recheckReady, LIMITED_ERROR, commandName, checksOf, trustOf, prompt, parseReport, problems, summary, fixes, checkOne, run, runDue, choose, latest, history, recentSummaries, rootOf, file, historyFile, isNetworkCheck, networkFailure, EVERY_MS, HISTORY_MAX };
