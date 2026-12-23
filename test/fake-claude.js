'use strict';
// Stand-in for `claude -p --output-format stream-json`, driven by a per-account script so the
// failover logic can be tested without burning real quota.
//   FAKE_STATE : dir for counters + invocation log
//   FAKE_PLAN  : JSON { "<accountDirName>": ["ok", "limit:3600", ...] }  (one entry per invocation)
// Behaviours: ok | park:<min> | parkbad | needwrite | limit:<secs> | limit-text:<secs> | context-limit | too-long | auth | hang | crash
// Prompts Relay sends by itself use no plan entry:
//   RELAY_HANDOFF…       a handoff note ("FAKE HANDOFF NOTE …"), or the context-limit error with FAKE_HANDOFF_FAIL=1
//   RELAY_HEALTH_CHECK…  runs the numbered commands as Bash calls; FAKE_HEALTH { "<account>": { "<cmd>": "allowed:<exit>" | "refused"
//                        | "flaky:<exit>" (exits <exit> with a network error the first time, 0 after) } }; each call's tool result
//                        carries its output (non-zero: "Exit code N" and an ssh-like error line, as Claude Code returns it)
// FAKE_CONTEXT: tokens in the session's context (every assistant message reports it; FAKE_CONTEXT_WINDOW: the window)

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
// Include short-lived commands such as /usage that exit before the worker invocation log.
if (process.env.FAKE_GIT_ENV_LOG) {
  fs.appendFileSync(process.env.FAKE_GIT_ENV_LOG, `${process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS ?? 'unset'}\n`);
}
// What a run was given after --allowedTools (its values run until the next flag), and the arguments after a "--extra" marker.
const flagValues = (flag) => { const i = args.indexOf(flag); if (i < 0) return null; const out = []; for (let k = i + 1; k < args.length && !args[k].startsWith('--'); k++) out.push(args[k]); return out; };
const settingsFile = args.includes('--settings') ? args[args.indexOf('--settings') + 1] : null;
const settings = settingsFile ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : null;
const toolRules = (flag, key) => {
  const rules = [...(flagValues(flag) || []), ...(settings?.permissions?.[key] || [])];
  return rules.length ? rules : null;
};
const extraArgsSeen = () => { const i = args.indexOf('--extra'); return i < 0 ? null : args.slice(i + 1); };
// FAKE_SIGNED_OUT: login folders (by name) that have no login, as if it was never made or was removed (the demo)
// FAKE_STATE/signed-out: the same, read at each call, so a test can sign a folder back in under a running job runner
const signedOutFile = process.env.FAKE_STATE ? path.join(process.env.FAKE_STATE, 'signed-out') : null;
const signedOut = [...(process.env.FAKE_SIGNED_OUT || '').split(','), ...(signedOutFile && fs.existsSync(signedOutFile) ? fs.readFileSync(signedOutFile, 'utf8').trim().split(',') : [])];
if (signedOut.includes(path.basename(process.env.CLAUDE_CONFIG_DIR || ''))) process.env.FAKE_LOGGED_OUT = '1';
if (args[0] === 'auth') {
  if (args[1] === 'logout') { // record which login folder was signed out (macOS: Claude Code drops its Keychain entry)
    if (process.env.FAKE_STATE) fs.appendFileSync(path.join(process.env.FAKE_STATE, 'logouts.log'), `${process.env.CLAUDE_CONFIG_DIR || ''}\n`);
    process.exit(0);
  } else if (args[1] === 'login') {
    // pretend the browser sign-in takes a few seconds
    if (process.env.RELAY_URL_FILE) fs.writeFileSync(process.env.RELAY_URL_FILE, 'https://claude.ai/oauth/authorize?demo=1\n');
    setTimeout(() => process.exit(0), Number(process.env.FAKE_LOGIN_MS || 3000));
  } else {
    console.log(JSON.stringify(process.env.FAKE_LOGGED_OUT
      ? { loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' } // a computer where only the desktop app is signed in
      : { loggedIn: true, email: 'fake@example.com', subscriptionType: 'max' }));
    process.exit(0);
  }
  return;
}

if (args.includes('/usage') && process.env.FAKE_USAGE_HANG) { setInterval(() => {}, 1000); return; } // a reading that never ends
if (args.includes('/usage') && process.env.FAKE_LOGGED_OUT) { // a folder without a login: a cost summary, no numbers
  console.log(JSON.stringify({ result: 'Total cost:            $0.0000\nTotal duration (API):  0s\nUsage:                 ' }));
  process.exit(0);
}
// FAKE_USAGE: { "<login folder name>": [session %, hours to its reset, week %, hours to its reset] } (the demo)
const demoUsage = process.env.FAKE_USAGE && JSON.parse(process.env.FAKE_USAGE)[path.basename(process.env.CLAUDE_CONFIG_DIR || '')];
if (args.includes('/usage') && demoUsage) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const at = (hrs) => {
    const d = new Date(Date.now() + hrs * 3600e3);
    return `${d.toLocaleString('en-US', { month: 'short' })} ${d.getDate()}, ${d.getHours() % 12 || 12}${d.getHours() >= 12 ? 'pm' : 'am'} (${tz})`;
  };
  const [s, sh, w, wh] = demoUsage;
  console.log(JSON.stringify({ result: ['You are currently using your subscription', '', `Current session: ${s}% used · resets ${at(sh)}`, `Current week (all models): ${w}% used · resets ${at(wh)}`].join('\n') }));
  process.exit(0);
}
if (args.includes('/usage')) { // the official usage panel, as printed by a recent Claude Code
  const lines = [
    'You are currently using your subscription', '',
    'Current session: 12% used · resets Oct 8, 5pm (Pacific/Guadalcanal)',
    'Current week (all models): 20% used · resets Oct 14, 4pm (Pacific/Guadalcanal)',
    'Current week (Fable): 0% used · resets Oct 14, 4pm (Pacific/Guadalcanal)',
  ];
  console.log(JSON.stringify({ result: lines.join('\n') }));
  process.exit(0);
}
if (args[0] === 'mcp') { // `claude mcp add|remove|get ...` writes into <config dir>/.claude.json
  const cfg = path.join(process.env.CLAUDE_CONFIG_DIR || '.', '.claude.json');
  const j = fs.existsSync(cfg) ? JSON.parse(fs.readFileSync(cfg, 'utf8')) : {};
  j.mcpServers = j.mcpServers || {};
  if (args[1] === 'add') {
    const name = args.find((a, i) => i > 1 && !a.startsWith('-') && args[i - 1] !== '--scope' && args[i - 1] !== '-s');
    const dash = args.indexOf('--');
    j.mcpServers[name] = { type: 'stdio', command: args[dash + 1], args: args.slice(dash + 2), env: args.includes('-e') ? { raw: args[args.indexOf('-e') + 1] } : {} };
  } else if (args[1] === 'remove') {
    delete j.mcpServers[args.find((a, i) => i > 1 && !a.startsWith('-') && args[i - 1] !== '--scope' && args[i - 1] !== '-s')];
  }
  fs.writeFileSync(cfg, JSON.stringify(j));
  process.exit(0);
}

