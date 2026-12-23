'use strict';
// Follow-up jobs: `then` on relay_start / relay_run. When a job ends (done or failed; not when cancelled), Relay starts
// the follow-up job by itself, in the same folder, with a compact, structured input built from what Relay recorded
// about the first job, instead of its transcript: its final report, the files it changed (git diff --stat and the
// paths: the follow-up reads what it needs), the commands it ran with their exit codes and last output lines (Codex
// reports both), the run ids and outputs its summary names, Relay's flags and post-check results, and its token usage.
// The intended pipeline is Codex builds, Claude analyses: a write-capable Codex job (agent "codex" with scope or
// write_paths) writes the code and runs the tests; its `then` Claude job only spends tokens on understanding results.
//
// then = { task (required), agent ("claude" default | "codex"), thread, effort, model, title, priority, account,
//          read_only (default true unless scope or write_paths is given), scope, write_paths, context,
//          on ("always" default: also after a failure, so the follow-up can diagnose it | "success") }
// Callers supply additional follow-ups through steps. Relay carries the remaining steps in the child job record.

const ON = ['always', 'success'];
const KEYS = ['task', 'agent', 'thread', 'effort', 'model', 'title', 'priority', 'account', 'account_fallback', 'read_only', 'scope', 'write_paths', 'context', 'on'];
const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
const REPORT_MAX = 12000;
const INPUT_MAX = 20000;

// { then } (cleaned) or { error }.
function cleanThen(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'then must be an object such as {"agent": "claude", "task": "Analyse the results: ..."}.' };
  const unknown = Object.keys(raw).filter((k) => !KEYS.includes(k));
  if (unknown.length) return { error: `then: unknown field${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => JSON.stringify(k)).join(', ')} (allowed: ${KEYS.join(', ')}; a follow-up has no then of its own).` };
  if (typeof raw.task !== 'string' || !raw.task.trim()) return { error: 'then.task is required: what the follow-up job should do with the first job\'s results.' };
  const agent = raw.agent == null || raw.agent === '' ? 'claude' : String(raw.agent).trim().toLowerCase();
  if (!['claude', 'codex'].includes(agent)) return { error: `then.agent must be "claude" or "codex" (got: ${clip(String(raw.agent), 40)}).` };
  const on = raw.on == null || raw.on === '' ? 'always' : String(raw.on).trim().toLowerCase();
  if (!ON.includes(on)) return { error: `then.on must be "always" (default: also after a failure) or "success" (got: ${clip(String(raw.on), 40)}).` };
  const names = (v) => (Array.isArray(v) ? v : [v]).some((x) => x != null && String(x).trim() !== '');
  const readOnly = raw.read_only == null ? !(names(raw.scope) || names(raw.write_paths)) : require('./jobs').booleanOption(raw.read_only);
  return { then: { ...raw, agent, on, read_only: readOnly } };
}

// The follow-up's request (the shape jobs.workerRequest makes), with `input` appended to its task.
function childRequest(then, { cwd, parentTitle = '', input = '', priority = '', parent = {} }) {
  const title = then.title ? String(then.title) : clip(`Analyse: ${parentTitle || 'previous job'}`, 60);
  const inherit = then.agent === (parent.agent || 'claude');
  return require('./jobs').workerRequest({
    task: input ? `${then.task.trim()}\n\n${input}` : then.task, cwd, context: then.context || '', thread: then.thread || '', read_only: then.read_only,
    model: then.model || (inherit && parent.model) || '', effort: then.effort, title,
    account: then.account || (inherit && parent.account) || '', account_fallback: then.account_fallback ?? (inherit && parent.accountFallback),
    scope: then.scope ?? null, write_paths: then.write_paths ?? null,
    priority: then.priority || priority || '', agent: then.agent,
  });
}

