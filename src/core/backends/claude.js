'use strict';
// The Claude Code backend: a worker is a headless `claude -p --output-format stream-json` run, scoped to one account
// by CLAUDE_CONFIG_DIR. Locating and spawning the binary lives in ../claude.js (also used by login, connect and the
// CLI); this module is what the engine, usage readings and login checks need from it. Interface: see ./index.js.

const fs = require('fs');
const path = require('path');
const setup = require('../setup');
const paths = require('../paths');
const { bashHook, filesOnly: needsFileToolsOnly } = require('../shell');
const workerContext = require('../worker-context');
const { spawnClaude, accountEnv, killTree, authStatus } = require('../claude');
const { looksLikeLimit, isJobAuthFailure, looksLikeContextLimit, looksLikeMissingSession, parseReset } = require('../parse');

const id = 'claude';

// hidePaths (absolute; hide_paths and an isolated job's Relay records): Read deny rules (set by the caller) only stop the
// file tools, so the run also gets Claude Code's bash sandbox with these paths in filesystem.denyRead. Live probe
// (2.1.32x): with it, `grep -r`, `ls` and `git status` get "Operation not permitted" on them; without it `grep -r .`
// printed hidden files. The sandbox fails closed (failIfUnavailable), commands may not leave it, and HTTP(S) stays open
// through its proxy (allowedDomains "*"); raw TCP such as ssh, and writes outside the job folder, do not work there.
// isolated (an isolated job): Claude Code's auto memory off (autoMemoryEnabled: false, "Claude will not read from or
// write to the auto-memory directory"; the account's MEMORY.md otherwise lands in the system prompt) and its git
// snapshot off (includeGitInstructions: false also skips the "gitStatus" block with recent commit subjects). Both keys
// are in the settings schema bundled with Claude Code 2.1.323; ISOLATED_ENV sets the env switch for auto memory too.
const ISOLATED_SETTINGS = { autoMemoryEnabled: false, includeGitInstructions: false };
const ISOLATED_ENV = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
function sandboxSettings(hidePaths, { isolated = false, sealed = false } = {}, platform = paths) {
  return {
    ...(isolated || sealed ? ISOLATED_SETTINGS : {}),
    sandbox: {
      enabled: !platform.windows, failIfUnavailable: true, allowUnsandboxedCommands: false,
      filesystem: { denyRead: require('../project').compactDenies(hidePaths, { max: Infinity, platform }).map(platform.claudePath) }, // compacted with keep paths by the caller
      network: { allowedDomains: sealed ? [] : ['*'] },
    },
  };
}

// Relay's turn-boundary stop (engine.js): a PostToolUse hook that ends the run once `stopFile` exists. It runs after
// each tool call has finished, so the run never stops inside a tool call; with parallel calls all of them finish first.
// Live probe (2.1.323): `{"continue":false}` from it ends the run with a success result whose terminal_reason is
// "hook_stopped" (stop_reason "tool_use"), the tool results are in the session, and a --resume continues from there.
// The hook also writes `<stopFile>.fired`, so a stop by the user's own hooks is not mistaken for Relay's.
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const STOP_JSON = JSON.stringify({ continue: false, stopReason: 'Relay: the session reached its context cap; the work continues in a new session.' });
function stopHook(stopFile) {
  stopFile = paths.slash(stopFile);
  const mark = paths.windows ? ': >' : 'touch'; // Bash builtin even when Git's usr/bin is off PATH
  return { matcher: '*', hooks: [bashHook(`if [ -f ${shq(stopFile)} ]; then ${mark} ${shq(`${stopFile}.fired`)}; printf '%s' ${shq(STOP_JSON)}; fi; exit 0`)] };
}