if (process.env.FAKE_ENV_DUMP) fs.appendFileSync(process.env.FAKE_ENV_DUMP, `${Object.keys(process.env).join('\n')}\n`);

const account = path.basename(process.env.CLAUDE_CONFIG_DIR || 'unknown');
const state = process.env.FAKE_STATE;
try { fs.mkdirSync(path.join(state, 'pids'), { recursive: true }); fs.writeFileSync(path.join(state, 'pids', String(process.pid)), ''); } catch { /* lets tests see which fake workers are still alive */ }
const plan = JSON.parse(process.env.FAKE_PLAN || '{}')[account] || ['ok'];
const counter = path.join(state, `${account}.n`);
// the plan entry for this invocation (Relay's own handoff and health prompts take none)
const nextBehaviour = () => {
  const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0;
  fs.writeFileSync(counter, String(n + 1));
  return plan[Math.min(n, plan.length - 1)];
};

let prompt = '';
process.stdin.on('data', (d) => (prompt += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DELAY = Number(process.env.FAKE_DELAY_MS || 0);
process.stdin.on('end', async () => {
  const ri = args.indexOf('--resume');
  const resume = ri >= 0 ? args[ri + 1] : null;
  const sid = resume || flagValues('--session-id')?.[0] || `sess-${Math.random().toString(36).slice(2, 8)}`;
  const mi = args.indexOf('--model');
  // FAKE_TRANSCRIPTS=1: sessions live where Claude Code keeps them, <config dir>/projects/<folder for cwd>/<id>.jsonl
  // (the folder name as Claude Code 2.1.32x makes it: non-alphanumerics to "-", over 200 characters cut + "-<hash>").
  // --resume of a session that is not there fails as the real CLI does; every run appends one line to its transcript.
  if (process.env.FAKE_TRANSCRIPTS) {
    const name = (c) => { const n = c.replace(/[^a-zA-Z0-9]/g, '-'); if (n.length <= 200) return n; let h = 0; for (let i = 0; i < c.length; i++) h = ((h << 5) - h + c.charCodeAt(i)) | 0; return `${n.slice(0, 200)}-${Math.abs(h).toString(36)}`; };
    const file = path.join(process.env.CLAUDE_CONFIG_DIR || '.', 'projects', name(process.cwd()), `${sid}.jsonl`);
    if (resume && !fs.existsSync(file)) {
      fs.appendFileSync(path.join(state, 'invocations.jsonl'), `${JSON.stringify({ account, behaviour: 'missing-session', resume, prompt })}\n`);
      console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: `No conversation found with session ID: ${resume}` }));
      process.exit(1);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ account, prompt: prompt.slice(0, 200) })}\n`);
    fs.mkdirSync(path.join(path.dirname(file), sid, 'tool-results'), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(file), sid, 'tool-results', `${account}.txt`), 'saved output');
  }
  const special = /^RELAY_HANDOFF/.test(prompt) ? 'handoff' : /^RELAY_HEALTH_CHECK/.test(prompt) ? 'health' : null;
  const behaviour = special || nextBehaviour();
  fs.appendFileSync(path.join(state, 'invocations.jsonl'), `${JSON.stringify({ account, behaviour, resume, prompt, model: mi >= 0 ? args[mi + 1] : null, strictMcp: args.includes('--strict-mcp-config'), mcpNames: args.includes('--mcp-config') ? Object.keys(JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1])).mcpServers) : null, effort: args.includes('--effort') ? args[args.indexOf('--effort') + 1] : null, allowedTools: toolRules('--allowedTools', 'allow'), disallowedTools: toolRules('--disallowedTools', 'deny'), permissionMode: args.includes('--permission-mode') ? args[args.indexOf('--permission-mode') + 1] : null, extra: extraArgsSeen(), appendSystem: args.includes('--append-system-prompt') ? args[args.indexOf('--append-system-prompt') + 1] : null, settings, settingsFile, args, memoryOffEnv: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY || null })}\n`);

  const ctxTokens = Number(process.env.FAKE_CONTEXT || 0);
  const usage = ctxTokens ? { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: ctxTokens - 10, output_tokens: 50 } : undefined;
  const out = (o) => {
    if (o.type === 'assistant' && usage && !o.message.usage) o = { ...o, message: { ...o.message, usage } };
    // the run's token usage, as Claude Code's result event carries it (FAKE_NO_USAGE: none)
    if (o.type === 'result' && !o.usage && !process.env.FAKE_NO_USAGE) o = { ...o, usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 400, output_tokens: 20 }, total_cost_usd: 0.01 };
    if (o.type === 'result' && ctxTokens) o = { ...o, modelUsage: { ...(process.env.FAKE_SIDE_WINDOW ? { 'side-model': { inputTokens: 3, contextWindow: Number(process.env.FAKE_SIDE_WINDOW) } } : {}), 'fake-model': { inputTokens: 10, contextWindow: Number(process.env.FAKE_CONTEXT_WINDOW || 200000) } } }; // FAKE_SIDE_WINDOW: a second model in the run
    console.log(JSON.stringify({ session_id: sid, ...o }));
  };
  out({ type: 'system', subtype: 'init', model: 'fake-model' });
  if (behaviour === 'handoff') {
    if (process.env.FAKE_HANDOFF_FAIL) { out({ type: 'result', subtype: 'success', is_error: true, result: 'Prompt is too long' }); process.exit(1); }
    if (process.env.FAKE_HANDOFF_TOOL) {
      // the model calls a tool anyway; the PreToolUse hooks from --settings decide first, as the real CLI does (a JSON
      // permissionDecision "deny" refuses it: "PreToolUse:<tool> hook error: <reason>"); FAKE_HANDOFF_TOOL_RUNS: no hooks run
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'unexpected', name: 'Read', input: { file_path: 'x' } }] } });
      let denied = '';
      if (!process.env.FAKE_HANDOFF_TOOL_RUNS) {
        for (const h of (settings?.hooks?.PreToolUse || []).flatMap((m) => m.hooks || [])) {
          const o = require('child_process').execFileSync(require('../src/core/shell').shellPath(), ['-c', h.command], { encoding: 'utf8' }).trim();
          try { const d = JSON.parse(o).hookSpecificOutput; if (d && d.permissionDecision === 'deny') denied = d.permissionDecisionReason; } catch { /* not JSON */ }
        }
      }
      if (!denied) fs.appendFileSync(path.join(state, 'handoff-tool-ran'), `${sid}\n`);
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'unexpected', is_error: !!denied, content: denied ? `PreToolUse:Read hook error: ${denied}` : 'file contents' }] } });
    }
    const extraSection = process.env.FAKE_HANDOFF_LONG ? '\n## Long section\n' + 'oversized section '.repeat(1000) : '';
    out({ type: 'assistant', message: { content: [{ type: 'text', text: `FAKE HANDOFF NOTE from ${sid}\n## Goal\nfinish the parser${extraSection}\n## Next step\nrun the tests` }] } });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'note', duration_ms: 5, num_turns: 1 });
    return;
  }
  if (behaviour === 'health') {
    const want = (JSON.parse(process.env.FAKE_HEALTH || '{}')[account]) || {};
    const cmds = prompt.split('\n').map((l) => /^\d+\. (.*)$/.exec(l)).filter(Boolean).map((m) => m[1]);
    const results = [];
    for (const [k, cmd] of cmds.entries()) {
      let how = want[cmd] || 'allowed:0';
      if (how.startsWith('flaky:')) { // fails the first time this account runs it, then works
        const seen = path.join(process.env.FAKE_STATE || '.', `flaky-${account}-${Buffer.from(cmd).toString('hex').slice(0, 40)}`);
        how = fs.existsSync(seen) ? 'allowed:0' : `net:${how.split(':')[1]}`;
        if (process.env.FAKE_STATE) fs.writeFileSync(seen, '1');
      }
      const code = Number(how.split(':')[1] || 0);
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `toolu_h${k}`, name: 'Bash', input: { command: cmd } }] } });
      const res = (is_error, content) => out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `toolu_h${k}`, is_error, content }] } });
      if (how === 'refused') res(true, 'This command requires approval');
      // "claims-allowed": the worker says allowed although the call was refused (Relay must believe the tool result)
      else if (how === 'claims-allowed') res(true, 'Permission to use Bash has been denied.');
      else if (how.startsWith('net:')) res(true, `Exit code ${code}\nssh: connect to host gpu-box port 22: Operation timed out`);
      else if (code) res(true, `Exit code ${code}\n${Array.from({ length: 14 }, (_, i) => `line ${i + 1} of ${cmd}`).join('\n')}`);
      else res(false, `${cmd}: fine`);
      results.push({ cmd, status: how === 'refused' ? 'refused' : 'allowed', exit: how === 'refused' ? null : how === 'claims-allowed' ? 0 : code });
    }
    const block = process.env.FAKE_HEALTH_NOBLOCK ? 'done' : `Checked.\n\n\`\`\`relay-health\n${JSON.stringify({ results })}\n\`\`\``;
    out({ type: 'assistant', message: { content: [{ type: 'text', text: block }] } });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'health', duration_ms: 5, num_turns: 1 });
    return;
  }
  await sleep(DELAY);
  let [kind, arg] = behaviour.split(':');
  const result = (is_error, text) => out({ type: 'result', subtype: 'success', is_error, result: text, duration_ms: 5, num_turns: 1 });

  // tool-round: one tool call, then the PostToolUse hooks from --settings run as the real CLI runs them (Relay's
  // turn-boundary stop, backends/claude.js stopHook). {"continue":false} from one ends the run as Claude Code 2.1.323
  // does (success, terminal_reason "hook_stopped"); otherwise the model goes on and finishes with its report.
  if (kind === 'tool-round') {
    if (args.includes('--max-turns')) throw new Error('no bounded turns expected');
    // FAKE_CONTEXT_START: a first session's size at its first model call (it grows to FAKE_CONTEXT by the tool call);
    // a session started from a handoff note starts at FAKE_CONTEXT
    const start = Number(process.env.FAKE_CONTEXT_START || 0);
    if (start && !/Handoff from this thread's previous session/.test(prompt)) out({ type: 'assistant', message: { content: [{ type: 'text', text: 'starting' }], usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: start - 10, output_tokens: 5 } } });
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'check', name: 'Bash', input: { command: 'check-parser' } }] } });
    const hooks = (settings?.hooks?.PostToolUse || []).flatMap((m) => m.hooks || []);
    // The engine reads the usage (and may arm the stop) while the tool runs. `tool-round:stop`: the test expects Relay
    // to arm it, so the tool runs until the stop file exists (a loaded machine delivers the usage late), with a ceiling
    // that only decides how long a broken run takes to fail; plain `tool-round`: a short tool, no stop expected.
    if (arg === 'stop') {
      const stopFiles = hooks.map((h) => (h.command.match(/^if \[ -f '([^']+)' \]/) || [])[1]).filter(Boolean);
      const end = Date.now() + 60000 * (Number(process.env.RELAY_TEST_TIME_SCALE) > 0 ? Number(process.env.RELAY_TEST_TIME_SCALE) : 1);
      while (Date.now() < end && !stopFiles.some((f) => fs.existsSync(f))) await sleep(25);
    } else await sleep(150);
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'check', is_error: true, content: 'Exit code 7' }] } });
    let stop = false;
    for (const h of hooks) {
      const o = require('child_process').execFileSync(require('../src/core/shell').shellPath(), ['-c', h.command], { encoding: 'utf8' }).trim();
      try { if (o && JSON.parse(o).continue === false) stop = true; } catch { /* not JSON */ }
    }
    if (stop) { out({ type: 'result', subtype: 'success', is_error: false, result: '', stop_reason: 'tool_use', terminal_reason: 'hook_stopped', duration_ms: 5, num_turns: 2 }); return; }
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'FAKE OK after the tool round' }] } });
    result(false, 'FAKE OK after the tool round');
    return;
  }
  // barrier:<n>: the run waits until <n> barrier runs of this test are running at once, then goes on as `ok`. Proves
  // runs are side by side without timing them (a run that had to wait for another never sees the others arrive).
  if (kind === 'barrier') {
    const dir = path.join(state, 'barrier');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, String(process.pid)), '');
    const end = Date.now() + 60000 * (Number(process.env.RELAY_TEST_TIME_SCALE) > 0 ? Number(process.env.RELAY_TEST_TIME_SCALE) : 1);
    while (fs.readdirSync(dir).length < Number(arg) && Date.now() < end) await sleep(25);
    if (fs.readdirSync(dir).length < Number(arg)) { result(true, `barrier: only ${fs.readdirSync(dir).length} of ${arg} runs at once`); return; }
    kind = 'ok';
  }
  if (kind === 'ok') {
    // FAKE_WRITE: comma-separated paths (relative to the job folder) the fake worker writes, as a shell command would
    for (const w of (process.env.FAKE_WRITE || '').split(',').filter(Boolean)) {
      fs.mkdirSync(path.dirname(path.join(process.cwd(), w)), { recursive: true });
      fs.writeFileSync(path.join(process.cwd(), w), `written by the fake worker ${Date.now()}`);
    }
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'src/parser.ts' } }] } });
    // FAKE_TOOLS: [{ name, input, error }] tool calls to report (error: the call's result says it was refused)
    for (const [k, t] of JSON.parse(process.env.FAKE_TOOLS || '[]').entries()) {
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `toolu_${k}`, name: t.name, input: t.input || {} }] } });
      if (t.error) out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `toolu_${k}`, is_error: true, content: 'Permission to read this file has been denied.' }] } });
    }
    await sleep(DELAY);
    // FAKE_REPORT_CHARS: a long final report (tests check it reaches the dispatcher whole)
    if (process.env.FAKE_REPORT_CHARS) out({ type: 'assistant', message: { content: [{ type: 'text', text: `${'r'.repeat(Number(process.env.FAKE_REPORT_CHARS))}END-OF-REPORT` }] } });
    else if (process.env.FAKE_REPORT) out({ type: 'assistant', message: { content: [{ type: 'text', text: process.env.FAKE_REPORT }] } });
    else out({ type: 'assistant', message: { content: [{ type: 'text', text: `Picked up where the last account stopped. I split **parseExpr** into two passes and updated \`src/parser.ts\`.

Next I will run the tests.` }, { type: 'tool_use', name: 'Edit', input: { file_path: 'src/parser.ts' } }] } });
    // FAKE_POSTSCRIPT: a background task finishes after the report; as the real CLI does (2.1.32x), the same process
    // ends that turn, gets a task notification and runs one more turn (init, a tool call, a short note, result)
    if (process.env.FAKE_REPORT && process.env.FAKE_POSTSCRIPT) {
      result(false, process.env.FAKE_REPORT);
      out({ type: 'system', subtype: 'task_notification' });
      out({ type: 'system', subtype: 'init', session_id: sid, model: 'fake-model' });
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_ps', name: 'Bash', input: { command: 'cat /tmp/bg.log' } }] } });
      out({ type: 'assistant', message: { content: [{ type: 'text', text: process.env.FAKE_POSTSCRIPT }] } });
    }
    await sleep(DELAY);
    result(false, `done by ${account}`);
  } else if (kind === 'park' || kind === 'parkbad') {
    // a worker that launched long-running work and parks: its report ends with RELAY_PARK (or a malformed one)
    // FAKE_PARK_TAIL: appended to the park line (e.g. " | runs: r1 | watch: cat status.json")
    const last = kind === 'park' ? `RELAY_PARK: ${arg || 5} | check whether out.txt says done${process.env.FAKE_PARK_TAIL || ''}` : 'RELAY_PARK: soon-ish, check later';
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'nohup ./experiment.sh &' } }] } });
    await sleep(DELAY);
    out({ type: 'assistant', message: { content: [{ type: 'text', text: `Launched the experiment (pid 4242), verified it runs. Logs: /tmp/exp.log. Status: tail /tmp/exp.log.\n\n${last}` }] } });
    result(false, `parked by ${account}`);
  } else if (kind === 'needwrite') {
    // a lock-free wake check that found finished results and asks for write access (core/park.js RELAY_NEED_WRITE)
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'The run finished; I need to write the results.\n\nRELAY_NEED_WRITE' }] } });
    out({ type: 'assistant', message: { content: [{ type: 'text', text: '```relay-summary\n{"status":"partial"}\n```' }] } });
    result(false, 'needs write');
  } else if (kind === 'limit') {
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Date.now() / 1000 + Number(arg), rateLimitType: 'five_hour' } });
    result(true, "You've hit your session limit · resets 3pm");
    process.exit(1);
  } else if (kind === 'limit-text') {
    result(true, `Claude AI usage limit reached|${Math.floor(Date.now() / 1000) + Number(arg)}`);
    process.exit(1);
  } else if (kind === 'model-denied') {
    result(true, 'The model does not exist or you do not have access to it.');
    process.exit(1);
  } else if (kind === 'context-limit') {
    result(true, 'Context limit reached · /compact or /clear to continue');
    process.exit(1);
  } else if (kind === 'too-long') { // what Claude Code says when a session's context is full
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Working on it, reading more files...' }] } });
    result(true, 'Prompt is too long');
    process.exit(1);
  } else if (kind === 'auth') {
    if (process.env.FAKE_AUTH_TOUCH) fs.writeFileSync(process.env.FAKE_AUTH_TOUCH, '1'); // the login session went away
    out({ type: 'result', is_error: true, error: 'authentication_failed', api_error_status: 401, result: 'authentication_failed · Not logged in' });
    process.exit(1);
  } else if (kind === 'auth-tool') {
    out({ type: 'user', message: { content: [{ type: 'tool_result', content: 'not logged in' }] } });
    result(true, 'tool reported: not logged in');
    process.exit(1);
  } else if (kind === 'hang') {
    setInterval(() => {}, 1000);
  } else if (kind === 'crash') {
    // FAKE_WRITE: what it changed before it crashed (a half-done job)
    for (const w of (process.env.FAKE_WRITE || '').split(',').filter(Boolean)) {
      fs.mkdirSync(path.dirname(path.join(process.cwd(), w)), { recursive: true });
      fs.writeFileSync(path.join(process.cwd(), w), `half written by the fake worker ${Date.now()}`);
    }
    process.exit(3);
  }
});