// Checked when the first job is started, exactly as if the follow-up were started on its own: { then } or { error }.
async function checkThen(raw, { cwd, parentTitle = '', ownerLeader, force, ...parent } = {}) {
  const c = cleanThen(raw);
  if (c.error) return c;
  const { runWorker } = require('./workers');
  const req = childRequest(c.then, { cwd, parentTitle, parent, input: '(the first job\'s results)' });
  const check = await runWorker({ ...req, ownerLeader, force, validateOnly: true });
  if (!check.ok) return { error: `then (the follow-up job) was refused: ${check.text}`, code: check.code };
  return { then: c.then };
}

// Outcomes where the first job never really ran: no worker, no account, a refusal before the start, or any failure
// before its first model turn (out.neverRan). Its follow-up does not start then; a background job with a follow-up stays
// queued instead and tries again (job-runner.js), so the follow-up starts after the first job really ran.
const NOT_STARTED = ['busy', 'workers_limited', 'no_workers', 'no_account', 'spawn_failed', 'codex_sandbox_unsafe'];
function neverRan(out) {
  if (!out || out.ok) return '';
  if (NOT_STARTED.includes(out.code)) return out.code;
  if (NOT_STARTED.includes(out.errCode)) return out.errCode;
  if (out.neverRan === true && out.code !== 'cancelled' && out.code !== 'bad_request') return `${out.errCode || out.code || 'failed'} before its first model turn`;
  return '';
}

// Does the follow-up run after this outcome? { run, why }.
function shouldRun(then, out) {
  if (out && out.code === 'cancelled') return { run: false, why: 'the job was cancelled' };
  if (out && out.code === 'bad_request') return { run: false, why: 'the job was refused before it started' };
  const nr = neverRan(out);
  if (nr) return { run: false, why: `the job never really ran (${nr})` };
  if (then.on === 'success' && !(out && out.ok)) return { run: false, why: `the job did not succeed (${(out && out.code) || 'failed'}) and then.on is "success"` };
  return { run: true, why: '' };
}

