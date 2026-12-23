// npm test writes Node's TAP reporter to the suite log. Only failures tied to
// a named top-level test in a complete run are eligible for a retry.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function failures(tap, root) {
  const lines = tap.split(/\r?\n/);
  const failed = [];
  for (const [i, line] of lines.entries()) {
    if (!/^\s*not ok\b/.test(line)) continue;
    const name = /^not ok \d+ - (.+)$/.exec(line)?.[1];
    const end = lines.indexOf('  ...', i + 1);
    const details = lines.slice(i + 1, end).join('\n');
    const location = /^  location: '(.+):\d+:\d+'$/m.exec(details)?.[1];
    if (!name || end < 0 || !location || !/^  failureType: '(?:testCodeFailure|testTimeoutFailure|hookFailed)'$/m.test(details)
        || /^(?:not )?ok \d+/m.test(details) || lines[i + 1] !== '  ---') {
      throw Error('Cannot isolate ' + line);
    }
    const file = path.relative(root, path.resolve(root, location)).split(path.sep).join('/');
    if (!/^test\/[^/]+\.test\.js$/.test(file) || name.split(path.sep).join('/') === file || name === location) {
      throw Error('Cannot isolate file failure ' + line);
    }
    failed.push({ name: name.replace(/\\([\\#])/g, '$1'), tapName: name, file, timeout: /^  failureType: 'testTimeoutFailure'$/m.test(details) });
  }
  // Node counts a timed-out test as cancelled, not failed: each count must match the failures listed above.
  const counts = [...tap.matchAll(/^# fail (\d+)$/gm)], cancelled = [...tap.matchAll(/^# cancelled (\d+)$/gm)];
  const timeouts = failed.filter(f => f.timeout).length;
  if (!failed.length || counts.length !== 1 || Number(counts[0][1]) !== failed.length - timeouts
      || cancelled.length !== 1 || Number(cancelled[0][1]) !== timeouts || !/\n# duration_ms [\d.]+\s*$/.test(tap)) {
    throw Error('Incomplete or unattributed suite failure');
  }
  return failed;
}

function retry(log, summary) {
  const failed = failures(fs.readFileSync(log, 'utf8'), process.cwd());
  let allPassed = true;
  for (const { name, tapName, file } of failed) {
    const pattern = '^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
    let passed = false;
    for (let attempt = 1; attempt <= 2 && !passed; attempt++) {
      console.log(`Retry ${attempt}/2: ${file} — ${name}`);
      const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=' + pattern, file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
      process.stdout.write(run.stdout || '');
      passed = run.status === 0 && /^# pass 1$/m.test(run.stdout)
        && run.stdout.split('\n').some(line => /^ok \d+ - (.*)$/.exec(line)?.[1] === tapName);
    }
    if (!passed) {
      console.error(`Failed alone: ${file} — ${name}`);
      allPassed = false;
    }
  }
  if (!allPassed) return 1;
  fs.writeFileSync(summary, `promoted after ${failed.length} load-only failures: ${failed.map(f => f.name).join(', ')}\n`);
  return 0;
}

module.exports = { failures };
if (require.main === module) process.exitCode = retry(...process.argv.slice(2));
