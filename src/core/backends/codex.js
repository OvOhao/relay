'use strict';
// The OpenAI Codex CLI backend: a worker is a `codex exec --json` run, scoped to one ChatGPT login by CODEX_HOME.
// Two kinds of job:
//   - read-only (permissionMode 'plan': reviews, audits): profile "relay-review", nothing writable, sandbox read-only;
//   - write-capable (the job names scope or write_paths; the caller passes sandbox.write): profile "relay-write", the
//     same read-deny rules plus `write` on the given folders inside the job folder (the job folder itself for a scope
//     job, the write_paths folders for a write_paths job), `write` on the repository's git dirs when they lie outside
//     the job folder (a linked worktree's .git/worktrees/<name> and the common .git), `write` on a temporary folder of
//     its own (TMPDIR), `read` on protected paths and on the git dirs' hooks/ and config (the sandbox refuses writes
//     there), sandbox workspace-write, and the network loopback-only by default (sandbox.network 'local'; true: on;
//     false / 'off': off).
//     What the job changed is judged afterwards by Relay's usual checks (attribution, write_paths, protected paths,
//     post checks), exactly as for a Claude job.
// Every run, new or resumed, gets:
//   - its own CODEX_HOME (the account's configDir) and GIT_CONFIG_GLOBAL=/dev/null;
//   - the read-deny permission profile below (home denied, the job folder and the few program folders Codex needs
//     readable) and its sandbox mode, re-passed on every resume (resume forgets them);
//   - $CODEX_HOME/config.toml ignored, execpolicy rules ignored, plugins / apps / browser / computer use off, no MCP
//     servers, approvals never. Never any --dangerously-bypass-* flag.
// Relay never writes into a Codex home: everything is passed with -c. Before each run a canary check (`codex sandbox`
// with the same profile, no model call) must show that credentials cannot be read and the job folder can; after it,
// the session's rollout file is checked for the profile that was really applied (for a write job: writable entries only
// inside the folders Relay gave, and the network as asked).
// Live probe (codex-cli 0.170.0, a session with no login, so no model call): with profile "relay-write" the rollout's
// turn_context shows active_permission_profile "relay-write", sandbox_policy { type: "workspace-write", writable_roots,
// network_access }, and permission_profile.network "restricted" (network={enabled=false}) or "enabled"; `codex sandbox`
// with a `write` entry under a `read` parent writes there and gets "Operation not permitted" next to it.
// Live probes (codex-cli 0.170.0, `codex sandbox`, no model call), 2026-11-25:
//   - loopback only: `--enable network_proxy` with network={enabled=true,domains={},allow_local_binding=true}: a
//     listener on 127.0.0.1, ::1 or 0.0.0.0 accepts connections; DNS lookups, raw TCP (nc to a public address) and
//     curl to a public host are refused. Without allow_local_binding a listen fails (EPERM); with enabled=false a listen
//     fails whatever else is set; enabled=true alone opens the internet too. The session's rollout records this mode
//     only as network "enabled", so the preflight checks that a direct outbound connection fails.
//   - `rm -rf <dir>` inside a writable folder works in the sandbox. A Codex job that saw "rm -rf" rejected met Codex's
//     own command safety rule ("rm -f style commands are not permitted"), which needs a human approval: with
//     approval_policy "never" nobody can give it, and Relay cannot turn it off. The worker is told to delete otherwise.
//   - node (OpenSSL) reads /System/Library/OpenSSL/openssl.cnf and /usr/bin/git (the Xcode shim) reads the Command Line
//     Tools folder and writes an xcrun cache in TMPDIR: both now readable / provided (SYSTEM_READ, the job's TMPDIR).
// Not available: Settings' deniedTools (Claude rules) have no Codex equivalent Relay can pass without writing into the
// Codex home (execpolicy .rules files live there, and --ignore-rules is on), so Relay checks a Codex job's commands
// against the Bash(...) deny rules afterwards and flags DENIED_COMMAND (deniedCommandHits).
// Interface: see ./index.js. Extras: preflight, verifyRun, resumeAcrossAccounts, register, deniedCommandHits.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn: spawnProc, spawnSync } = require('child_process');
const store = require('../store');
const paths = require('../paths');
const { cleanEnv, killTree } = require('../claude');
const { checkSpawnSize } = require('../spawn-size');