// The handoff note turn (noTools): a PreToolUse hook refuses every tool call before it runs, in any permission mode.
// The turn keeps the work turns' tool list and flags (hooks are not part of the prompt), so the session's prompt cache
// still matches: live probe (2.1.332, haiku), cache writes 142 tokens with the hook vs 24.5k with a narrower tool list.
const NO_TOOLS_REASON = 'Relay handoff turn: tools are disabled. Write the handoff note only.';
const NO_TOOLS_JSON = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: NO_TOOLS_REASON } });
const noToolsHook = () => ({ matcher: '*', hooks: [bashHook(`printf '%s' ${shq(NO_TOOLS_JSON)}; exit 0`)] });

// Claude Code's --settings accepts a regular JSON file up to 2 MiB. permissions.deny wins over allow,
// including for Read rules (https://code.claude.com/docs/en/permissions). Unlike //absolute rules, /path
// rules anchor at the settings file's directory. Preserve their original CLI anchor at the job's cwd.
const SETTINGS_MAX_BYTES = 2 * 1024 * 1024;
// --restricted ignores user and repository settings (including permissions.allow and hooks).
// Claude exempts some of its own files from the working-directory check. The hook narrows
// that exception to this session's saved outputs, even if another session starts concurrently.
const WEB_TOOLS = ['WebSearch', 'WebFetch'];
function sealedSettings(cwd, configDir, sid, web) {
  if (!cwd || !path.isAbsolute(cwd) || !/^[a-zA-Z0-9_-]+$/.test(sid)) throw Error('A sealed run needs an absolute cwd and a valid session id.');
  // Resolved even before the account's first session creates the folder: the guard compares real paths.
  const real = p => (fs.existsSync(p) ? fs.realpathSync(p) : p);
  const root = real(path.join(real(path.resolve(configDir || setup.hubDir())), 'projects'));
  const results = require('../sessions').folderNames(cwd).map(name => path.join(root, name, sid, 'tool-results'));
  const guard = path.join(__dirname, '..', '..', 'sealed-read.js');
  const command = `ELECTRON_RUN_AS_NODE=1 ${[process.execPath, guard, ...(web ? ['--web'] : []), cwd, ...results].map(paths.slash).map(shq).join(' ')} || exit 2`;
  // Bare WebFetch grants the tool without adding domains to the shell sandbox.
  // Keep it a direct tool even on versions that offer a web-fetch subagent.
  const denyWeb = web ? ['Agent(web-fetch)', ...require('../../sealed-read').denyDomains] : WEB_TOOLS;
  return {
    claudeMdExcludes: ['**'],
    permissions: {
      blockReadsOutsideWorkingDirectories: true,
      additionalDirectories: results,
      allow: [...results.map(dir => require('../project').absRule('Read', path.join(dir, '**'))), ...(web ? WEB_TOOLS : [])],
      deny: ['Bash', 'PowerShell', ...denyWeb, 'mcp__*', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'],
    },
    hooks: { PreToolUse: [{ matcher: '*', hooks: [bashHook(command)] }] },
  };
}

function buildArgs({ context = {}, cwd, stopFile, noTools = false, sessionId, model, effort, permissionMode, allowedTools = [], deniedTools = [], appendSystemPrompt = '', extraArgs = [], hidePaths = [], isolated = false, sealed = false, web = false } = {}, platform = paths) {
  const { fileRule } = platform;
  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  let settings = { ...context.settings };
  if (sealed) {
    const sid = sessionId || require('crypto').randomUUID();
    settings = sealedSettings(cwd, context.configDir, sid, web === true);
    if (!sessionId) args.push('--session-id', sid);
    args.push('--restricted', '--disable-slash-commands', '--tools', ['Read', 'Grep', 'Glob', ...(web === true ? WEB_TOOLS : [])].join(','));
    permissionMode = 'dontAsk';
    allowedTools = [];
    extraArgs = [];
    appendSystemPrompt = '';
  }
  // Native Windows cannot enforce Claude's Bash sandbox. Restrict the
  // actual tool list as well as denying shells, subagents and MCP. Sealed
  // runs already have a narrower list and their own deny-only read hook.
  const filesOnly = !sealed && needsFileToolsOnly({ isolated, hidePaths }, platform.windows);
  if (filesOnly) {
    args.push('--tools', 'Read,Grep,Glob,Edit,Write,NotebookEdit', '--disable-slash-commands');
    deniedTools = [...deniedTools, 'Bash', 'PowerShell', 'Agent', 'mcp__*'];
    const conflict = extraArgs.find(arg => /^--(?:tools|mcp-config|settings|agents?|plugin-dir|permission-mode|dangerously-skip-permissions)(?:=|$)/.test(arg));
    if (conflict || permissionMode === 'bypassPermissions') {
      throw Error(`Windows file isolation cannot be combined with ${conflict?.split('=')[0] || 'bypassPermissions'}. Check Relay's permission mode and Extra args.`);
    }
  }
  if (permissionMode) args.push('--permission-mode', permissionMode);
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (sessionId) args.push('--resume', sessionId);
  if (allowedTools.length && allowedTools.reduce((n, r) => n + Buffer.byteLength(r) + 1, 0) <= 8192) {
    args.push('--allowedTools', ...allowedTools);
  } else if (allowedTools.length) {
    settings.permissions = { ...settings.permissions, allow: [...(settings.permissions?.allow || []), ...allowedTools.map(r => fileRule(r, cwd))] };
  }
  if (deniedTools.length) {
    settings.permissions = { ...settings.permissions, deny: [...new Set([...(settings.permissions?.deny || []), ...deniedTools.map(r => fileRule(r, cwd))])] };
  }
  if (appendSystemPrompt) args.push('--append-system-prompt', appendSystemPrompt); // a task preset's background
  if (hidePaths?.length || isolated || sealed) Object.assign(settings, sandboxSettings(hidePaths || [], { isolated, sealed }, platform));
  if (noTools) settings.hooks = { ...settings.hooks, PreToolUse: [noToolsHook(), ...(settings.hooks?.PreToolUse || [])] };
  if (stopFile) settings.hooks = { ...settings.hooks, PostToolUse: [...(settings.hooks?.PostToolUse || []), stopHook(stopFile)] };
  if (Object.keys(settings).length) {
    if (extraArgs.some(arg => arg === '--settings' || arg.startsWith('--settings='))) {
      throw new Error('Worker permissions and hooks conflict with --settings in Relay extra arguments.');
    }
    const json = JSON.stringify(settings);
    const size = Buffer.byteLength(json);
    if (size > SETTINGS_MAX_BYTES) throw new Error(`Claude --settings exceeds the 2 MiB limit (${size} bytes). Refusing to drop worker permissions.`);
    args.push('--settings', workerContext.writeContextFile(context, 'settings.json', json));
  }
  if (sealed || filesOnly) {
    const empty = workerContext.writeContextFile(context, 'sealed-servers.json', JSON.stringify({ mcpServers: {} }));
    args.push('--strict-mcp-config', '--mcp-config', empty);
  } else if (context?.mcpFile) {
    if (extraArgs.some(arg => arg === '--mcp-config' || arg.startsWith('--mcp-config='))) {
      throw new Error('worker_mcp conflicts with --mcp-config in Relay extra arguments.');
    }
    args.push('--strict-mcp-config', '--mcp-config', context.mcpFile);
  }
  args.push(...extraArgs);
  return args;
}

const env = (acct, extra = {}) => accountEnv(acct, extra);
const isolatedEnv = () => ({ ...ISOLATED_ENV });
function spawn(args, opts, workerConfig) {
  // Workers already have the parsed project config. Health checks and takeovers supply only a cwd.
  const config = workerConfig ?? (opts?.cwd ? require('../project').loadConfig(opts.cwd).config : null);
  return spawnClaude(args, { ...opts, workerGitSnapshot: args.includes('--restricted') ? false : config?.workerGitSnapshot });
}
const prepare = (acct) => setup.syncSharedFiles(acct.configDir);
// Before a resume: the session's newest copy (any account's sign-in folder, or ~/.claude) is carried into this
// account's own projects folder, under Claude Code's folder name for the cwd (core/sessions.js). Returns carry()'s answer.
const carrySession = (acct, sessionId, { cwd } = {}) => {
  const sessions = require('../sessions');
  return sessions.carry(acct.configDir, sessionId, { cwd, configDirs: sessions.claudeConfigDirs() });
};

const resultText = (c) => String(typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x && x.text) || '').join(' ') : '').slice(0, 300);
// The last ~10 lines of a tool result (at most 2000 characters).
const resultTail = (c, lines = 10) => String(typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x && x.text) || '').join('\n') : '')
  .replace(/\s+$/, '').split('\n').slice(-lines).join('\n').slice(-2000);

