'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

// Project commands, placeholder quoting and probe refusals all use POSIX
// shell syntax. Git for Windows normally puts only Git\cmd on PATH.
// Never reinterpret these commands with cmd.exe or the WSL bash launcher.
function shellPath(platform = process.platform, env = process.env, exists = fs.existsSync) {
  if (platform !== 'win32') return '/bin/sh';
  const { join, isAbsolute } = path.win32;
  const dirs = (env.PATH || '').split(';').filter(isAbsolute);
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs')];
  const candidates = [
    env.CLAUDE_CODE_GIT_BASH_PATH,
    ...roots.filter(Boolean).map(d => join(d, 'Git', 'bin', 'bash.exe')),
    ...dirs.filter(d => exists(join(d, 'git.exe'))).map(d => join(d, '..', 'bin', 'bash.exe')),
  ];
  const bash = candidates.find(p => p && isAbsolute(p) && exists(p));
  if (!bash) throw Error('Post checks and watch probes on Windows need Git Bash. Install Git for Windows or set CLAUDE_CODE_GIT_BASH_PATH to bash.exe.');
  return bash;
}

function spawnShell(cmd, { cwd, env, sandbox } = {}) {
  const shell = shellPath();
  const args = ['-c', cmd];
  const group = process.platform !== 'win32';
  const child = spawn(sandbox ? sandbox.bin : shell, sandbox ? ['-p', sandbox.profile, shell, ...args] : args,
    { cwd, env, windowsHide: true, detached: group, stdio: ['ignore', 'pipe', 'pipe'] });
  child.relayGroup = group;
  return child;
}

const system32 = (...parts) => path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', ...parts);

// A parked record can outlive its process and Windows can reuse the pid.
// Only pay for the identity check immediately before terminating a runner.
function windowsRunner(pid, id, query = execFileSync) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || pid === process.ppid || !id) return false;
  try {
    const command = '(Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '").CommandLine';
    const cmd = query(system32('WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', command],
      { timeout: 5000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const match = /(?:[\\/\s]|^)job-runner\.js"?\s+"?([a-z0-9-]+)"?\s*$/i.exec(cmd);
    return match?.[1] === id;
  } catch { return false; }
}

// Negative pids only address a group on POSIX. Killing the shell alone
// can leave its children running with the output pipes still open.
function killTree(child, signal = 'SIGTERM') {
  if (!child?.pid) return;
  if (child.exitCode !== null || child.signalCode) {
    // The shell is gone, but a background child can still hold the output pipes
    // and keep a timed-out command open. Its group can still be killed. Windows
    // has no link left to that child, so only stop waiting for its output.
    if (signal !== 'SIGKILL') return;
    if (process.platform === 'win32') { child.stdout?.destroy(); child.stderr?.destroy(); }
    else if (child.relayGroup) { try { process.kill(-child.pid, signal); } catch { /* the group is empty */ } }
    return;
  }
  const direct = () => { try { child.kill(signal); } catch { /* already gone */ } };
  if (process.platform === 'win32') {
    const taskkill = system32('taskkill.exe');
    try {
      const killer = spawn(taskkill, ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', direct);
      killer.on('exit', code => { if (code) direct(); });
    } catch { direct(); }
  } else if (child.relayGroup) {
    try { process.kill(-child.pid, signal); } catch { direct(); }
  } else direct();
}

// Neither Claude nor a parked job may run an unrestricted shell around a
// Windows file deny rule. This includes a watch command supplied by the worker.
const filesOnly = ({ isolated, hidePaths } = {}, windows = process.platform === 'win32') =>
  windows && !!(isolated || hidePaths?.length);

// A POSIX hook must never fall through to PowerShell on Windows. Claude
// blocks tool use if the requested shell or a guard cannot be started.
const bashHook = command => ({ type: 'command', command,
  ...(process.platform === 'win32' ? { shell: 'bash', onFailure: 'block' } : {}) });

module.exports = { windowsRunner, filesOnly, bashHook, shellPath, spawnShell, killTree };