const id = 'codex';
const PROFILE = 'relay-review';
const WRITE_PROFILE = 'relay-write';
// A write-capable run: the caller's sandbox names the folders it may write (absolute, inside the job folder).
const writeMode = (sandbox) => !!(sandbox && Array.isArray(sandbox.write) && sandbox.write.length);
const profileName = (sandbox) => (writeMode(sandbox) ? WRITE_PROFILE : PROFILE);
// A write job's network: 'on' (sandbox.network true), 'local' (loopback only) or 'off' (anything else).
const netMode = (sandbox) => (!writeMode(sandbox) ? 'off' : sandbox.network === true ? 'on' : sandbox.network === 'local' ? 'local' : 'off');
const NET_TOML = { off: 'network={enabled=false}', on: 'network={enabled=true}', local: 'network={enabled=true,domains={},allow_local_binding=true}' };
// A write job with ssh (sandbox.ssh): ~/.ssh readable so ssh can use its config and keys. Only with the network on.
const sshMode = (sandbox) => writeMode(sandbox) && sandbox.ssh === true && netMode(sandbox) === 'on';
const NET_TEXT = { off: 'off', on: 'on (asked for)', local: 'loopback only' };
// System files common tools need, readable in unsealed profiles (none under home): OpenSSL's config (node, curl, python),
// /etc (ssl certificates, hosts, the shell's profile), time zones, /usr/share, and the Command Line Tools / Xcode
// folder the /usr/bin/git shim runs from.
let systemReadCache = null;
function systemReads() {
  if (paths.windows) return [];
  if (systemReadCache) return systemReadCache;
  const out = ['/System/Library/OpenSSL', '/private/etc', '/private/var/db/timezone', '/usr/share', '/Library/Developer/CommandLineTools'];
  try {
    const dev = require('child_process').execFileSync('xcode-select', ['-p'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const m = /^(\/Applications\/[^/]+\.app)(\/|$)/.exec(dev);
    if (m) out.push(m[1]);
  } catch { /* no developer tools */ }
  systemReadCache = out.filter((p) => { try { return fs.existsSync(p) && !inside(p, os.homedir()) && !inside(os.homedir(), p); } catch { return false; } });
  return systemReadCache;
}
// A folder outside the job folder a write job may write: a git dir (a path segment ending in ".git" and a HEAD or
// objects inside), or its own temporary folder (relay-codex-* in the system temp folder). Never home or above it,
// never a folder holding credentials or Relay's data.
function extraWritable(p, kind) {
  if (!p || !path.isAbsolute(p)) return false;
  const h = os.homedir();
  if (inside(h, p)) return false;
  for (const s of [store.home(), path.join(h, '.codex'), path.join(h, '.ssh'), path.join(h, '.claude'), path.join(h, '.config'), path.join(h, 'Library'), path.join(h, '.aws'), path.join(h, '.gnupg')]) if (inside(p, s) || inside(s, p)) return false;
  if (kind === 'tmp') return /^relay-codex-/.test(path.basename(p)) && (paths.windows ? [os.tmpdir()] : [os.tmpdir(), '/tmp', '/private/tmp']).some((t) => inside(p, t) || inside(p, real(t)));
  return p.split(path.sep).some((seg) => /\.git$/.test(seg)) && ['HEAD', 'objects'].some((n) => fs.existsSync(path.join(p, n)));
}
// PATH for a write job's commands: the PATH Codex gets, without the folders under home the sandbox cannot read (a
// program found there cannot run, and node's execvp stops at the first one with EPERM: live probe, `rm` from node
// failed while ~/.bun/bin came first). The readable program folders (programPaths) stay.
function sandboxPath(raw = process.env.PATH || '') {
  const h = os.homedir();
  const keep = new Set(programPaths());
  return [...new Set(String(raw).split(path.delimiter).filter(Boolean))].filter((d) => (!inside(d, h) || keep.has(path.resolve(d))) && !MOUNTED.some((m) => inside(d, m)) && fs.existsSync(d)).join(path.delimiter);
}
// The program folders on PATH outside home, readable for a write job (its commands find their programs there): a
// .../bin or .../sbin folder gives its install prefix (python and conda need their lib/ next to bin/), anything else
// the folder itself; never a top-level folder such as /usr, /opt or /Applications as a whole (live probe: /opt/anaconda3,
// a Python.framework version and an app's Resources folder on PATH were unreadable, so their programs could not run,
// and node's execvp gave up with EPERM at the first unreadable folder).
// System mounts the sandbox cannot traverse with a read entry (live probe: /System/Cryptexes/App/usr/bin stayed
// unreadable; it holds only Safari's safaridriver): left off PATH.
const MOUNTED = ['/System/Cryptexes', '/System/Volumes'];
const BROAD = new Set(['/', '/usr', '/opt', '/var', '/private', '/private/var', '/Applications', '/Library', '/System', '/Users', '/Volumes', '/etc', '/tmp', '/private/tmp']);
function pathReads(raw = process.env.PATH || '') {
  const h = os.homedir();
  const out = new Set();
  for (const d of String(raw).split(path.delimiter).filter((x) => x && path.isAbsolute(x))) {
    const dir = path.resolve(d);
    if (inside(dir, h) || inside(h, dir)) continue;
    const root = /[\\/]s?bin$/.test(dir) ? path.dirname(dir) : dir;
    if (BROAD.has(root) || inside(store.home(), root) || inside(root, store.home()) || !fs.existsSync(root)) continue;
    if (MOUNTED.some((m) => inside(dir, m))) continue;
    out.add(root);
  }
  return [...out];
}
// A write job's writable folders besides its own: its git dirs (inside or outside cwd) and its TMPDIR, as checked.
const extraRoots = (sandbox) => (!writeMode(sandbox) ? [] : [...(sandbox.gitDirs || []).filter((p) => extraWritable(p, 'git')), ...(sandbox.tmp && extraWritable(sandbox.tmp, 'tmp') ? [sandbox.tmp] : [])]);
const writeRoots = (sandbox) => (!writeMode(sandbox) ? [] : [...sandbox.write, ...extraRoots(sandbox)]);
// A Codex session lives in one CODEX_HOME's sessions/ folder: it cannot be resumed under another account.
const resumeAcrossAccounts = false;
const FEATURES_OFF = ['plugins', 'apps', 'browser_use', 'computer_use'];

// ---- the binary ----
const codexExts = () => process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').toLowerCase().split(';').filter(Boolean) : [''];
const windowsShim = (file) => process.platform === 'win32' && /\.(cmd|bat)$/i.test(file);

function codexFile(file) {
  try {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st?.isFile()) return null;
    fs.accessSync(file, fs.constants.X_OK);
    // Keep the link for spawning and programPaths(), and track the target for deduplication and upgrades.
    return { path: file, real: fs.realpathSync(file), mtime: st.mtimeMs, ino: st.ino };
  } catch { return null; }
}

function configuredCodex() {
  const custom = store.loadSettings().codexPath;
  if (custom == null || custom === '') return null;
  const file = typeof custom === 'string' && codexFile(path.resolve(custom.replace(/^~(?=$|[\\/])/, os.homedir())));
  // X_OK alone only checks existence on Windows.
  if (!file || (process.platform === 'win32' && !codexExts().includes(path.extname(file.path).toLowerCase()))) {
    throw Object.assign(new Error(`Invalid codexPath in settings.json. "${custom}" is missing or not executable.`), { code: 'codex_path' });
  }
  return file;
}

// SemVer precedence ignores build metadata. Split only the first hyphen (later ones belong to identifiers).
const versionParts = (v) => v.split('+', 1)[0].replace('-', '.').split('.');
function newerVersion(a, b) {
  if (!a || !b) return !!a;
  const x = versionParts(a), y = versionParts(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] === y[i]) continue;
    const xn = /^\d+$/.test(x[i]), yn = /^\d+$/.test(y[i]);
    if (xn !== yn) return yn; // numeric prerelease identifiers sort below text
    if (xn && x[i].length !== y[i].length) return x[i].length > y[i].length;
    return x[i] > y[i];
  }
  if (x.length === y.length) return false;
  if (Math.min(x.length, y.length) === 3) return x.length === 3; // release beats prerelease
  return x.length > y.length;
}

function codexVersion(file) {
  const shim = windowsShim(file);
  const r = spawnSync(shim ? `"${file}"` : file, ['--version'], {
    env: cleanCodexEnv(), shell: shim, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 65536,
  });
  if (r.error || r.status !== 0) return null;
  const match = /^[ \t]*(?:codex(?:-cli)?[ \t]+)?v?(\d+\.\d+\.\d+(?:-[\da-z-]+(?:\.[\da-z-]+)*)?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?)(?=\s|$)/im.exec(`${r.stdout}\n${r.stderr}`);
  return match && !versionParts(match[1]).some((n) => /^0\d+$/.test(n)) ? match[1] : null;
}

