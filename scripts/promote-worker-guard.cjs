// Inherited only by this promotion's Node children. A detached worker can
// outlive its test. Have it exit when the promotion removes its run directory.
const fs = require('node:fs');
const path = require('node:path');
const { RELAY_PROMOTE_DEV: dev, RELAY_PROMOTE_RUN: run } = process.env;
const entry = path.resolve(process.argv[1] || '');
// Only scripts that live in the dev worktree: a live-tree runner is never touched, whatever its working folder.
if (dev && run && ['tool-call.js', 'job-runner.js'].includes(path.basename(entry)) && entry.startsWith(dev + path.sep)) {
  const check = () => {
    if (fs.existsSync(run)) return;
    if (process.platform === 'win32') process.exit(1); // no observable SIGKILL on Windows
    process.kill(process.pid, 'SIGKILL');
  };
  check();
  setInterval(check, 250).unref();
}