function toolSummary(input = {}) {
  const v = input.command || input.file_path || input.path || input.pattern || input.url || input.description || '';
  return String(v || JSON.stringify(input)).slice(0, 160);
}

// The parts of a tool call's input that say what it touched (paths, patterns, the shell command), never file contents:
// Relay checks them after the run (hide_paths). Each value is cut at 4000 characters.
const INPUT_KEYS = ['file_path', 'path', 'notebook_path', 'pattern', 'glob', 'command'];
function toolInput(input = {}) {
  const out = {};
  for (const k of INPUT_KEYS) if (typeof input[k] === 'string' && input[k]) out[k] = input[k].slice(0, 4000);
  return out;
}

// How full the session's context is: the input of the last model call (new input + cache writes + cache reads), from
// an assistant message's usage. Sub-agent messages (parent_tool_use_id) have their own context and are skipped.
function contextTokens(u) {
  if (!u || typeof u !== 'object') return null;
  const n = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'].reduce((s, k) => s + (Number(u[k]) || 0), 0);
  return n > 0 ? n : null;
}
// The model's context window, when the stream says it (the result's modelUsage: { "<model>": { contextWindow } }).
function contextWindowOf(ev) {
  const all = ev && ev.modelUsage && typeof ev.modelUsage === 'object' ? Object.values(ev.modelUsage) : [];
  const w = all.map((m) => Number(m && m.contextWindow) || 0).filter((x) => x > 0);
  return w.length ? Math.max(...w) : null;
}