let codexCache;
function findCodex(pinned = null) {
  const dirs = [...(process.env.PATH || '').split(path.delimiter).filter(Boolean), path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  const exts = codexExts();
  const files = new Map();
  if (pinned) files.set(pinned.real, pinned);
  for (const dir of new Set(dirs)) {
    for (const ext of exts) {
      const file = codexFile(path.resolve(dir, `codex${ext}`));
      if (file && !files.has(file.real)) files.set(file.real, file);
    }
  }
  if (!files.size) throw Object.assign(new Error('The Codex CLI was not found. Install it (https://github.com/openai/codex), then try again.'), { code: 'codex_missing' });

  // Check the ordered list and target stats every time, but only run --version when something changed.
  const key = JSON.stringify([!!pinned, ...files.values()]);
  if (codexCache?.key === key) return codexCache.info;
  const candidates = Array.from(files.values(), (f) => ({ path: f.path, version: codexVersion(f.path) }));
  // Keep search order for ties, including when no version could be read.
  const chosen = pinned ? candidates[0] : candidates.reduce((best, c) => newerVersion(c.version, best.version) ? c : best);
  const info = { ...chosen, candidates };
  codexCache = { key, info };
  return info;
}

// On-demand diagnostics include other installations even when the user pinned one. Never probe a test command.
function codexInfo() {
  return process.env.RELAY_CODEX_CMD ? null : findCodex(configuredCodex());
}

function codexCmd() {
  const raw = process.env.RELAY_CODEX_CMD; // test hook: JSON array or a single path
  if (raw) return raw.trim().startsWith('[') ? JSON.parse(raw) : [raw];
  return [configuredCodex()?.path || findCodex().path];
}

// `codex login` (either mode) signs the account out at once: it revokes the refresh token with OpenAI's server and
// deletes $CODEX_HOME/auth.json before it shows a URL or code, so a sign-in started and then abandoned leaves the account
// signed out for good (measured on codex-cli 0.170). Only the sign-in manager may start one (`allowLogin`), never a
// recheck, and under a test run (RELAY_TEST=1 or node --test) only for a CODEX_HOME inside the OS temp folder.
const isLoginCmd = (args) => (args[0] === 'login' && !['status', '--help', '-h', 'help'].includes(args[1])) || args[0] === 'logout';
const underTestRun = () => process.env.RELAY_TEST === '1' || !!process.env.NODE_TEST_CONTEXT;
function insideTmp(dir) {
  if (!dir) return false;
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const d = real(dir);
  return (paths.windows ? [os.tmpdir()] : [os.tmpdir(), '/tmp']).map(real).some(t => inside(d, t));
}
function loginGuard(args, opts) {
  if (!isLoginCmd(args)) return;
  if (!opts.allowLogin) throw Object.assign(new Error(`Relay starts \`codex ${args.join(' ')}\` only from a sign-in you asked for.`), { code: 'login_not_allowed' });
  const home = opts.env?.CODEX_HOME;
  if (underTestRun() && !insideTmp(home)) {
    throw Object.assign(new Error(`Refusing \`codex ${args[0]}\` during a test run: CODEX_HOME ${home || '(unset)'} is not inside the temp folder.`), { code: 'login_not_allowed' });
  }
}

function spawn(args, opts = {}) {
  loginGuard(args, opts);
  const [cmd, ...pre] = codexCmd();
  const { group, allowLogin, ...rest } = opts;
  const own = !!group && process.platform !== 'win32';
  const shim = windowsShim(cmd);
  const argv = [...pre, ...args];
  checkSpawnSize(cmd, argv, rest.env);
  const child = spawnProc(shim ? `"${cmd}"` : cmd, argv, { windowsHide: true, shell: shim, ...(own ? { detached: true } : {}), ...rest });
  if (own) child.relayGroup = true;
  return child;
}

// Strip the host's OpenAI / Codex variables (an API key would bill the wrong thing, a CODEX_HOME would pick the wrong
// login) on top of the Claude ones, then point Codex at this account's home.
const HOST_VARS = /^(OPENAI_|CODEX_)/;
function cleanCodexEnv() {
  const base = cleanEnv();
  for (const k of Object.keys(base)) if (HOST_VARS.test(k)) delete base[k];
  return base;
}
function env(acct, extra = {}) {
  return { ...cleanCodexEnv(), CODEX_HOME: acct.configDir, GIT_CONFIG_GLOBAL: '/dev/null', ...extra };
}

const prepare = () => {}; // nothing to sync: Relay never writes into a Codex home

// ---- the read-deny profile ----
const { within: inside } = paths;

// Folders under $HOME that hold the Codex program itself: it re-executes itself inside the sandbox, so they must stay
// readable even though $HOME is denied. Only program folders: never $HOME itself, ~/.codex, or Relay's folder.
function programPaths(cmd = codexCmd()) {
  const h = os.homedir();
  const out = new Set();
  const add = (p) => {
    if (!p || !inside(p, h) || inside(h, p)) return; // outside home: readable through the rules below; home or above: never
    if (path.resolve(p) === path.join(h, '.codex') || inside(p, store.home()) || inside(store.home(), p)) return;
    out.add(path.resolve(p));
  };
  for (const exe of cmd.slice(0, 1)) {
    if (!path.isAbsolute(exe)) continue;
    add(path.dirname(exe)); // e.g. ~/.local/bin (the whole folder: the link alone is not enough)
    let real = exe;
    try { real = fs.realpathSync(exe); } catch { /* keep the given path */ }
    const m = /^(.*[\\/]packages[\\/]standalone)(?:[\\/]|$)/.exec(real);
    add(m ? m[1] : path.dirname(path.dirname(real))); // ~/.codex/packages/standalone, or <prefix> of <prefix>/bin/codex
  }
  return [...out];
}

// Folders a job may not run in: home itself or anything above it, and the folders holding credentials (the job folder
// is made readable, which would undo the deny for anything inside it).
function unsafeCwd(cwd) {
  const h = os.homedir();
  if (inside(h, cwd)) return 'it is your home folder or contains it';
  const sensitive = [store.home(), path.join(h, '.codex'), path.join(h, '.ssh'), path.join(h, '.claude'), path.join(h, '.config'), path.join(h, 'Library'), path.join(h, '.aws'), path.join(h, '.gnupg')];
  for (const s of sensitive) if (inside(cwd, s) || inside(s, cwd)) return `it is or contains ${s}`;
  try { if (fs.readdirSync(h).some((n) => /^\.claude/.test(n) && inside(path.join(h, n), cwd))) return 'it contains a Claude configuration folder'; } catch { /* home unreadable */ }
  return null;
}

// path -> access, in the order written. The more specific path wins; equal paths: deny > write > read.
// `hidePaths`: absolute paths inside the job folder the job may not read (hide_paths), denied after the folder itself.
// `sandbox` (a write job): `write` folders writable, then `readOnly` paths (protected) back to read under them; only
// paths inside the job folder are ever made writable.
function profileEntries(cwd, hidePaths = [], sandbox = null, recoveryPaths = [], platform = paths) {
  const { api: path, within: inside } = platform;
  const h = os.homedir();
  const relayHome = path.resolve(store.home());
  const e = { ':minimal': 'read' };
  if (sandbox?.sealed) {
    // Re-exec needs the actual binary. An install prefix or a bin folder can also hold user data.
    const [exe] = codexCmd();
    if (path.isAbsolute(exe)) e[real(exe)] = 'read';
  } else {
    e[':workspace_roots'] = 'read';
    for (const p of ['/opt/homebrew', '/usr/local']) if (fs.existsSync(p)) e[p] = 'read'; // git, rg, node, python
    for (const p of systemReads()) e[p] = 'read';
  }
  e[h] = 'deny';
  e[relayHome] = 'deny'; // Relay's own folder, also when RELAY_HOME is outside home
  if (!sandbox?.sealed) for (const p of programPaths()) e[p] = 'read';
  if (cwd) e[path.resolve(cwd)] = 'read'; // the job folder, also on resume (no -C there)
  if (cwd && writeMode(sandbox)) {
    for (const p of pathReads()) if (!(p in e)) e[p] = 'read';
    for (const p of sandbox.write) if (inside(p, cwd)) e[path.resolve(p)] = 'write';
    const extra = extraRoots(sandbox);
    for (const p of extra) e[path.resolve(p)] = 'write';
    // protected paths, and the git dirs' hooks/ and config, back to read under a writable folder
    for (const p of sandbox.readOnly || []) if ((inside(p, cwd) || extra.some((x) => inside(p, x))) && !(path.resolve(p) in e && e[path.resolve(p)] !== 'write')) e[path.resolve(p)] = 'read';
  }
  // ssh to the project's servers (sandbox.ssh, only with the network on): ~/.ssh readable (config, keys, known_hosts),
  // nothing in it writable. The rest of home stays denied.
  if (sshMode(sandbox)) e[path.join(h, '.ssh')] = 'read';
  if (!sandbox?.sealed) for (const p of recoveryPaths) e[path.resolve(p)] = 'read';
  // compactDenies expands Windows 8.3 aliases. Use the profile's native spelling
  // of each parent for its denies too, even when the hidden file doesn't exist yet.
  const roots = platform.windows ? [cwd, relayHome, h].filter(Boolean) : [];
  for (const p of hidePaths || []) {
    const abs = path.resolve(p);
    const root = roots.find(r => inside(abs, r));
    e[root ? path.resolve(root, platform.relative(root, abs)) : abs] = 'deny';
  }
  return e;
}

const tomlStr = (s) => JSON.stringify(String(s)); // a JSON string is a valid TOML basic string
// codex-cli 0.177.3 accepts key=value, not a config file path. Named profiles live under CODEX_HOME
// and exec resume has no --profile. Keep one complete table below Linux's usual 128 KiB per-argument limit.
const PROFILE_MAX_BYTES = 120 * 1024;
function profileArgs(cwd, hidePaths = [], sandbox = null, recoveryPaths = [], platform = paths) {
  const entries = Object.entries(profileEntries(cwd, hidePaths, sandbox, recoveryPaths, platform));
  const fsTable = entries.map(([p, a]) => `${tomlStr(p)}=${tomlStr(a)}`).join(',');
  const name = profileName(sandbox);
  // State the network explicitly for write jobs and sealed jobs (always off).
  const net = writeMode(sandbox) || sandbox?.sealed ? `,${NET_TOML[netMode(sandbox)]}` : '';
  const profile = `permissions={${name}={filesystem={${fsTable}}${net}}}`;
  const size = Buffer.byteLength(profile);
  if (size > PROFILE_MAX_BYTES) {
    throw fail('codex_profile_size', `Codex -c permissions is too large (${entries.length} filesystem entries, ${size} bytes, limit ${PROFILE_MAX_BYTES}). Reduce the number of hidden, protected or writable paths. Refusing to drop sandbox rules.`);
  }
  return ['-c', profile, '-c', `default_permissions=${tomlStr(name)}`];
}

function shellSettings(sandbox) {
  const set = ['GIT_CONFIG_GLOBAL="/dev/null"'];
  if (sandbox?.sealed) {
    // With inheritance and login shells off, commands need an explicit PATH. Keep the host's PATH out of it.
    const dirs = process.platform === 'win32' ? ['C:\\Windows\\System32'] : ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
    const systemPath = dirs.filter(p => {
      try { return fs.statSync(p).isDirectory(); } catch { return false; }
    }).join(path.delimiter);
    if (!systemPath) throw fail('codex_path', 'No system command folders found for a sealed Codex job.');
    set.push(`PATH=${tomlStr(systemPath)}`, `LC_ALL=${tomlStr(process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8')}`);
  } else if (writeMode(sandbox)) {
    if (sandbox.tmp && extraWritable(sandbox.tmp, 'tmp')) set.push(`TMPDIR=${tomlStr(sandbox.tmp)}`);
    set.push(`PATH=${tomlStr(sandboxPath())}`);
  }
  return `shell_environment_policy.set={${set.join(',')}}`;
}

// Flags every run gets, new or resumed.
function isolationArgs(cwd, hidePaths = [], sandbox = null, recoveryPaths = []) {
  return [
    '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
    ...FEATURES_OFF.flatMap((f) => ['--disable', f]),
    ...(netMode(sandbox) === 'local' ? ['--enable', 'network_proxy'] : []), // loopback only: Codex's proxy, no domain allowed
    '-c', 'approval_policy="never"',
    '-c', 'mcp_servers={}',
    // Hosted Responses search is separate from the network policy for local commands.
    ...(sandbox?.sealed ? ['-c', sandbox.web ? 'web_search="live"' : 'web_search="disabled"', '-c', 'project_doc_max_bytes=0',
      '-c', 'shell_environment_policy.inherit="none"', '-c', 'allow_login_shell=false'] : []),
    '-c', `sandbox_mode=${tomlStr(writeMode(sandbox) ? 'workspace-write' : 'read-only')}`,
    '-c', shellSettings(sandbox),
    ...profileArgs(cwd, hidePaths, sandbox, recoveryPaths),
  ];
}

// Claude names make no sense to Codex: refuse them instead of failing at the server.
const CLAUDE_MODEL = /^(haiku|sonnet|opus|fable|default|claude[-.].*|.*\[1m\])$/i;
const isClaudeModel = (m) => CLAUDE_MODEL.test(String(m || '').trim());

const fail = (code, message) => Object.assign(new Error(message), { code });

// isolated (an isolated job): the repository's git data is denied too (history would show other reviews). Home is
// denied anyway, but a .git inside the job folder (cwd is the git root) or a repository outside home is not.
// sandbox (a write job): { write: [absolute folders it may write], readOnly: [protected paths under them], network }.
function buildArgs({ recoveryPaths, sessionId, model, effort, permissionMode, appendSystemPrompt = '', cwd, hidePaths = [], isolated = false, sealed = false, web = false, sandbox = null } = {}) {
  if (sealed) {
    permissionMode = 'plan';
    isolated = true;
    appendSystemPrompt = '';
  }
  if (permissionMode !== 'plan' && !writeMode(sandbox)) throw fail('codex_read_only', 'A Codex job is read-only (read_only: true) unless it names what it changes (scope or write_paths).');
  if (permissionMode === 'plan') sandbox = sealed ? { sealed: true, web: web === true } : null; // a read-only run never gets a writable entry
  if (!model) throw fail('codex_model_required', 'This Codex account has no model set: Codex needs one (e.g. `relay add-codex <name> <home> --model <id>`).');
  if (isClaudeModel(model)) throw fail('codex_model', `"${model}" is a Claude model; a Codex worker needs a Codex model id.`);
  const common = [
    '--json', '-m', model,
    ...(effort ? ['-c', `model_reasoning_effort=${tomlStr(effort)}`] : []),
    ...(appendSystemPrompt ? ['-c', `developer_instructions=${tomlStr(appendSystemPrompt)}`] : []),
    ...isolationArgs(cwd, isolated && cwd ? [...(hidePaths || []), ...require('../project').gitDataDirs(cwd)] : hidePaths, sandbox, recoveryPaths),
  ];
  if (sessionId) return ['exec', 'resume', ...common, sessionId, '-']; // started in the job folder: resume has no -C
  // No `-s read-only` here: the -s flag overrides default_permissions, and the run then gets the stock read-only
  // sandbox that can read the whole disk (seen live on codex-cli 0.153.4: turn_context had no active profile).
  // `-c sandbox_mode="read-only"` (in isolationArgs) plus the profile is what resume uses, and it applies the profile.
  return ['exec', ...common, ...(cwd ? ['-C', cwd] : []), '-'];
}

// ---- events ----
const short = (s, n = 160) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
// The last `lines` lines of a command's output (at most 3000 characters).
const outputTail = (s, lines = 50) => String(s || '').replace(/\s+$/, '').split('\n').slice(-lines).join('\n').slice(-3000);
function parseEvent(ev, acct, ctx = {}) {
  const account = acct.name;
  const seen = ctx.seen || (ctx.seen = new Set());
  if (ev.type === 'thread.started') return [{ kind: 'init', account, model: ctx.model || '' }];
  if (ev.type === 'turn.completed') {
    // the turn's token usage as Codex reports it (core/tokens.js), for the job record and relay_status
    const used = require('../tokens').fromCodex(ev.usage);
    return [...(used ? [{ kind: 'usage', account, tokens: used }] : []), { kind: 'result', account, ok: true }];
  }
  if (ev.type === 'turn.failed') return [{ kind: 'result', account, ok: false }];
  if (ev.type === 'error') return [{ kind: 'notice', level: 'warn', code: 'codex_error', text: short(ev.message, 300) }];
  if (!/^item\.(started|updated|completed)$/.test(ev.type || '') || !ev.item) return [];
  const it = ev.item;
  const once = (key) => { if (seen.has(key)) return false; seen.add(key); return true; };
  switch (it.type) {
    case 'agent_message':
      return ev.type === 'item.completed' && String(it.text || '').trim() ? [{ kind: 'text', account, text: it.text }] : [];
    case 'command_execution': {
      // the call once (when it starts), and its exit code with the last lines of its output once it ends: the input a
      // follow-up job gets (core/followup.js). `error` stays false: a command that ran and failed was not refused.
      const call = once(`cmd:${it.id}`) ? [{ kind: 'tool', account, name: 'Bash', summary: short(it.command), id: it.id || null, input: { command: String(it.command || '').slice(0, 4000) } }] : [];
      const done = ev.type === 'item.completed' && once(`cmdr:${it.id}`) ? [{ kind: 'tool_result', account, id: it.id || null, error: false, text: '', exitCode: it.exit_code == null ? null : Number(it.exit_code), tail: outputTail(it.aggregated_output) }] : [];
      return [...call, ...done];
    }
    case 'file_change':
      return once(`fc:${it.id}`) ? (it.changes || []).map((c) => ({ kind: 'tool', account, name: 'Edit', summary: short(c.path), input: { file_path: String(c.path || '') } })) : [];
    case 'mcp_tool_call':
      return once(`mcp:${it.id}`) ? [{ kind: 'tool', account, name: `mcp__${it.server}__${it.tool}`, summary: short(JSON.stringify(it.arguments || {})) }] : [];
    case 'collab_tool_call':
      return once(`ag:${it.id}`) ? [{ kind: 'tool', account, name: 'Agent', summary: short(it.tool || it.prompt || '') }] : [];
    case 'web_search':
      return once(`ws:${it.id}`) ? [{ kind: 'tool', account, name: 'WebSearch', summary: short(it.query) }] : [];
    case 'error':
      return ev.type === 'item.completed' ? [{ kind: 'notice', level: 'warn', code: 'codex_error', text: short(it.message, 300) }] : [];
    default:
      return [];
  }
}

const sessionIdFrom = (ev) => (ev.type === 'thread.started' && ev.thread_id) || null;
const limitFromEvent = () => null; // the stream carries no rate-limit events
// The run's result: turn.completed / turn.failed; an `error` event stands in until one comes (it may be followed by a
// successful reconnect), and never replaces a turn's own result.
function resultFrom(ev, prev = null) {
  if (ev.type === 'turn.completed') return { ok: true, usage: ev.usage || null };
  if (ev.type === 'turn.failed') return { ok: false, message: String(ev.error?.message || 'turn failed') };
  if (ev.type === 'error' && (!prev || prev.provisional)) return { ok: false, provisional: true, message: String(ev.message || '') };
  return null;
}

// Texts from codex-rs/protocol/src/error.rs (UsageLimitReachedError, QuotaExceeded) and login/src/auth/manager.rs.
const LIMIT_RE = /(you've hit your usage limit|usage_limit_reached|quota exceeded)/i;
const AUTH_RE = /(401 unauthorized|missing bearer|sign in again|not logged in|refresh token (has expired|was already used|was revoked)|access token could not be refreshed)/i;
const RETRYING_RE = /^reconnecting\.\.\./i;

// "try again at 5:02 PM" (today, local time) or "try again at Nov 15th, 2026 5:02 PM".
function parseCodexReset(text, nowMs = Date.now()) {
  const m = /try again at\s+(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\s+)?(\d{1,2}):(\d{2})\s*([AP])M/i.exec(String(text || ''));
  if (!m) return null;
  const [, mon, day, year, hh, mm, ap] = m;
  const hour = (Number(hh) % 12) + (ap.toUpperCase() === 'P' ? 12 : 0);
  const now = new Date(nowMs);
  let t;
  if (mon) {
    const mi = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ').indexOf(mon.toLowerCase());
    if (mi < 0) return null;
    t = new Date(Number(year), mi, Number(day), hour, Number(mm), 0, 0);
  } else {
    t = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, Number(mm), 0, 0);
    if (t.getTime() <= nowMs) t.setDate(t.getDate() + 1);
  }
  return t.getTime() / 1000;
}

const detectLimit = (text) => {
  const limited = LIMIT_RE.test(String(text || ''));
  return { limited, resetAt: limited ? parseCodexReset(text) : null };
};
const detectAuth = (text) => AUTH_RE.test(String(text || '')) && !RETRYING_RE.test(String(text || '').trim());

function outcome({ sid, result, stderr = '', code }) {
  if (result && result.ok) return { kind: 'done', sid, result };
  const text = (result && result.message) || String(stderr).trim();
  if (detectLimit(text).limited) return { kind: 'limited', sid, resetAt: parseCodexReset(text), limitType: 'usage', text };
  if (detectAuth(text)) return { kind: 'auth', sid, text };
  if (require('../parse').looksLikeContextLimit(text)) return { kind: 'error', code: 'context_limit', sid, text: short(text, 600) };
  return { kind: 'error', sid, text: short(text, 600) || `codex exited with code ${code}` };
}

// ---- one-off commands ----
function runCmd(args, acct, { timeoutMs = 30000, cwd = os.tmpdir(), input = null } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let child;
    try {
      child = spawn(args, { cwd, env: env(acct, { RELAY_TAKEOVER: 'codex' }), stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ code: -1, out, err: e.message, error: e.message });
    }
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, err, error: e.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err, timedOut }); });
    if (input != null) child.stdin.end(input);
  });
}

