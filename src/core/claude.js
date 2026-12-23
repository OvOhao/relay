'use strict';
// Locating and spawning the user's own `claude` binary, scoped to one account's config dir.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const store = require('./store');
const { checkSpawnSize } = require('./spawn-size');

// A worker must run exactly like a standalone Claude Code signed in as that one account. A process that
// Relay starts from inside a Claude session (the MCP tool does) would otherwise inherit the HOST's
// variables: API keys / tokens that would bill the wrong thing, "host handles auth", "simple mode",
// the host's session, e-mail and socket. Strip all of them; keep only what Claude Code genuinely needs.
const HOST_VARS = /^(RELAY_LEADER$|ANTHROPIC_|CLAUDE_CODE_|CLAUDE_AGENT_SDK|CLAUDE_PREVIEW_|USE_(LOCAL|STAGING)_OAUTH$|CLAUDECODE$|CLAUDE_PID$|CLAUDE_EFFORT$|CLAUDE_CONFIG_DIR$)/;
const KEEP = new Set(['CLAUDE_CODE_GIT_BASH_PATH']); // Windows: where Git Bash lives

function cleanEnv(base = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(base)) if (KEEP.has(k) || !HOST_VARS.test(k)) env[k] = v;
  return env;
}

// The Claude desktop app ships and updates its own Claude Code. Prefer the newest build found there:
// older builds do not know commands such as /usage and may not understand newer session files.
// Windows / Linux: <root>/<version>/<build>/claude(.exe). macOS: the build is a signed app bundle,
// <root>/<version>/<build>/claude.app/Contents/MacOS/claude.
const BUNDLE_EXES = () => (process.platform === 'win32'
  ? ['claude.exe']
  : ['claude', path.join('claude.app', 'Contents', 'MacOS', 'claude')]);

function bundledClaudes() {
  const h = os.homedir();
  const roots = process.env.RELAY_BUNDLED_DIR ? [process.env.RELAY_BUNDLED_DIR] : [ // tests
    process.env.APPDATA && path.join(process.env.APPDATA, 'Claude', 'claude-code'),
    path.join(h, 'Library', 'Application Support', 'Claude', 'claude-code'),
    path.join(h, '.config', 'Claude', 'claude-code'),
  ].filter(Boolean);
  const found = [];
  for (const root of roots) {
    let versions = [];
    try { versions = fs.readdirSync(root); } catch { continue; }
    for (const v of versions) {
      let subs = [];
      try { subs = fs.readdirSync(path.join(root, v)); } catch { continue; }
      for (const sub of subs) {
        for (const exe of BUNDLE_EXES()) {
          const p = path.join(root, v, sub, exe);
          try { if (fs.statSync(p).isFile()) { found.push({ version: v, path: p }); break; } } catch { /* not a build dir */ }
        }
      }
    }
  }
  const num = (v) => v.split('.').map((n) => parseInt(n, 10) || 0);
  found.sort((a, b) => {
    const x = num(a.version), y = num(b.version);
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((y[i] || 0) !== (x[i] || 0)) return (y[i] || 0) - (x[i] || 0);
    return 0;
  });
  return found;
}

function findClaude() {
  const bundled = bundledClaudes()[0];
  if (bundled) return bundled.path;
  const win = process.platform === 'win32';
  const exts = win ? (process.env.PATHEXT || '.EXE;.CMD').toLowerCase().split(';') : [''];
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const h = os.homedir();
  dirs.push(
    path.join(h, '.local', 'bin'),
    path.join(h, '.claude', 'local'),
    ...(win && process.env.APPDATA ? [path.join(process.env.APPDATA, 'npm')] : []),
    '/usr/local/bin',
    '/opt/homebrew/bin',
  );
  for (const dir of dirs) {
    for (const ext of exts) {
      const p = path.join(dir, `claude${ext}`);
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch { /* keep looking */ }
    }
  }
  throw new Error('Claude Code was not found. Install it from https://claude.com/claude-code, then reopen Relay.');
}

function claudeCmd(settings = store.loadSettings()) {
  const raw = process.env.RELAY_CLAUDE_CMD; // test hook: JSON array or a single path
  if (raw) return raw.trim().startsWith('[') ? JSON.parse(raw) : [raw];
  return [settings.claudePath || findClaude()];
}

function accountEnv(acct, extra = {}) {
  return { ...cleanEnv(), CLAUDE_CONFIG_DIR: acct.configDir, ...extra };
}

// `group: true` (worker and takeover runs): on macOS / Linux the run gets its own process group, so stopping it
// also stops whatever it started (a test runner, a dev server) instead of leaving those running.
function spawnClaude(args, opts = {}) {
  const settings = store.loadSettings();
  const [cmd, ...pre] = claudeCmd(settings);
  const shell = /\.(cmd|bat)$/i.test(cmd); // npm-installed shims need a shell on Windows
  const { group, env: base = process.env, workerGitSnapshot = settings.workerGitSnapshot, ...rest } = opts;
  // Skip Claude's expensive startup git status on every Relay launch, including /usage.
  // Keep this on the child alone. Codex also uses cleanEnv().
  const env = { ...base };
  if (workerGitSnapshot === true) delete env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS;
  else env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS = '1';
  const own = !!group && process.platform !== 'win32';
  const argv = [...pre, ...args];
  checkSpawnSize(cmd, argv, env);
  const child = spawn(cmd, argv, { windowsHide: true, shell, ...(own ? { detached: true } : {}), ...rest, env });
  if (own) child.relayGroup = true;
  return child;
}

// `claude auth status` only inspects local credentials: a stale token can still say loggedIn.
function authStatus(acct, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawnClaude(['auth', 'status'], { env: accountEnv(acct), stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (e) {
      return resolve({ loggedIn: false, error: e.message });
    }
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.on('error', (e) => resolve({ loggedIn: false, error: e.message }));
    child.on('close', () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(out));
      } catch {
        resolve({ loggedIn: false, error: 'unreadable `claude auth status` output' });
      }
    });
  });
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } else if (child.relayGroup && child.pid) {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); } // the whole group, or at least the run
  } else {
    child.kill('SIGTERM');
  }
}

module.exports = { claudeCmd, accountEnv, cleanEnv, spawnClaude, authStatus, killTree, bundledClaudes };
