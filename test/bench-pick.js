'use strict';
// Benchmark (not part of `npm test`): how long the cross-process pick lock is held, and how long waiting jobs wait
// for it, with many job records and many jobs waiting for a worker at once.
//
//   node test/bench-pick.js [--src <relay src dir>] [--records 900] [--waiters 15] [--seconds 60] [--stress 0]
//
// --stress N: N busy-loop processes run during the measurement (after the fixture is built), standing for a computer
// that is busy with other work; they are stopped when the benchmark ends, however it ends (and after a watchdog
// limit of 3 x --seconds + 60 s).
// It builds a throwaway Relay home: --records job records (40 of them parked; most about 40 KB, ten of 1 MB), three
// worker accounts that are all full (one running job each, max one job per worker), then starts --waiters processes
// that each wait for a worker the way a queued job does: pick, BUSY, sleep 2 to 2.5 s, pick again. Every pick's lock
// wait and hold time is measured (fslock.withFileLock is wrapped before the engine loads it). --src picks the code
// to measure, so an older checkout can be compared with this one.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const SRC = path.resolve(arg('src', path.join(__dirname, '..', 'src')));

if (process.argv[2] === '--waiter') {
  // a waiting job: [--waiter, src, seconds]
  const src = process.argv[3];
  const until = Date.now() + Number(process.argv[4]) * 1000;
  const fslock = require(`${src}/core/fslock`);
  const real = fslock.withFileLock;
  let last = null;
  fslock.withFileLock = (p, fn, opts) => {
    if (!p.endsWith(`${path.sep}pick`)) return real(p, fn, opts);
    const t0 = Date.now();
    let t1 = 0;
    try {
      return real(p, () => { t1 = Date.now(); try { return fn(); } finally { last = { waitMs: t1 - t0, holdMs: Date.now() - t1 }; } }, opts);
    } catch (e) {
      if (!t1) last = { waitMs: Date.now() - t0, holdMs: 0, timeout: e.code === 'ELOCKTIMEOUT' };
      throw e;
    }
  };
  const { Engine } = require(`${src}/core/engine`);
  const e = new Engine();
  e.filter = () => true;
  e.maxPerAccount = 1;
  const picks = [];
  // the code's own wait for a worker: _pickPatient (retries a busy lock) where it exists, else one _pick (a lock
  // timeout fails the job there)
  const patient = typeof e._pickPatient === 'function';
  let failures = 0;
  (async () => {
    while (Date.now() < until) {
      last = null;
      const n = picks.length;
      if (patient) {
        const before = (e.pickLock && e.pickLock.timeouts) || 0;
        await e._pickPatient(null);
        const retried = ((e.pickLock && e.pickLock.timeouts) || 0) - before;
        for (let i = 0; i < retried; i++) picks.push({ waitMs: 0, holdMs: 0, timeout: true, retried: true, first: n === 0 });
      } else {
        try { e._pick(null); } catch (err) { if (err.code !== 'ELOCKTIMEOUT') throw err; failures++; }
      }
      if (last) picks.push({ ...last, first: n === 0 });
      await new Promise((r) => setTimeout(r, 2000 + Math.random() * 500));
    }
    e._dropTicket();
    process.stdout.write(JSON.stringify({ picks, failures }));
  })().catch((err) => { process.stderr.write(String(err.stack || err)); process.exit(1); });
  return;
}