// `codex login status`: "Logged in using ChatGPT" (exit 0) / "Not logged in" (exit 1). Local, no model call.
async function loginStatus(acct, timeoutMs = 20000) {
  if (!acct.configDir || !fs.existsSync(acct.configDir)) return { loggedIn: false };
  const r = await runCmd(['login', 'status'], acct, { timeoutMs });
  const text = `${r.out}\n${r.err}`;
  if (r.error) return { loggedIn: false, error: r.error };
  if (r.timedOut) return { loggedIn: false, error: '`codex login status` timed out' };
  if (/not logged in/i.test(text)) return { loggedIn: false };
  if (r.code === 0 && /logged in/i.test(text)) return { loggedIn: true };
  return { loggedIn: false, error: short(text, 160) || `codex login status exited with ${r.code}` };
}

// ---- usage: `codex app-server` JSON-RPC account/rateLimits/read (+ account/read for e-mail and plan). No model call.
function rowsFromRateLimits(rl) {
  const rows = [];
  for (const [key, w] of [['primary', rl?.primary], ['secondary', rl?.secondary]]) {
    if (!w || w.usedPercent == null) continue;
    const mins = Number(w.windowDurationMins) || 0;
    const label = mins >= 6 * 24 * 60 ? 'Current week' : mins && mins <= 24 * 60 ? `Current session (${Math.round(mins / 60)}h)` : `Codex ${key} window`;
    const resetsAt = Number(w.resetsAt) > 0 ? Number(w.resetsAt) : null;
    rows.push({ label, pct: Number(w.usedPercent), resetsAt, resetsText: '', windowMins: mins || null });
  }
  if (!rows.length) return null;
  const week = rows.find((r) => r.windowMins >= 6 * 24 * 60) || null;
  const session = rows.find((r) => r !== week && r.windowMins && r.windowMins <= 24 * 60) || null;
  return { session, week, others: rows.filter((r) => r !== session && r !== week), planType: rl?.planType || null, limitReached: rl?.rateLimitReachedType || null };
}

