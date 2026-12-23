'use strict';
// Tests that create parked job records can start real job runners: viewing a parked job whose runner is missing
// (jobs.view, relay_status, a tool call) revives it, and a revived runner is detached and sleeps until the wake time.
// killRunners(home) stops every runner recorded in that Relay home's job records, so none outlives the test run.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function isRunnerOf(pid, id) {
  if (pid === process.pid || pid === process.ppid) return false;
  if (process.platform === 'win32') return require('../../src/core/shell').windowsRunner(pid, id);
  try {
    const cmd = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return cmd.includes('job-runner') && cmd.includes(id);
  } catch { return false; }
}

function killRunners(home) {
  const dir = path.join(home, 'jobs');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return 0; }
  let n = 0;
  for (const name of names) {
    let rec = null;
    try { rec = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    if (!rec || !rec.pid || ['done', 'failed', 'cancelled'].includes(rec.state) || !isRunnerOf(rec.pid, rec.id)) continue;
    try { process.kill(rec.pid, 'SIGKILL'); n++; } catch { /* gone */ }
  }
  return n;
}

module.exports = { killRunners };