function fixture(records) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-bench-pick-')));
  const home = path.join(root, 'home');
  const jobsDir = path.join(home, 'jobs');
  const runsDir = path.join(home, 'runs');
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  const names = ['w1', 'w2', 'w3'];
  const accounts = names.map((n) => ({ name: n, email: `${n}@example.com`, configDir: path.join(home, 'accounts', n), provider: 'claude', blockedUntil: 0 }));
  fs.writeFileSync(path.join(home, 'accounts.json'), JSON.stringify(accounts, null, 2));
  const pad = (n) => 'x'.repeat(n);
  const now = Date.now();
  for (let i = 0; i < records; i++) {
    const id = `bench-${String(i).padStart(4, '0')}`;
    const parked = i % Math.max(1, Math.floor(records / 40)) === 0;
    const big = i % Math.max(1, Math.floor(records / 10)) === 1;
    const rec = {
      id, state: parked ? 'parked' : 'done', title: `job ${i}`, project: 'demo', cwd: '/tmp/demo', account: names[i % 3],
      createdAt: now - i * 60000, finishedAt: parked ? undefined : now - i * 60000 + 30000, wakeAt: parked ? now + 3600e3 : undefined,
      request: { task: pad(1500) }, report: pad(big ? 1000000 : 30000), checks: [{ name: 'tests', tail: pad(big ? 0 : 8000) }],
    };
    fs.writeFileSync(path.join(jobsDir, `${id}.json`), JSON.stringify(rec, null, 2));
  }
  // every worker runs one job (this process is the runs' owner): all full, every pick answers BUSY
  for (const n of names) fs.writeFileSync(path.join(runsDir, `run-${n}.json`), JSON.stringify({ id: `run-${n}`, pid: process.pid, account: n, status: 'running', updatedAt: now }));
  return { root, home, runsDir };
}

async function main() {
  const records = Number(arg('records', 900));
  const waiters = Number(arg('waiters', 15));
  const seconds = Number(arg('seconds', 60));
  const stress = Number(arg('stress', 0));
  const { root, home, runsDir } = fixture(records);
  const spinners = [];
  const stopSpinners = () => { for (const k of spinners) { try { k.kill('SIGKILL'); } catch { /* gone */ } } };
  process.on('exit', stopSpinners);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { stopSpinners(); process.exit(1); });
  for (let i = 0; i < stress; i++) spinners.push(spawn(process.execPath, ['-e', 'for (;;) {}'], { stdio: 'ignore' }));
  setTimeout(() => { console.error('watchdog: stopped'); fs.rmSync(root, { recursive: true, force: true }); process.exit(2); }, (3 * seconds + 60) * 1000).unref();
  const env = { ...process.env, RELAY_HOME: home, RELAY_HUB: path.join(root, 'hub') };
  fs.mkdirSync(env.RELAY_HUB, { recursive: true });
  // keep the running runs fresh (listRuns drops a run file not updated for 10 s whose owner is... alive: kept anyway)
  const beat = setInterval(() => { for (const n of fs.readdirSync(runsDir)) { const f = path.join(runsDir, n); try { const r = JSON.parse(fs.readFileSync(f, 'utf8')); r.updatedAt = Date.now(); fs.writeFileSync(f, JSON.stringify(r)); } catch { /* */ } } }, 3000);
  const kids = [];
  for (let i = 0; i < waiters; i++) {
    kids.push(new Promise((resolve, reject) => {
      const c = spawn(process.execPath, [__filename, '--waiter', SRC, String(seconds)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      c.stdout.on('data', (d) => { out += d; });
      c.stderr.on('data', (d) => { err += d; });
      c.on('close', (code) => (code === 0 ? resolve(JSON.parse(out || '{"picks":[],"failures":0}')) : reject(new Error(err || `waiter exit ${code}`))));
    }));
  }
  const results = await Promise.all(kids);
  const all = results.flatMap((r) => r.picks);
  const failures = results.reduce((n, r) => n + r.failures, 0);
  const load = os.loadavg()[0].toFixed(1);
  stopSpinners();
  clearInterval(beat);
  fs.rmSync(root, { recursive: true, force: true });
  const done = all.filter((p) => !p.timeout);
  const q = (xs, f) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(f * s.length))] : 0; };
  const holds = done.map((p) => p.holdMs);
  const steady = done.filter((p) => !p.first).map((p) => p.holdMs);
  const waits = all.filter((p) => !p.retried).map((p) => p.waitMs);
  const r = {
    src: SRC, records, waiters, seconds, stress, load,
    picks: done.length, lockTimeouts: all.length - done.length, jobsFailed: failures,
    holdMs: { median: q(holds, 0.5), p95: q(holds, 0.95), max: Math.max(0, ...holds) },
    holdMsAfterFirst: { median: q(steady, 0.5), p95: q(steady, 0.95), max: Math.max(0, ...steady) },
    waitMs: { median: q(waits, 0.5), p95: q(waits, 0.95), max: Math.max(0, ...waits) },
  };
  console.log(JSON.stringify(r));
}
main().catch((e) => { console.error(e); process.exit(1); });