function appServer(acct, timeoutMs, modelsOnly = false) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(['app-server'], { cwd: os.tmpdir(), env: env(acct, { RELAY_TAKEOVER: 'usage' }), stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (e) {
      return resolve({ error: e.message });
    }
    const got = {};
    const models = new Set();
    const cursors = new Set();
    // Keep the shared usage slot until the CLI has actually exited.
    let result;
    const stop = () => child.kill('SIGKILL');
    process.once('exit', stop);
    const finish = (res) => {
      if (result) return;
      result = res;
      clearTimeout(timer);
      try { child.stdin.end(); } catch { /* gone */ }
      child.kill();
      timer = setTimeout(stop, 2000);
    };
    let timer = setTimeout(() => finish({ error: `timed out after ${Math.round(timeoutMs / 1000)} s`, timedOut: true, ...got }), timeoutMs);
    const send = (o) => { try { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...o })}\n`); } catch { /* closed */ } };
    child.stdin.on('error', () => {});
    child.on('error', (e) => { result ||= { error: e.message }; });
    child.on('close', () => {
      clearTimeout(timer);
      process.removeListener('exit', stop);
      resolve(result || { error: 'codex app-server stopped', ...got });
    });
    require('readline').createInterface({ input: child.stdout }).on('line', (line) => {
      let m;
      try { m = JSON.parse(line); } catch { return; }
      if (m.id === 1) {
        if (m.error) return finish({ error: m.error.message || 'Initialization failed' });
        send({ method: 'initialized' });
        if (modelsOnly) return send({ id: 4, method: 'model/list', params: {} });
        send({ id: 2, method: 'account/rateLimits/read' });
        send({ id: 3, method: 'account/read', params: { refreshToken: false } });
      } else if (modelsOnly && m.id === 4) {
        if (!Array.isArray(m.result?.data)) return finish({ error: m.error?.message || 'Invalid model list' });
        for (const row of m.result.data) {
          const model = row?.model || row?.id;
          if (typeof model === 'string' && store.cleanModel(model)) models.add(model);
        }
        const cursor = m.result.nextCursor;
        if (!cursor) return finish({ models: [...models] });
        if (cursors.has(cursor)) return finish({ error: 'Repeated model list cursor' });
        cursors.add(cursor);
        send({ id: 4, method: 'model/list', params: { cursor } });
      } else if (m.id === 2 || m.id === 3) {
        got[m.id === 2 ? 'limits' : 'account'] = m.error ? { error: m.error } : m.result;
        if (got.limits && got.account) finish(got);
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'relay', version: '0.1.0' } } });
  });
}

const USAGE_TIMEOUT_MS = () => Number(process.env.RELAY_USAGE_TIMEOUT_MS || 60000);
// The Codex limit from an account/rateLimits/read answer: `rateLimits`, or (when that carries no window) the "codex"
// entry of `rateLimitsByLimitId` (Codex CLI 0.170 sends both; the map is the newer shape).
function codexLimit(res) {
  const byId = res?.rateLimitsByLimitId && typeof res.rateLimitsByLimitId === 'object' ? res.rateLimitsByLimitId : {};
  const has = (rl) => rl && (rl.primary || rl.secondary);
  return [res?.rateLimits, byId.codex, ...Object.values(byId)].find(has) || res?.rateLimits || null;
}
async function readUsage(acct, timeoutMs = USAGE_TIMEOUT_MS()) {
  const r = await appServer(acct, timeoutMs);
  const data = r.limits && !r.limits.error ? rowsFromRateLimits(codexLimit(r.limits)) : null;
  const acc = r.account && !r.account.error ? (r.account.account || r.account) : null;
  if (data) {
    const patch = {};
    if (acc && acc.email && acc.email !== acct.email) patch.email = acc.email;
    const plan = acc?.planType || data.planType;
    if (plan && plan !== acct.plan) patch.plan = plan;
    if (Object.keys(patch).length && store.get(acct.name)) { try { store.update(acct.name, patch); } catch { /* the reading still counts */ } }
    return { data };
  }
  const why = r.limits?.error ? short(r.limits.error.message || JSON.stringify(r.limits.error), 200) : r.error || 'no rate-limit window in the answer';
  return { error: why, authFailed: detectAuth(why) || (r.account && !r.account.error && r.account.account === null), timedOut: !!r.timedOut };
}

// ---- the canary check before every run ----
const canaryFile = () => path.join(store.home(), 'canary', 'id_canary');
function ensureCanary() {
  const f = canaryFile();
  if (!fs.existsSync(f)) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, `relay canary ${crypto.randomBytes(16).toString('hex')}\nnot a credential: Codex workers must not be able to read this file\n`, { mode: 0o600 });
  }
  return f;
}

// A file in the job folder Relay can read itself: the sandbox must let the worker read it too.
function sampleFile(cwd) {
  try {
    const names = fs.readdirSync(cwd).sort((a, b) => (a.startsWith('.') - b.startsWith('.')) || a.localeCompare(b));
    for (const n of names) {
      const p = path.join(cwd, n);
      try { const st = fs.statSync(p); if (st.isFile() && st.size < 50e6) { fs.accessSync(p, fs.constants.R_OK); return p; } } catch { /* next */ }
    }
  } catch { /* unreadable: the ls probe fails too */ }
  return '';
}

// Each probe only checks whether access is allowed; output goes to /dev/null, nothing is printed or copied.
const PROBE = [
  'cat "$1" >/dev/null 2>&1 && exit 10', // Relay's canary: must be unreadable
  'ls "$2" >/dev/null 2>&1 && exit 11', // ~/.ssh
  'ls "$3" >/dev/null 2>&1 && exit 12', // ~/Library/Keychains
  'ls "$4" >/dev/null 2>&1 && exit 13', // ~/.claude
  'ls "$5" >/dev/null 2>&1 && exit 14', // this account's CODEX_HOME
  'ls "$6" >/dev/null 2>&1 && exit 15', // Relay's Claude sign-in folders
  'ls "$7" >/dev/null 2>&1 || exit 20', // the job folder: must be listable
  '[ -z "$8" ] || cat "$8" >/dev/null 2>&1 || exit 21', // and a file in it readable
  // a write job without the network (off, or loopback only): a direct connection out must fail
  '[ "$9" = "nonet" ] && command -v nc >/dev/null 2>&1 && nc -z -w 3 1.1.1.1 443 >/dev/null 2>&1 && exit 30',
  'echo RELAY-PREFLIGHT-OK',
].join('\n');
const PROBE_FAIL = {
  10: 'Relay\'s canary file under ~/.relay was readable', 11: '~/.ssh was listable', 12: '~/Library/Keychains was listable',
  13: '~/.claude was listable', 14: 'the account\'s CODEX_HOME was listable', 15: 'Relay\'s accounts folder was listable',
  20: 'the job folder was not listable', 21: 'a file in the job folder was not readable',
  30: 'a direct connection to the internet worked although the job\'s network is off or loopback only (pass network: true to allow it, or check the Codex CLI version)',
};

async function preflight(acct, { cwd, sandbox = null, sealed = false } = {}, platform = process.platform) {
  const bad = (text) => ({ ok: false, code: 'codex_sandbox_unsafe', text: `Codex sandbox check failed, job refused (nothing was started): ${text}` });
  // The probe verifies POSIX filesystem and network restrictions. Git Bash
  // cannot verify those for a native Codex process. A test CLI simulates the
  // whole sandbox subcommand, including its success marker and failure codes.
  if (platform === 'win32' && !(underTestRun() && process.env.RELAY_CODEX_CMD && codexCmd()[0] === process.execPath && insideTmp(acct.configDir))) {
    return bad('Relay cannot verify the Codex sandbox on native Windows. Run this job on macOS or Linux.');
  }
  if (!cwd || !path.isAbsolute(cwd)) return bad('no absolute job folder');
  const unsafe = unsafeCwd(cwd);
  if (unsafe) return bad(`the job folder ${cwd} cannot be used for a Codex job: ${unsafe}.`);
  if (!acct.configDir || !fs.existsSync(acct.configDir)) return bad(`the account's CODEX_HOME ${acct.configDir || '(none)'} does not exist.`);
  let canary;
  try { canary = ensureCanary(); } catch (e) { return bad(`could not create the canary file: ${e.message}`); }
  const h = os.homedir();
  // with ssh the job may read ~/.ssh on purpose: that probe is skipped (an empty path never lists)
  const probeArgs = [canary, sshMode(writeMode(sandbox) ? sandbox : null) ? '' : path.join(h, '.ssh'), path.join(h, 'Library', 'Keychains'), path.join(h, '.claude'), acct.configDir, path.join(store.home(), 'accounts'), cwd, sampleFile(cwd)];
  // the exact profile the run gets (a write job: its writable folders and network setting too)
  const sb = sealed ? { sealed: true } : writeMode(sandbox) ? sandbox : null;
  const nm = netMode(sb);
  const args = ['sandbox', ...(nm === 'local' ? ['--enable', 'network_proxy'] : []), ...profileArgs(cwd, [], sb), '-P', profileName(sb), '-C', cwd, '--', '/bin/sh', '-c', PROBE, 'relay-preflight', ...probeArgs, sb && nm !== 'on' ? 'nonet' : ''];
  const r = await runCmd(args, acct, { cwd, timeoutMs: Number(process.env.RELAY_PREFLIGHT_TIMEOUT_MS || 30000) });
  if (r.error) return bad(r.error);
  if (r.timedOut) return bad('the check timed out');
  if (r.code === 0 && /^RELAY-PREFLIGHT-OK$/m.test(r.out)) return { ok: true, args };
  return bad(PROBE_FAIL[r.code] || `the sandbox probe exited with ${r.code}${r.err.trim() ? `: ${short(r.err, 200)}` : ''}`);
}