// Each model's window ({ "<model>": n }): a run can use more than one model (e.g. a small one for side tasks), and the
// session's own model (the init event's, e.g. "claude-haiku-5-5", which is also its modelUsage key) is what counts.
function contextWindows(ev) {
  const out = {};
  for (const [m, u] of Object.entries((ev && ev.modelUsage && typeof ev.modelUsage === 'object' && ev.modelUsage) || {})) if (Number(u && u.contextWindow) > 0) out[m] = Number(u.contextWindow);
  return out;
}

// Raw stream-json event -> the few transcript items the UI cares about.
function parseEvent(ev, acct) {
  const account = acct.name;
  if (ev.type === 'system' && ev.subtype === 'init') return [{ kind: 'init', account, model: ev.model }];
  if (ev.type === 'assistant') {
    const tokens = ev.parent_tool_use_id ? null : contextTokens(ev.message?.usage);
    const ctx = tokens ? [{ kind: 'context', account, tokens }] : [];
    return ctx.concat((ev.message?.content || []).flatMap((b) => {
      if (b.type === 'text' && b.text?.trim()) return [{ kind: 'text', account, text: b.text }];
      if (b.type === 'tool_use') return [{ kind: 'tool', account, name: b.name, summary: toolSummary(b.input), id: b.id || null, input: toolInput(b.input) }];
      return [];
    }));
  }
  // A tool call's result. error: it failed or was refused (e.g. by a deny rule), and the start of `text` says why
  // (health checks tell "refused" from "ran and failed" by it). `tail`: the last lines of its output (health checks
  // keep them, so a failure's stderr survives).
  if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
    return ev.message.content.filter((b) => b && b.type === 'tool_result').map((b) => ({ kind: 'tool_result', account, id: b.tool_use_id || null, error: !!b.is_error, text: b.is_error ? resultText(b.content) : '', tail: resultTail(b.content) }));
  }
  if (ev.type === 'rate_limit_event' && ev.rate_limit_info?.status === 'allowed_warning') {
    const i = ev.rate_limit_info;
    const pct = i.utilization != null ? ` (${Math.round(i.utilization * 100)}% used)` : '';
    return [{ kind: 'notice', level: 'info', code: 'near_limit', params: { account, pct: i.utilization != null ? Math.round(i.utilization * 100) : null }, text: `${account} is close to its ${i.rateLimitType || 'usage'} limit${pct}` }];
  }
  if (ev.type === 'result') {
    const window = contextWindowOf(ev);
    // the run's token usage as the stream reports it (core/tokens.js), for the job record and relay_status
    const used = require('../tokens').fromClaude(ev.usage, ev.total_cost_usd, ev.num_turns);
    return [...(window ? [{ kind: 'context', account, window, windows: contextWindows(ev) }] : []), ...(used ? [{ kind: 'usage', account, tokens: used }] : []), { kind: 'result', account, ok: !ev.is_error, durationMs: ev.duration_ms, turns: ev.num_turns }];
  }
  return [];
}