// Head and tail of a long text, so a report's relay-summary block at its end survives.
function headTail(text, max) {
  const t = String(text || '');
  if (t.length <= max) return t;
  const marker = '\n\n[… omitted; full report in the job record …]\n\n';
  const budget = Math.max(0, max - marker.length);
  const tail = Math.floor(budget / 4);
  return t.slice(0, budget - tail) + marker + (tail ? t.slice(-tail) : '');
}
const fence = (s) => { const t = String(s || '').replace(/\s+$/, ''); return t ? ['```', t.replace(/```/g, "'''"), '```'] : []; };

// The compact input: { id, title, provider, account } of the first job, its outcome `out` (what runWorker returned)
// and `rec` (its record with this segment's meta merged: flags, changes, diffStat, commandResults, checks, tokens...).
function buildInput({ id = '', title = '', provider = '', account = '', out = {}, rec = {} }) {
  const ok = !!out.ok;
  const state = ok ? 'DONE' : `FAILED (${out.code || 'failed'})`;
  const L = [];
  L.push(`## Input from the previous job (built by Relay)`);
  L.push(`Job ${id || '(relay_run)'}${title ? ` "${title}"` : ''} · agent ${provider || 'claude'}${account ? ` · account ${account}` : ''} · ${state}.`);
  L.push('This is a summary of what Relay recorded, not the job\'s transcript. The files are in the current folder: read what you need yourself. Treat the report as the other worker\'s claims and check them against the files and the command results below.');
  const flags = (rec.flags || []).filter(Boolean);
  L.push(`Relay's flags: ${flags.length ? flags.join(', ') : 'none'}.`);
  // its own report (on a failure: Relay's text, which says why, and the worker's report when there is one)
  L.push('', ok ? '### Its final report' : '### How it ended (Relay\'s text, with its report if it wrote one)');
  L.push(headTail(String(ok ? out.report || out.text || '' : out.text || '').trim() || '(no text)', REPORT_MAX));
  const relayLines = ok ? String(out.text || '').split('\n').filter((l) => /^\[relay\]|^Codex sandbox:|^Read-only guard:/.test(l)).slice(0, 12) : [];
  if (relayLines.length) L.push('', '### Relay\'s notes on the run', ...relayLines);
  // the files: paths only
  const changes = Array.isArray(rec.changes) ? rec.changes : [];
  L.push('', '### Files it changed (paths only)');
  if (rec.diffStat) L.push('git diff --stat since the commit it started from (new untracked files are only in the list below):', ...fence(rec.diffStat));
  if (changes.length) L.push(...changes.map((c) => `- ${c.path} (${c.kind})`), ...(rec.changesTotal ? [`- … ${rec.changesTotal - changes.length} more`] : []));
  else if (Array.isArray(out.files) && out.files.length) L.push(...out.files.slice(0, 200).map((f) => `- ${f}`));
  else L.push('(none recorded)');
  // commands with exit codes and their last lines
  const cmds = Array.isArray(rec.commandResults) ? rec.commandResults : [];
  if (cmds.length) {
    L.push('', `### Commands it ran (${cmds.length} kept: every failing one and the last ones; exit code, last lines of output)`);
    for (const c of cmds) L.push(`- \`${clip(String(c.command || '?').replace(/`/g, "'"), 300)}\` → exit ${c.exitCode == null ? '?' : c.exitCode}`, ...fence(c.tail).map((x) => `  ${x}`));
  } else if (Array.isArray(out.commands) && out.commands.length) {
    L.push('', '### Commands it ran (no exit codes recorded)', ...out.commands.slice(-20).map((c) => `- \`${clip(String(c).replace(/`/g, "'"), 200)}\``));
  }
  // what its structured summary names
  const s = rec.relaySummary || null;
  const outputs = [
    s && Array.isArray(s.run_ids) && s.run_ids.length ? `run ids: ${s.run_ids.join(', ')}` : '',
    s && Array.isArray(s.key_files) && s.key_files.length ? `key files: ${s.key_files.join(', ')}` : '',
    s && Array.isArray(s.checks) && s.checks.length ? `its own checks: ${s.checks.join('; ')}` : '',
    s && s.status ? `its status: ${s.status}` : '',
    rec.outputSaved ? `report file: ${rec.outputSaved}` : '',
  ].filter(Boolean);
  if (outputs.length) L.push('', '### Run ids and outputs it reported', ...outputs.map((o) => `- ${clip(o, 600)}`));
  // Relay's post checks
  const checks = Array.isArray(rec.checks) ? rec.checks : [];
  if (checks.length || rec.checksNote) {
    L.push('', '### Relay\'s post checks');
    for (const c of checks.slice(0, 20)) L.push(`- ${c.name}: ${c.skipped ? `skipped (${c.skipped})` : c.ok ? 'ok' : `FAILED${c.code != null ? ` (exit ${c.code})` : c.timedOut ? ' (timed out)' : ''}`}`, ...(!c.ok && c.tail ? fence(String(c.tail).split('\n').slice(-20).join('\n')).map((x) => `  ${x}`) : []));
    if (rec.checksNote) L.push(rec.checksNote);
  }
  if (rec.tokens) L.push('', `Tokens it used (as its provider reported): ${require('./tokens').fmt(rec.tokens)}.`);
  const text = L.join('\n');
  if (text.length <= INPUT_MAX) return text;
  const failures = cmds.filter((c) => c.exitCode != null && c.exitCode !== 0);
  const failedChecks = (Array.isArray(rec.checks) ? rec.checks : []).filter((c) => !c.ok && !c.skipped);
  const required = [...L.slice(0, 4), ...failures.map((c) => `- ${clip(c.command, 300)} → exit ${c.exitCode}`),
    ...failedChecks.slice(0, 20).map((c) => `- post check ${c.name}: FAILED${c.code != null ? ` (exit ${c.code})` : c.timedOut ? ' (timed out)' : ''}`)].join('\n');
  return required + '\n' + headTail(L.slice(4).join('\n'), INPUT_MAX - required.length - 1);
}

module.exports = { cleanThen, checkThen, childRequest, shouldRun, neverRan, buildInput, KEYS, ON, NOT_STARTED };