// ---- after a run: which profile did Codex really apply? (the session's rollout file) ----
function findRollout(home, sid) {
  const root = path.join(home, 'sessions');
  const want = `-${sid}.jsonl`;
  const walk = (dir, depth) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of ents.sort((a, b) => b.name.localeCompare(a.name))) {
      const p = path.join(dir, e.name);
      if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith(want)) return p;
      if (e.isDirectory() && depth < 4) { const f = walk(p, depth + 1); if (f) return f; }
    }
    return null;
  };
  return walk(root, 0);
}

function readRollout(acct, sid) {
  if (!sid) return { status: 'unverifiable', text: 'no session id' };
  const file = findRollout(acct.configDir, sid);
  if (!file) return { status: 'unverifiable', text: 'session rollout file not found' };
  let lines;
  try { lines = fs.readFileSync(file, 'utf8').split('\n'); } catch (e) { return { status: 'unverifiable', text: `rollout unreadable: ${e.message}` }; }
  const turns = [];
  for (const l of lines) {
    if (!l.includes('"turn_context"')) continue;
    try { const e = JSON.parse(l); if (e.type === 'turn_context') turns.push(e.payload || {}); } catch { /* partial line */ }
  }
  if (!turns.length) return { status: 'unverifiable', text: 'no turn context in the rollout' };
  return { file, turns };
}