const sessionIdFrom = (ev) => (ev.type === 'system' && ev.subtype === 'init' && ev.session_id) || null;
const limitFromEvent = (ev) => (ev.type === 'rate_limit_event' && ev.rate_limit_info?.status === 'rejected' ? ev.rate_limit_info : null);
const resultFrom = (ev) => (ev.type === 'result' ? ev : null);

const detectLimit = (text) => {
  const limited = looksLikeLimit(text || '');
  return { limited, resetAt: limited ? parseReset(text || '') : null };
};

function outcome({ sid, result, rejected, assistantAuthError = false, stderr = '', code }) {
  const text = (result && result.result) || stderr.trim();
  if (result?.subtype === 'error_max_turns') return { kind: 'error', code: 'max_turns', sid, text: 'Claude reached its turn limit.' };
  if (result && !result.is_error) return { kind: 'done', sid, result };
  if (isJobAuthFailure(result) || (result?.is_error === true && assistantAuthError)) return { kind: 'auth', sid, text: text || 'authentication_failed' };
  if (rejected || looksLikeLimit(text || '')) {
    return { kind: 'limited', sid, resetAt: rejected?.resetsAt || parseReset(text || ''), limitType: rejected?.rateLimitType, text };
  }
  if (looksLikeContextLimit(text)) return { kind: 'error', code: 'context_limit', sid, text };
  if (looksLikeMissingSession(text)) return { kind: 'error', code: 'session_missing', sid, text };
  return { kind: 'error', sid, text: text || `claude exited with code ${code}` };
}

// `claude -p /usage` (see ../usage.js, which also caches and interprets the readings). Required late: usage.js
// itself picks backends through ./index.js.
const readUsage = (acct, timeoutMs) => require('../usage').fetchUsage(acct, timeoutMs);
const loginStatus = (acct, timeoutMs) => authStatus(acct, timeoutMs);

module.exports = {
  workerContext, id, buildArgs, stopHook, noToolsHook, NO_TOOLS_REASON, sandboxSettings, carrySession, ISOLATED_SETTINGS, ISOLATED_ENV, isolatedEnv, env, spawn, killTree, prepare, parseEvent, sessionIdFrom, limitFromEvent, resultFrom, outcome,
  detectLimit, detectAuth: isJobAuthFailure, readUsage, loginStatus, toolSummary, toolInput, contextTokens, contextWindowOf, contextWindows,
};
