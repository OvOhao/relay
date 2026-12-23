'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const call = path.join(__dirname, '../src/tool-call.js');
const wait = JSON.stringify({ name: 'relay_wait', args: { job_ids: ['test-job'], timeout_sec: 30 } }) + '\n';

function start(t, script) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-epipe-'));
  t.after(() => fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10 }));
  const child = spawn(process.execPath, script ? ['-e', script, call] : [call], {
    env: { ...process.env, RELAY_HOME: home, RELAY_TAKEOVER: '1', RELAY_TEST: '1' },
    timeout: 3000, killSignal: 'SIGKILL', // a spinning child must not outlive the test
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  async function output() {
    const [code, signal] = await closed;
    assert.equal(signal, null, `tool-call failed to exit cleanly (${signal}): ${stderr}`);
    assert.equal(code, 0, stderr);
    return stdout;
  }
  function queueJob(title) {
    fs.mkdirSync(path.join(home, 'jobs'));
    fs.writeFileSync(path.join(home, 'jobs/test-job.json'), JSON.stringify({ id: 'test-job', state: 'queued', title }));
  }
  return { child, output, queueJob };
}

test('relay_help returns a JSON result and exits with stdin still open', async t => {
  const { child, output } = start(t);
  child.stdin.write('{"name":"relay_help"}\n');
  const { result } = JSON.parse(await output());
  assert.match(result.text, /relay_wait/);
});

test('relay_wait exits promptly when the parent closes all three pipes', async t => {
  const { child, output, queueJob } = start(t);
  queueJob('waiting');
  child.stdout.once('data', () => {
    // Close the readers after progress, before EOF makes the tool write its result.
    child.stdout.destroy();
    child.stderr.destroy();
    child.stdin.end();
  });
  child.stdin.write(wait);
  assert.match(JSON.parse(await output()).progress, /test-job/);
});

test('a broken progress pipe aborts relay_wait even with stdin open', async t => {
  const { child, output, queueJob } = start(t);
  queueJob('waiting');
  child.stdout.destroy();
  child.stdin.write(wait);
  await output();
});

test('an uncaught exception with broken stderr does not trigger another exception', async t => {
  const { child, output } = start(t, `
    require(process.argv[1]);
    let exceptions = 0;
    process.on('uncaughtExceptionMonitor', () => {
      if (++exceptions > 1) process.exit(2);
    });
    process.stdin.once('data', () => {
      setImmediate(() => process.stdout.write(String(exceptions) + '\\n'));
      throw new Error('test exception');
    });
  `);
  child.stderr.destroy();
  // Trigger the exception after stderr closes, then finish the request once the event loop advances.
  child.stdout.once('data', () => child.stdin.end('\n'));
  child.stdin.write('{"name":"relay_help"}');
  const [count, reply] = (await output()).split('\n');
  assert.equal(count, '1');
  assert.match(JSON.parse(reply).result.text, /relay_wait/);
});

test('cancel with a live stdout flushes the complete large result', async t => {
  const { child, output, queueJob } = start(t);
  const title = 'x'.repeat(1024 * 1024) + 'end-of-title';
  queueJob(title);
  child.stdin.write(wait + 'cancel\n');
  const [, { result }] = (await output()).trim().split('\n').map(line => JSON.parse(line));
  assert.match(result.text, /Wait cancelled/);
  assert.ok(result.text.includes(title));
});