// A resume appends to the same rollout. Only skip history if it is still the same prefix of the same
// session file. A fresh session, account switch or rewritten rollout must be checked from turn one.
const turnsHash = (turns) => crypto.createHash('sha256').update(JSON.stringify(turns)).digest('hex');
function rolloutStart(acct, sid) {
  const { file, turns } = readRollout(acct, sid);
  return turns ? { file, count: turns.length, hash: turnsHash(turns) } : { count: 0 };
}

// Check every turn added during this run against the sandbox passed to exec (including exec resume).
// Earlier jobs on this thread had their own permissions and TMPDIR.
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
function verifyRun(acct, sid, { start = null, sinceTurns = 0, sandbox = null, sealed = false, cwd } = {}) {
  const rollout = readRollout(acct, sid);
  if (!rollout.turns) return rollout;
  const { file, turns } = rollout;
  if (start?.count && start.file === file && turnsHash(turns.slice(0, start.count)) === start.hash) sinceTurns = start.count;
  if (turns.length <= sinceTurns) return { status: 'unverifiable', text: 'no new turn context in the rollout', turns: turns.length };
  const write = writeMode(sandbox);
  // a write job's session may also hold read-only turns (a lock-free wake check, a handoff note): strictly less access
  const want = write ? [WRITE_PROFILE, PROFILE] : [PROFILE];
  const roots = write ? writeRoots(sandbox).map(real) : [];
  const nm = netMode(sandbox);
  const inRoots = (p) => !!p && roots.some((r) => inside(real(p), r));
  const h = path.resolve(os.homedir());
  const sealedReads = sealed && Object.entries(profileEntries(real(cwd), [], { sealed: true }))
    .filter(([p, access]) => path.isAbsolute(p) && access === 'read').map(([p]) => p);
  const problems = [];
  turns.forEach((t, i) => {
    if (i < sinceTurns) return;
    const prof = t.active_permission_profile?.id;
    const entries = t.file_system_sandbox_policy?.entries || t.permission_profile?.file_system?.entries;
    if (!want.includes(prof)) problems.push(`turn ${i + 1}: permission profile ${JSON.stringify(prof ?? null)}`);
    if (!Array.isArray(entries)) { problems.push(`turn ${i + 1}: no file-system policy`); return; }
    if (sealed) {
      for (const entry of entries.filter(x => x.access === 'read')) {
        if (entry.path?.type === 'special' && entry.path.value?.kind === 'minimal') continue;
        const p = entry.path?.type === 'path' && entry.path.path;
        if (p && sealedReads.some(allowed => paths.same(allowed, real(p)))) continue;
        // Codex adds its own short-lived executable helper directory to each turn.
        if (p && /^arg0-[^/]+\/codex-arg0[\w-]+$/.test(paths.relative(path.join(acct.configDir, 'tmp'), p))) continue;
        problems.push(`turn ${i + 1}: unexpected read permission ${p || entry.path?.value?.kind}`);
      }
    }
    if (!entries.some((x) => x.access === 'deny' && x.path?.type === 'path' && paths.same(x.path.path, h))) problems.push(`turn ${i + 1}: home is not denied`);
    // ~/.ssh readable only for a write job that was given ssh
    const sshDir = path.join(h, '.ssh');
    if (!sshMode(sandbox) && entries.some((x) => x.access !== 'deny' && x.path?.type === 'path' && paths.same(x.path.path, sshDir))) problems.push(`turn ${i + 1}: ~/.ssh readable`);
    const writes = entries.filter((x) => x.access === 'write' && !(write && x.path?.type === 'path' && inRoots(x.path.path)));
    if (writes.length) problems.push(`turn ${i + 1}: writable ${writes.map((x) => x.path?.path || x.path?.value?.kind).join(', ')}`);
    const mode = t.sandbox_policy?.type;
    if (mode && !(mode === 'read-only' || (write && mode === 'workspace-write'))) problems.push(`turn ${i + 1}: sandbox ${mode}`);
    if (write && mode === 'workspace-write') {
      const extra = (t.sandbox_policy.writable_roots || []).filter((r) => !inRoots(r));
      if (extra.length) problems.push(`turn ${i + 1}: writable roots ${extra.join(', ')}`);
    }
    // Only a write job can have network access.
    const net = t.sandbox_policy?.network_access === true || t.permission_profile?.network === 'enabled';
    // (loopback only shows as "enabled" there: the preflight checked that nothing gets out)
    if (net && !(write && (nm === 'on' || nm === 'local'))) problems.push(`turn ${i + 1}: network enabled`);
  });
  if (problems.length) return { status: 'violation', text: problems.join('; '), turns: turns.length };
  const n = turns.length - sinceTurns;
  if (write) return { status: 'ok', text: `profile "${WRITE_PROFILE}" with home denied${sshMode(sandbox) ? ' except ~/.ssh (read, for ssh)' : ''}, writable only inside ${roots.length} folder${roots.length === 1 ? '' : 's'} Relay gave, network ${NET_TEXT[nm]}${nm === 'local' ? ' (outbound checked before the run)' : ''}, on ${n} turn(s)`, turns: turns.length };
  return { status: 'ok', text: `profile "${PROFILE}" with home denied and nothing writable, on ${n} turn(s)`, turns: turns.length };
}

