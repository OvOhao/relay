'use strict';
// Token usage per job, as each provider reports it, so the savings of a Codex-builds / Claude-analyses pipeline can be
// measured. Nothing here estimates: only numbers the CLI's own stream gives are kept.
//   Claude (`claude -p --output-format stream-json`): the result event's `usage` (input_tokens,
//     cache_creation_input_tokens, cache_read_input_tokens, output_tokens) and total_cost_usd.
//   Codex (`codex exec --json`): each turn.completed's `usage` (input_tokens, cached_input_tokens, output_tokens,
//     reasoning_output_tokens). Codex's input_tokens already include the cached ones; Claude's input_tokens do not, so
//     `input` below is always the whole input (new + cache writes + cache reads) and `cached` the part read from cache.
// cacheWrite is the cache-creation subset of input. calls counts Claude num_turns or Codex turn events.
// Every worker run appends one line to <home>/tokens.jsonl (provider, account, job id, the record): relay_status sums
// the last 24 hours by provider from it. The file is cut back to its last KEEP_LINES lines when it grows past MAX_BYTES.

const fs = require('fs');
const path = require('path');
const store = require('./store');

const KEYS = ['input', 'cacheWrite', 'cached', 'output', 'reasoning'];
const MAX_BYTES = 2e6;
const KEEP_LINES = 5000;
const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

const empty = () => ({ input: 0, cacheWrite: 0, cached: 0, output: 0, reasoning: 0, costUsd: 0, calls: 0 });
const isEmpty = (t) => !t || (KEYS.every((k) => !num(t[k])) && !num(t.costUsd));

// One Claude result event's usage -> a record (null when it carries none).
function fromClaude(usage, costUsd, turns) {
  if (!usage || typeof usage !== 'object') return null;
  const cached = num(usage.cache_read_input_tokens);
  const cacheWrite = num(usage.cache_creation_input_tokens);
  const t = { ...empty(), input: num(usage.input_tokens) + cacheWrite + cached, cacheWrite, cached,
    output: num(usage.output_tokens), costUsd: num(costUsd), calls: num(turns) || 1 };
  return isEmpty(t) ? null : t;
}
// One Codex turn.completed usage -> a record (null when it carries none).
function fromCodex(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const t = { ...empty(), input: num(usage.input_tokens), cached: num(usage.cached_input_tokens), output: num(usage.output_tokens), reasoning: num(usage.reasoning_output_tokens), calls: 1 };
  return isEmpty(t) ? null : t;
}

function add(a, b) {
  if (!b) return a ? { ...a } : null;
  const out = { ...empty(), ...(a || {}) };
  for (const k of [...KEYS, 'calls']) out[k] = num(out[k]) + num(b[k]);
  // Pre-breakdown records combine fresh input and cache writes.
  if (a?.unknownCacheWrite || b.unknownCacheWrite || (a && a.cacheWrite == null) || b.cacheWrite == null) out.unknownCacheWrite = true;
  out.costUsd = Math.round((num(out.costUsd) + num(b.costUsd)) * 1e6) / 1e6;
  return out;
}

const total = (t) => (t ? num(t.input) + num(t.output) : 0);
const short = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : String(Math.round(n)));
// "12.3k tokens (in 10k, 8k of them cached; out 2.3k) · $0.04"
function fmt(t) {
  if (isEmpty(t)) return '';
  const split = t.cacheWrite == null || t.unknownCacheWrite ? 'cache write unavailable'
    : `fresh ${short(Math.max(0, num(t.input) - num(t.cached) - num(t.cacheWrite)))} · cache write ${short(num(t.cacheWrite))}`;
  return `${short(total(t))} tokens (in ${short(num(t.input))}${num(t.cached) ? `, ${short(num(t.cached))} of them cached` : ''}; out ${short(num(t.output))}${num(t.reasoning) ? `, ${short(num(t.reasoning))} reasoning` : ''})${num(t.costUsd) ? ` · $${num(t.costUsd).toFixed(2)}` : ''} · ${split} · ${num(t.calls)} call${t.calls === 1 ? '' : 's'}`;
}

const logFile = () => path.join(store.home(), 'tokens.jsonl');
// One worker run's usage (skipped when it reported none).
function record({ provider = 'claude', account = '', jobId = '', category = 'worker', tokens, at = Date.now() } = {}) {
  if (isEmpty(tokens)) return;
  try {
    const f = logFile();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, `${JSON.stringify({ at, provider, category, account, ...(jobId ? { jobId } : {}), tokens })}\n`);
    if (fs.statSync(f).size > MAX_BYTES) {
      const lines = fs.readFileSync(f, 'utf8').trim().split('\n').slice(-KEEP_LINES);
      require('./fslock').writeFileAtomic(f, `${lines.join('\n')}\n`);
    }
  } catch { /* accounting never stops a job */ }
}

// { <provider>: { ...record, runs } } over the last `ms` (default 24 h).
function byProvider({ ms = 86400e3, now = Date.now() } = {}) {
  const out = {};
  let text = '';
  try { text = fs.readFileSync(logFile(), 'utf8'); } catch { return out; }
  for (const l of text.split('\n')) {
    if (!l) continue;
    let e;
    try { e = JSON.parse(l); } catch { continue; }
    if (!e || now - Number(e.at || 0) > ms) continue;
    const p = String(e.provider || 'claude');
    out[p] = { ...add(out[p] || empty(), e.tokens), healthRuns: (out[p]?.healthRuns || 0) + Number(e.category === 'health'), runs: ((out[p] && out[p].runs) || 0) + 1 };
  }
  return out;
}

// { <account>: { ...record, runs } } per account. Each account's run counts from since[<account>] (ms) when given,
// else from `now - ms` (default 7 days): relay_status and `relay list` show what each account used since its weekly
// window began, so the provider's percentage (which resets) can be checked against the tokens actually sent.
function byAccount({ since = {}, ms = 7 * 86400e3, now = Date.now(), aliases = new Map() } = {}) {
  const out = {};
  let text = '';
  try { text = fs.readFileSync(logFile(), 'utf8'); } catch { return out; }
  for (const l of text.split('\n')) {
    if (!l) continue;
    let e;
    try { e = JSON.parse(l); } catch { continue; }
    if (!e || !e.account) continue;
    const alias = aliases.get(e.account);
    const name = alias && e.at <= alias.until ? alias.name : e.account;
    const from = Number.isFinite(since[name]) ? since[name] : now - ms;
    const at = Number(e.at || 0);
    if (at < from || at > now) continue;
    out[name] = { ...add(out[name] || empty(), e.tokens), runs: (out[name]?.runs || 0) + 1 };
  }
  return out;
}
// "5.6M tokens in 3 runs" (or "no runs")
const runsLine = (t) => (t && t.runs ? `${short(total(t))} tokens in ${t.runs} run${t.runs === 1 ? '' : 's'}` : 'no runs');

// relay_status's line: "Tokens, last 24 h by provider: claude 1.2M tokens (...) in 12 runs · codex ..."
function statusLine(opts) {
  const all = byProvider(opts);
  const names = Object.keys(all).sort();
  if (!names.length) return 'Tokens, last 24 h by provider: none recorded yet.';
  return `Tokens, last 24 h by provider: ${names.map((p) => `${p} ${fmt(all[p])} in ${all[p].runs} run${all[p].runs === 1 ? '' : 's'}${all[p].healthRuns ? ` (${all[p].healthRuns} health)` : ''}`).join(' · ')}.`;
}

module.exports = { empty, isEmpty, fromClaude, fromCodex, add, total, fmt, short, record, byProvider, byAccount, runsLine, statusLine, logFile };