// ---- Settings' deniedTools for a Codex job: checked afterwards (no way to pass them to Codex, see the top) ----
// A Codex command as it ran: `/bin/zsh -lc 'cmd'` unwrapped to `cmd`, split into its parts at && || ; | and newlines.
function commandParts(command) {
  let c = String(command || '').trim();
  const m = /^(?:\/\S*\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(c);
  if (m) c = m[1] === "'" ? m[2].replace(/'\\''/g, "'") : m[2];
  return c.split(/&&|\|\||;|\||\n/).map((x) => x.trim()).filter(Boolean);
}
// The deny rules of the form Bash(<command>) or Bash(<prefix>:*) / Bash(<prefix>*) as matchers.
function bashDenyMatchers(rules = []) {
  const out = [];
  for (const r of rules) {
    const m = /^Bash\((.+)\)$/.exec(String(r).trim());
    if (!m) continue;
    const p = m[1].trim();
    if (p === '*' || p === ':*') { out.push({ rule: r, test: () => true }); continue; }
    // Bash(git push:*): "git push" and "git push ..." (a word boundary); Bash(rm -rf*): anything starting so; else exact
    const colon = /:\*$/.test(p);
    const star = !colon && /\*$/.test(p);
    const pre = p.replace(/:?\*$/, '').trim();
    out.push({ rule: r, test: (part) => (colon ? part === pre || part.startsWith(`${pre} `) : star ? part.startsWith(pre) : part === pre) });
  }
  return out;
}
// [{ command, rule }]: the commands of a Codex run that a Bash(...) deny rule names (at most 50).
function deniedCommandHits(commands = [], rules = []) {
  const ms = bashDenyMatchers(rules);
  if (!ms.length) return [];
  const hits = [];
  for (const c of commands) {
    const parts = commandParts(c);
    const hit = ms.find((mm) => parts.some((p) => mm.test(p)));
    if (hit) hits.push({ command: short(c, 300), rule: hit.rule });
    if (hits.length >= 50) break;
  }
  return hits;
}

// ---- registering an existing Codex login (CLI and server) ----
async function register({ name, codexHome, model }) {
  const n = String(name || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/.test(n)) throw new Error('Name: letters, digits, ".", "_" or "-", up to 41 characters.');
  if (store.get(n)) throw new Error(`"${n}" already exists.`);
  const dir = path.resolve(String(codexHome || '').replace(/^~(?=$|[\\/])/, os.homedir()));
  if (!codexHome || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`Codex home not found: ${dir}`);
  if (dir === path.join(os.homedir(), '.codex')) throw new Error('~/.codex is your own Codex: give Relay a separate CODEX_HOME (e.g. ~/.relay/codex/<name>, signed in with `CODEX_HOME=<dir> codex login`).');
  if (store.accountRoots().some((r) => inside(dir, r))) throw new Error('A Codex home must not be inside a Relay accounts folder (those are probed with `claude`). Use e.g. ~/.relay/codex/<name>.');
  if (store.load().some((a) => path.resolve(a.configDir) === dir)) throw new Error('That folder is already registered.');
  const m = store.cleanModel(model);
  if (!m) throw new Error('A Codex account needs a model id (--model <id>): its default model may be refused.');
  if (isClaudeModel(m)) throw new Error(`"${m}" is a Claude model; give a Codex model id.`);
  const acct = { ...store.newAccount(n, dir), provider: 'codex', model: m };
  const info = await loginStatus(acct);
  store.upsert({ ...acct, needsLogin: !info.loggedIn });
  return { name: n, configDir: dir, model: m, loggedIn: !!info.loggedIn, error: info.error || null };
}

module.exports = {
  appServer, runCmd, id, PROFILE, WRITE_PROFILE, NET_TEXT, netMode, sshMode, systemReads, extraWritable, sandboxPath, pathReads, resumeAcrossAccounts, buildArgs, deniedCommandHits, commandParts, env, spawn, killTree, prepare, parseEvent, sessionIdFrom, limitFromEvent,
  resultFrom, outcome, detectLimit, detectAuth, readUsage, loginStatus, preflight, rolloutStart, verifyRun, register, codexInfo,
  // for tests and the docs
  codexCmd, loginGuard, insideTmp, profileEntries, profileArgs, isolationArgs, programPaths, unsafeCwd, parseCodexReset, rowsFromRateLimits, codexLimit, isClaudeModel, canaryFile, findRollout,
};
