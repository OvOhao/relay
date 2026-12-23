'use strict';
// Runs one background job (relay_start), detached from the window that started it: `node job-runner.js <job id>`.
// It runs the job with runWorker exactly as relay_run does, writes the result into the job record
// (~/.relay/jobs/<id>.json), tells the Relay app (a system notification, when the app is running) and exits.
// It stops cleanly, like a cancelled relay_run (worker stopped, folder and run file freed, ledger says cancelled), when
// "<id>.cancel" appears next to the record, or on SIGTERM / SIGINT.
//
// Park / wake (see core/park.js): when the worker's report ends with a valid RELAY_PARK line, the job becomes
// "parked" (no worker is held), this process sleeps until wakeAt and then resumes the same session with a scheduled
// check, as often as the worker parks again (at most RELAY_MAX_WAKES, 48, times). A runner started for a job that is
// already parked (after a restart: see jobs.reviveParked) just sleeps until its wakeAt, or wakes it at once if the
// time has passed. Only one runner works on a job: a second one finds a live runner in the record and leaves.
//
// Every wake runs the code on disk at wake time, not the code this process loaded (a promotion may have happened while
// it slept): a runner that had to sleep never wakes the job itself. At wakeAt it hands the job to a fresh runner
// process (jobs.handOver: the new pid goes into the record under its lock) and exits; the fresh runner finds the wake
// time passed and wakes the job. It also hands over as soon as the code under src/ changes while it sleeps (checked
// every sleep step). A runner wakes a job itself only if it did not sleep for it and its code is still the code on
// disk, or if a fresh runner cannot be started.
//
// Watch probes (core/probe.js): while a job parked with a probe sleeps, this runner runs the probe every interval
// (a plain subprocess, no model call), keeps each result in the record (probeLog) and wakes the job early, through the
// same handover, as soon as the probe's output changes (a run started or ended, a state field or the exit code
// changed). The park's wake time is then only a fallback. Only exit 0 is a reading: a non-zero exit is a failure,
// whatever it prints. Connection failures (ssh exit 255, timeouts) retry with backoff and count only after 30 minutes;
// after FAIL_LIMIT command failures in a row the probe is blind: the project's probe takes over a worker's own command
// when there is one, else the timer (the worker's own estimate) wakes the job, the record keeps probeBlind and the
// next wake prompt tells the worker why its command failed. Every wake records why it happened (wakeLog[].why).

const fs = require('fs');
delete process.env.ELECTRON_RUN_AS_NODE; // set only so the tray app's binary runs this file as Node; workers must not inherit it
const jobs = require('./core/jobs');
const scheduler = require('./core/scheduler');
const memory = require('./core/memory');
const park = require('./core/park');
const awake = require('./core/awake');
const probe = require('./core/probe');
const loginSession = require('./core/login-session');
const { runWorker } = require('./core/workers');

const id = process.argv[2];
const BOOT_CODE = jobs.codeHash(); // the code this process runs (see the note at the top)
const log = (...a) => process.stdout.write(`[relay-job ${id}] ${new Date().toISOString()} ${a.join(' ')}\n`);
const controller = new AbortController();
const abort = (why) => { if (!controller.signal.aborted) { log('stopping:', why); controller.abort(); } };
process.on('SIGTERM', () => abort('SIGTERM'));
process.on('SIGINT', () => abort('SIGINT'));
process.on('uncaughtException', (e) => log('uncaught exception (kept running):', (e && e.stack) || e));
process.on('unhandledRejection', (e) => log('unhandled rejection (kept running):', (e && e.stack) || e));

// Sleeps until `atMs` in short steps, comparing with the wall clock each time: after the computer slept, a long timer
// would fire late by the time it slept; a step notices at once that the time has passed. false = cancelled.
// After each step `stop()` may end the sleep early. Returns 'time', 'stop' or 'cancelled'.
const STEP_MS = Number(process.env.RELAY_PARK_STEP_MS || 30000);
const pause = (ms, signal) => new Promise((resolve) => {
  const done = () => { clearTimeout(t); signal.removeEventListener('abort', done); resolve(); };
  const t = setTimeout(done, Math.max(10, ms));
  signal.addEventListener('abort', done);
});
// A step that took JUMP_MS longer than asked: the computer slept (timers do not run then) or the clock was moved. It is
// logged and kept in the record (sleepGaps), so a late wake can be told apart from a runner that was not there.
const JUMP_MS = Number(process.env.RELAY_CLOCK_JUMP_MS || 60000);
// `at` may be a function (the wake time can move while it sleeps: a probe raised or lowered it); `nextAt()` (the next
// probe) shortens a step. stop() may return a reason ('probe', 'gone', ...), returned as is; true = 'stop'.
async function sleepUntil(at, signal, stop = async () => false, onStep = () => {}, nextAt = null) {
  const target = () => (typeof at === 'function' ? at() : at);
  while (!signal.aborted && Date.now() < target()) {
    let ask = Math.max(10, Math.min(STEP_MS, target() - Date.now()));
    if (nextAt) ask = Math.max(10, Math.min(ask, nextAt() - Date.now()));
    const t0 = Date.now();
    await pause(ask, signal);
    if (!signal.aborted) { try { onStep(); } catch { /* never stops the sleep */ } }
    // timed with onStep: a stop that lands there is the same gap (stop() times its own code hash, codeChanged)
    const took = Date.now() - t0;
    if (!signal.aborted && took > ask + JUMP_MS) noteGap(t0, took - ask);
    if (!signal.aborted && Date.now() < target()) {
      const r = await stop();
      if (r) return r === true ? 'stop' : r;
    }
  }
  return signal.aborted ? 'cancelled' : 'time';
}

// ---- the watch probe while parked ----
// step() runs the probe when it is due and returns null (nothing to do), { wake: why }, { target: new wake time } or
// { gone: true } (the record is not this runner's parked job any more).
function makeProber(start) {
  let nextAt = start.probe.last ? start.probe.last.at + start.probe.intervalMs : Date.now();
  let off = false;
  const config = (() => { try { const pc = require('./core/project').loadConfig(start.cwd); return pc.config || null; } catch { return null; } })();
  const root = (config && config.root) || start.cwd;
  return {
    nextAt: () => (off ? Infinity : nextAt),
    async step() {
      if (off || Date.now() < nextAt) return null;
      const cur = jobs.read(id);
      if (!cur || cur.state !== 'parked' || cur.pid !== process.pid) return { gone: true };
      const spec = cur.probe;
      if (!spec || spec.status !== 'active') { off = true; return null; }
      const res = await probe.run(spec, { job: cur, cwd: cur.cwd, root, signal: controller.signal });
      if (controller.signal.aborted) return null;
      const at = Date.now();
      nextAt = at + spec.intervalMs;
      // a non-zero exit is a failure whatever the output (core/probe.js failureOf): a 'transient' one (the connection)
      // or a 'command' one (the command is broken or cannot run in the read-only sandbox); only exit 0 is a reading
      const fail = probe.failureOf(res);
      const sig = fail || res.failed ? null : probe.signature(res, spec);
      if (!fail && !sig) return null; // cancelled
      // a reading kept by other output readers (before a promotion) is not compared: this one is a new baseline
      const cmp = sig && spec.last && spec.last.parser === probe.PARSER ? probe.compare(spec.last.sig, sig) : null;
      // queue waits: first seen queued -> first seen running or ended (per run key; counts are no runs)
      const since = { ...(spec.queuedSince || {}) };
      const samples = [];
      if (sig) {
        for (const [k, v] of Object.entries(sig.states)) {
          if (k.startsWith('#') || k === '$') continue;
          const kind = sig.ends[k] ? 'ended' : probe.kindOf(v);
          if (kind === 'queued' && !since[k]) since[k] = at;
          else if ((kind === 'running' || kind === 'ended') && since[k]) { samples.push({ run: k, waitMs: at - since[k], job: id }); delete since[k]; }
        }
      }
      let result = null;
      let entry = null;
      const summaryIds = (c) => (c.relaySummary && Array.isArray(c.relaySummary.run_ids) ? c.relaySummary.run_ids : []);
      // The project's probe takes over from the worker's own command (once per park). The record to write, or null
      // (no project probe for it: `fbWhy` says why).
      let fbWhy = '';
      const switchToProject = (c, pr, patch, why, failInfo = null) => {
        if (pr.source !== 'worker' || !config || !config.watchProbe || pr.switchTried) { fbWhy = config && config.watchProbe ? (pr.switchTried ? 'it was already tried in this park' : 'this is the project\'s probe') : 'the project has no watch_probe'; return null; }
        pr.switchTried = true;
        const fb = probe.projectFallback({ config, runIds: pr.runIds || [], report: c.report || '', summaryRunIds: summaryIds(c) });
        if (!fb.probe) {
          fbWhy = fb.why;
          if (/needs run ids/.test(fb.why || '')) Object.assign(patch, { noRunIds: true, flagAt: { ...(c.flagAt || {}), [probe.NO_IDS_ITEM]: at } });
          return null;
        }
        const next = {
          ...fb.probe, status: 'active', since: at, intervalMs: probe.secMs(fb.probe.intervalSec), timeoutMs: fb.probe.timeoutSec * 1000,
          timerAt: pr.timerAt, last: null, first: null, failures: 0, count: pr.count, queuedSince: {}, switchedFrom: pr.cmd,
        };
        patch.probeSwitch = { at, from: pr.cmd, to: next.cmd, why, ...(failInfo ? { fail: failInfo } : {}) };
        patch.parkNote = `${c.parkNote || ''} Switched to the project's probe: ${why}.`.trim();
        patch.probeBlind = null;
        entry.decision = 'switched to the project probe';
        entry.why = why;
        result = { switched: true, note: `${why}: watching with the project's probe instead: ${next.cmd}` };
        nextAt = at; // its baseline at once
        return { ...c, ...patch, probe: next, probeLog: [...(c.probeLog || []), entry].slice(-probe.LOG_KEEP) };
      };
      const done = jobs.update(id, (c) => {
        if (c.state !== 'parked' || c.pid !== process.pid || !c.probe) return null;
        const pr = { ...c.probe, count: (c.probe.count || 0) + 1, queuedSince: since };
        const patch = {};
        entry = { at, exit: res.exit, ms: res.ms, hash: sig ? sig.hash : null, out: sig ? sig.outHash : null };
        if (fail) {
          const failInfo = { at, kind: fail.kind, exit: fail.exit, line: fail.line, reason: fail.reason, readOnly: !!fail.readOnly };
          pr.lastFailure = fail.reason;
          pr.lastFail = failInfo;
          pr.failSince = pr.failSince || at;
          entry.failed = fail.reason;
          entry.kind = fail.kind;
          entry.decision = 'failed';
          let blindWhy = '';
          if (fail.kind === 'transient') {
            // the connection, not the command: retry sooner with backoff; blind only once it lasts (awake time)
            pr.transient = (pr.transient || 0) + 1;
            pr.transientSince = pr.transientSince || at;
            const retryMs = probe.retryDelayMs(pr.transient, spec.intervalMs);
            nextAt = at + retryMs;
            entry.decision = `connection failed: retry in ${Math.max(1, Math.round(retryMs / park.minuteMs()))} min`;
            const awakeMs = at - pr.transientSince - probe.sleptSince(c.sleepGaps, pr.transientSince);
            if (pr.transient >= probe.FAIL_LIMIT && awakeMs >= probe.TRANSIENT_LIMIT_MIN * park.minuteMs()) {
              blindWhy = `the connection failed for ${Math.round(awakeMs / park.minuteMs())} min (${pr.transient} tries; last: ${fail.line || fail.reason})`;
            }
          } else {
            pr.failures = (pr.failures || 0) + 1;
            // a command that read the status before (exit 0) and now fails is a change (e.g. qstat on a job that has
            // left the queue): the job wakes, as it did when exit codes were readings
            if (pr.last && pr.last.exit === 0 && fail.exit != null && !res.failed && pr.failures === 1) {
              const why = `probe exit code 0 → ${fail.exit} (the watch command now fails: ${fail.line || fail.reason})`;
              entry.decision = 'wake';
              entry.why = why;
              pr.changes = (pr.changes || 0) + 1;
              Object.assign(patch, { wakeAt: at, wakeWhy: why, wakeTrigger: 'probe' });
              result = { wake: why };
            } else if (pr.failures >= probe.FAIL_LIMIT) {
              blindWhy = `the watch command failed ${pr.failures} times in a row (${fail.exit != null ? `exit ${fail.exit}` : fail.reason.split(':')[0]}${fail.line ? `: ${fail.line}` : ''})`;
            }
          }
          if (blindWhy && !result) {
            const switched = switchToProject(c, pr, patch, blindWhy, pr.source === 'worker' ? failInfo : null);
            if (switched) return switched;
            // no project probe to switch to: blind. The timer (the worker's own estimate, not ×3) wakes the job;
            // a command error stops the probe, a connection problem keeps retrying at the longest backoff
            const prev = c.probeBlind && c.probeBlind.cmd === pr.cmd ? c.probeBlind : null;
            const blind = { since: prev ? prev.since : pr.failSince, at: prev && prev.parkedAt === c.parkedAt ? prev.at : at, parkedAt: c.parkedAt, kind: fail.kind, reason: blindWhy.length > 200 ? `${blindWhy.slice(0, 199)}…` : blindWhy, cmd: pr.cmd, source: pr.source };
            const first = !(prev && prev.parkedAt === c.parkedAt);
            patch.probeBlind = blind;
            if (!prev) patch.flagAt = { ...(patch.flagAt || c.flagAt || {}), [probe.PROBE_BLIND_ITEM]: blind.since };
            const timerAt = Math.max(at, Math.min(c.wakeAt, pr.timerAt || c.wakeAt));
            patch.wakeAt = timerAt;
            if (fail.kind === 'command') {
              pr.status = 'failed';
              pr.stopWhy = `${pr.failures} failures in a row, last: ${fail.reason}`;
              entry.decision = 'gave up: the timer wakes the job';
            } else {
              pr.blind = true;
              entry.decision = `${entry.decision}; blind: the timer wakes the job`;
            }
            if (first) {
              patch.parkNote = `${c.parkNote || ''} Probe blind: ${blindWhy}${fbWhy ? ` (no project probe takes over: ${fbWhy})` : ''}; the timer wakes the job at ${park.localTime(timerAt)}.`.trim();
              result = { target: timerAt, note: `the watch probe is blind: ${blindWhy}; the timer wakes the job at ${new Date(timerAt).toISOString()}${fbWhy ? ` (no project probe takes over: ${fbWhy})` : ''}` };
            } else {
              result = { target: timerAt };
            }
          }
        } else {
          // a command that failed (exit non-zero) and now reads exit 0, with no reading before it in this park: that
          // exit code change is the news (e.g. `test -f done.flag` while the run is going)
          const wasFail = pr.lastFail && pr.lastFail.kind === 'command' && pr.lastFail.exit != null && !pr.last;
          const failedExit = wasFail ? pr.lastFail.exit : null;
          pr.failures = 0;
          pr.transient = 0;
          pr.transientSince = null;
          pr.failSince = null;
          pr.lastFail = null;
          pr.blind = false;
          if (c.probeBlind) patch.probeBlind = null;
          pr.last = { parser: probe.PARSER, at, exit: res.exit, sig: { exit: sig.exit, states: sig.states, ends: sig.ends }, counts: sig.counts, hash: sig.hash, out: String(res.out || '').slice(-2000) };
          if (!pr.first) pr.first = { at, hash: sig.hash, counts: sig.counts };
          if (wasFail) {
            const why = `probe exit code ${failedExit} → 0`;
            entry.decision = 'wake';
            entry.why = why;
            pr.changes = (pr.changes || 0) + 1;
            Object.assign(patch, { wakeAt: at, wakeWhy: why, wakeTrigger: 'probe' });
            result = { wake: why };
          } else if (cmp && cmp.changed) {
            entry.decision = 'wake';
            entry.why = cmp.why;
            pr.changes = (pr.changes || 0) + 1;
            Object.assign(patch, { wakeAt: at, wakeWhy: cmp.why, wakeTrigger: 'probe' });
            result = { wake: cmp.why };
          } else if (!cmp) {
            entry.decision = spec.last ? 'baseline (new output readers)' : 'baseline';
            // runs still queued at the park: the project's recent queue waits (q75, last 7 days) are the minimum
            // fallback, so a worker that estimated only the run time does not wake again and again in the queue
            const qs = sig.counts.queued > 0 && !spec.last ? probe.queueStats(c.cwd) : { n: 0 };
            if (qs.n >= probe.QUEUE_MIN_SAMPLES && qs.q75Min > 0) {
              const minAt = Math.min((c.parkedAt || at) + qs.q75Min * park.minuteMs(), (c.parkedAt || at) + probe.MAX_PARK_MIN * park.minuteMs());
              if (minAt > c.wakeAt) {
                patch.wakeAt = minAt;
                patch.parkNote = `${c.parkNote || ''} Runs are queued: the fallback was raised to the project's recent queue wait (q75 ${qs.q75Min} min over ${qs.n} runs).`.trim();
                entry.why = `runs queued: fallback raised to q75 ${qs.q75Min} min`;
                result = { target: minAt, note: entry.why };
              }
            }
          } else {
            entry.decision = 'unchanged';
          }
          // The worker's own command reads no run states (only its exit code could wake the job): after
          // SWITCH_AFTER such readings the project's probe takes over, for the park's run ids.
          if (pr.source === 'worker' && !probe.hasRunStates(sig) && !result) {
            pr.noStates = (pr.noStates || 0) + 1;
            if (pr.noStates >= probe.SWITCH_AFTER && config && config.watchProbe && !pr.switchTried) {
              const why = `${pr.noStates} readings of the worker's watch command found no run states`;
              const switched = switchToProject(c, pr, patch, why);
              if (switched) return switched;
              patch.parkNote = `${c.parkNote || ''} ${why}, and the project's probe cannot take over: ${fbWhy}.`.trim();
              result = { note: `${why}; the project's probe cannot take over: ${fbWhy}` };
            }
          }
        }
        return { ...c, ...patch, probe: pr, probeLog: [...(c.probeLog || []), entry].slice(-probe.LOG_KEEP) };
      });
      if (!done) return { gone: true };
      try { probe.recordQueueWaits(cur.cwd, samples); } catch (e) { log('could not keep the queue waits:', e.message); }
      log(`probe: exit ${res.exit}${fail ? ` FAILED (${fail.kind}: ${fail.reason})` : ''}, ${res.ms} ms, ${entry.decision}${entry.why ? `: ${entry.why}` : ''}`);
      if (result && result.note) log(result.note);
      return result;
    },
  };
}
function noteGap(from, gapMs) {
  log(`the computer slept or the clock jumped: ${Math.round(gapMs / 1000)} s passed with no timer running (from ${new Date(from).toISOString()})`);
  try { jobs.update(id, (c) => ({ ...c, sleepGaps: [...(c.sleepGaps || []), { from, gapMs, at: Date.now() }].slice(-20) })); } catch { /* only a note */ }
}

// Settings › preventSleepForWakes: from preventSleepMinutes before the wake, caffeinate for this runner (core/awake.js).
let keepAwake = null;
function keepAwakeFor(wakeAt) {
  if (keepAwake) return;
  const s = awake.settings();
  if (!s.on || wakeAt - Date.now() > s.minutes * 60000) return;
  keepAwake = awake.hold({ untilMs: wakeAt + 5 * 60000 });
  if (!keepAwake) return;
  log(`keeping the Mac awake until the wake (caffeinate ${keepAwake.args.join(' ')}, pid ${keepAwake.pid})`);
  try { jobs.update(id, (c) => ({ ...c, keepAwake: { pid: keepAwake.pid, since: keepAwake.since, until: keepAwake.untilMs, phase: 'before wake' } })); } catch { /* only a note */ }
}
function releaseAwake() {
  if (!keepAwake) return;
  keepAwake.stop();
  keepAwake = null;
}

// Has the code on disk changed since this process started? Only a change that has settled counts (the same new hash
// again a moment later), so a promotion that is still writing files is not picked up half-way.
const SETTLE_MS = Number(process.env.RELAY_CODE_SETTLE_MS || 1000);
// Each hash is timed for the clock-jump check too: it reads every source file at every step of a park, so a stop (the
// computer sleeping) can land in it rather than in sleepUntil's pause.
function timedCodeHash() {
  const t0 = Date.now();
  const h = jobs.codeHash();
  const took = Date.now() - t0;
  if (took > JUMP_MS) noteGap(t0, took);
  return h;
}
async function codeChanged() {
  const now = timedCodeHash();
  if (now === BOOT_CODE) return false;
  await pause(SETTLE_MS, controller.signal);
  return !controller.signal.aborted && timedCodeHash() === now;
}

// A runner that outlived the user's login session (core/login-session.js) leaves its parked job to the Relay app's
// reviver (every minute, from the live session; jobs.reviveOne) rather than handing it to a child of its own, which
// would inherit the dead session: the record stays parked, with this runner's pid, and this runner exits. At most
// SESSION_LEAVES times in a row (a runner started in a live session resets the count), in case whoever revives the job
// is cut off too: then it carries on as before. extra: fields to set with it (a check that could not log in re-parks).
const SESSION_LEAVES = 3;
function leaveForLiveSession(where, extra = {}) {
  if (!loginSession.gone()) return false;
  let left = false;
  try {
    jobs.update(id, (c) => {
      const count = (c.sessionLost && c.sessionLost.count) || 0;
      if (c.pid !== process.pid || count >= SESSION_LEAVES) return null;
      left = true;
      return { ...c, ...(typeof extra === 'function' ? extra(c) : extra), sessionLost: { at: Date.now(), count: count + 1, pid: process.pid, where } };
    });
  } catch { return false; }
  if (left) log(`leaving the job to a fresh runner started by the Relay app (${where}): this runner outlived the login session it was started in (no user entry for this uid: the user logged out since), so neither it nor a runner it starts can read the keychain`);
  else log(`this runner outlived its login session (${where}), but the job was already left ${SESSION_LEAVES} times in a row: carrying on here`);
  return left;
}

// Gives the parked job to a fresh runner process and says whether this one must leave now. false only when a fresh
// runner could not be started: this process then keeps the job (it wakes it itself, on its own code).
function handOver(why) {
  try {
    const { child, job } = jobs.handOver(id, process.pid);
    if (child) { log(`handing over to a fresh runner (pid ${child.pid}, code on disk now): ${why}`); return true; }
    log('not handing over: the job is', job ? `${job.state}, runner pid ${job.pid}` : 'gone', '; leaving');
    return true;
  } catch (e) {
    log('could not start a fresh runner, waking here on the code this runner loaded:', (e && e.message) || e);
    return false;
  }
}

async function notify(job, check = null, alert = null) {
  try { await jobs.notifyFinished(job, { check, alert }); } catch { /* the app is not running: nothing to tell */ }
}

// A read-only wake can move only if the other provider accepts the job's explicit effort.
// An account default stays with its account and never restricts the switch.
function otherProvider(cur, { includeLimited = false } = {}) {
  const store = require('./core/store');
  const { providerOf } = require('./core/backends');
  const mine = cur.provider || 'claude';
  const now = store.nowSec();
  const a = store.load().find((x) => store.acceptsJobs(x) && !x.needsLogin && providerOf(x) !== mine
    && store.cleanEffort(cur.request.effort, providerOf(x)) !== null && (includeLimited || store.isReady(x, now)));
  return a ? providerOf(a) : null;
}

function finish(out, extra = {}) {
  const state = out.ok ? 'done' : out.code === 'cancelled' ? 'cancelled' : 'failed';
  return jobs.update(id, (cur) => ({
    ...jobs.withMeta(cur, out), state, code: out.code, isError: jobs.isErrorResult(out), report: out.text, finishedAt: Date.now(),
    account: out.accountName || cur.account || null, model: out.model || cur.model || null, provider: out.provider || cur.provider,
    files: [...new Set([...(cur.files || []), ...(out.files || [])])], commands: out.commands || [], sessionId: out.sessionId || cur.sessionId || null,
    wakeAt: null, ...(cur.wakes || cur.history ? { history: [...(cur.history || []), { at: Date.now(), state, wake: cur.wakes || 0, account: out.accountName || null, report: out.text }] } : {}),
    ...extra,
  }));
}

// The job's final result, and its follow-up (then, core/followup.js) when it has one: the follow-up's record is written
// first and named in the same update that finishes this job (so relay_wait on this job never sees it finished without
// its follow-up), then its runner is started.
function finishChain(out, extra = {}) {
  const cur = jobs.read(id);
  let child = null;
  if (cur && cur.request && cur.request.then != null) {
    try {
      const r = jobs.prepareFollowUp({ parentId: id, req: cur.request, rec: jobs.withMeta(cur, out), out, title: cur.title || '', provider: out.provider || cur.provider || 'claude', account: out.accountName || cur.account || '' });
      if (r.id) { child = r.id; extra = { ...extra, followUp: { id: r.id, agent: r.agent, on: r.on, at: Date.now() } }; } else extra = { ...extra, followUp: { skipped: r.skipped } };
    } catch (e) {
      extra = { ...extra, followUp: { skipped: `Relay error: ${(e && e.message) || e}` } };
    }
  }
  if (cur?.request?.dialogue && !child) extra.dialogueResult = require('./core/workflows').recordTurn(cur.request.dialogue, out).result;
  const f = finish(out, extra);
  if (child) {
    const l = jobs.launchFollowUp(child);
    log(l.ok ? `follow-up job ${child} started` : `follow-up job ${child} could not be started: ${l.error}`);
  } else if (extra.followUp && extra.followUp.skipped) log('follow-up not started:', extra.followUp.skipped);
  return f;
}

// deadline_min (relay_start): at the job's deadlineAt this runner cancels it (on_deadline "cancel") or flags it
// ("flag"); either way "deadline passed" goes into the Needs-action line (jobs.flagItems). A fresh runner (a wake's
// handover, a revive) arms it again from the record.
let deadlineTimer = null;
function armDeadline(job) {
  if (!job || !job.deadlineAt || deadlineTimer) return;
  const fire = () => {
    const cur = jobs.read(id);
    if (!cur || jobs.FINISHED.has(cur.state)) return;
    if (cur.onDeadline === 'cancel') {
      jobs.update(id, (c) => (jobs.FINISHED.has(c.state) ? null : { ...c, deadlineCancelled: Date.now() }));
      abort('deadline passed (on_deadline: cancel)');
    } else {
      jobs.update(id, (c) => (jobs.FINISHED.has(c.state) || c.deadlinePassedAt ? null : { ...c, deadlinePassedAt: Date.now() }));
      log('deadline passed: flagged (the job keeps running)');
    }
  };
  deadlineTimer = setTimeout(fire, Math.max(0, job.deadlineAt - Date.now()));
  if (deadlineTimer.unref) deadlineTimer.unref();
}
const deadlineLine = (cur) => `[relay] DEADLINE PASSED: Relay cancelled this job at its deadline (${park.localTime(cur.deadlineAt)}, deadline_min ${(cur.request && cur.request.deadlineMin) || '?'}).`;

// A job with a follow-up (then) whose run never really started (core/followup.js neverRan): the pair stays queued and
// the job tries again, so its follow-up starts only after it really ran. No worker, no account, every worker busy or
// limited: until the background wait (Settings' backgroundMaxWaitMin, no limit by default) is over. Any other failure
// before the first model turn: NOT_STARTED_TRIES times in all.
const NOT_STARTED_TRIES = 3;
const CAPACITY = ['busy', 'workers_limited', 'no_workers', 'no_account'];
function retryNotStarted(cur, out) {
  if (out.errCode === 'model_access' || ['job_auth_env', 'runner_session_gone'].includes(out.code)) return null;
  if (!cur.request || cur.request.then == null || out.ok || controller.signal.aborted) return null;
  const why = require('./core/followup').neverRan(out);
  if (!why) return null;
  const tries = ((cur.notStarted && cur.notStarted.tries) || 0) + 1;
  const capacity = CAPACITY.includes(out.code) || CAPACITY.includes(out.errCode);
  const waitedSec = (Date.now() - (cur.createdAt || Date.now())) / 1000;
  if (capacity ? waitedSec >= require('./core/store').backgroundWaitSec() : tries >= NOT_STARTED_TRIES) return null;
  const retry = Date.now() + park.RETRY_MINUTES * park.minuteMs();
  const nextAt = out.code === 'workers_limited' && out.until ? Math.min(retry, Math.max(Date.now() + park.minuteMs(), out.until * 1000 + 5000)) : retry;
  return { why, tries, nextAt };
}

async function main() {
  const job = jobs.read(id);
  if (!job) { log('no such job'); return; }
  if (jobs.FINISHED.has(job.state)) { log('already', job.state); return; }
  // One runner per job: whoever started this process wrote its pid into the record; another live runner wins.
  const liveSession = !loginSession.gone();
  const mine = jobs.update(id, cur => {
    if (jobs.FINISHED.has(cur.state) || (cur.state === 'queued' && cur.pid !== process.pid)) return null;
    if (cur.pid && cur.pid !== process.pid && jobs.runnerAlive(cur)) return null;
    return { ...cur, pid: process.pid, runnerStartedAt: Date.now(), runnerCode: BOOT_CODE, ...(liveSession ? { sessionLost: null } : {}) };
  });
  if (!mine || mine.pid !== process.pid) { log('another runner has this job: pid', mine && mine.pid); return; }
  log('started', JSON.stringify({ cwd: job.cwd, thread: job.request.thread, agent: job.request.agent || 'claude', state: job.state, code: BOOT_CODE }));
  armDeadline(mine);

  const watch = setInterval(() => { if (fs.existsSync(jobs.cancelFile(id))) abort('cancel requested'); }, 300);
  if (fs.existsSync(jobs.cancelFile(id))) abort('cancel requested');
  let lastSave = 0;
  try {
    for (;;) {
      let cur = jobs.read(id);
      let wake = null;
      if (!cur || jobs.FINISHED.has(cur.state)) { log('the record is', cur ? cur.state : 'gone', '; leaving'); return; }
      if (cur.state === 'parked' || cur.pendingWake) {
        if (Date.now() < cur.wakeAt) {
          log('parked until', new Date(cur.wakeAt).toISOString());
          let target = cur.wakeAt;
          // a probe watches the park (not during a "no free worker" retry: that wake is already decided)
          const prober = cur.probe && cur.probe.status === 'active' && !cur.wakeDueAt ? makeProber(cur) : null;
          if (prober) log(`watching with the probe every ${Math.round(cur.probe.intervalMs / 1000)} s (fallback wake ${new Date(target).toISOString()}): ${cur.probe.cmd}`);
          keepAwakeFor(target);
          let probeWhy = '';
          const slept = await sleepUntil(() => target, controller.signal, async () => {
            if (prober) {
              let r = null;
              try { r = await prober.step(); } catch (e) { log('probe step failed:', (e && e.message) || e); }
              if (r && r.gone) return 'gone';
              if (r && r.wake) { probeWhy = r.wake; return 'probe'; }
              if (r && r.target != null) target = r.target;
            }
            if (leaveForLiveSession('while parked')) return 'session';
            return (await codeChanged()) ? 'stop' : false;
          }, () => keepAwakeFor(target), prober ? prober.nextAt : null);
          if (slept === 'session') return;
          if (slept === 'cancelled') { const c = jobs.cancelParked(id); log('cancelled while parked'); if (!c) log('(record was not parked any more)'); return; }
          if (slept === 'gone') { const c = jobs.read(id); log('not waking: the job is', c ? `${c.state}, runner pid ${c.pid}` : 'gone', '; leaving'); return; }
          if (leaveForLiveSession('at the wake')) return;
          if (handOver(slept === 'stop' ? 'the code on disk changed while parked' : slept === 'probe' ? `the watch probe saw a change: ${probeWhy}` : 'wake time')) return;
          cur = jobs.read(id); // no fresh runner: this one wakes the job
          if (!cur || cur.state !== 'parked') { log('the record is', cur ? cur.state : 'gone', '; leaving'); return; }
        } else if (leaveForLiveSession('at the wake')) {
          return;
        } else if (jobs.codeHash() !== BOOT_CODE && handOver('the code on disk changed since this runner started')) {
          return;
        }
        if (!cur.sessionId) {
          const f = finishChain({ ok: false, code: 'failed', text: `Relay error: the parked job cannot be woken: its worker session id is unknown.\n\nLatest report:\n${cur.report || ''}` });
          await notify(f);
          return;
        }
        // If capacity is gone, leave the wake on disk. Its next runner comes
        // straight back here with the same session and trigger.
        if (!cur.pendingWake && !scheduler.queueWake(id)) return;
        const n = (cur.wakes || 0) + 1;
        // Only the owner of the parked record wakes it (checked under the record's lock): never two wakes.
        // wokeAt and how late against the time the park asked for (wakeDueAt: kept over "no free worker" retries).
        let owned = false;
        let manual = null; // a progress check asked for now (the panel's "Check progress", relay_wake): jobs.wakeNow
        const wokeAt = Date.now();
        cur = jobs.update(id, (c) => {
          if (!c.pendingWake || c.pid !== process.pid) return null;
          owned = true;
          manual = c.manualWake || null;
          const dueAt = c.wakeDueAt || c.wakeAt;
          // why it wakes: a manual check, the watch probe's change, the timer (a fallback when a probe watched)
          const pr = c.probe;
          const trigger = manual ? 'manual' : c.wakeTrigger === 'probe' ? 'probe' : 'timer';
          // The wake waited in the queue: its probe state is still the park's.
          const blind = probe.blindNow({ ...c, state: 'parked' }) ? c.probeBlind : null;
          const why = manual ? 'manual progress check' : c.wakeTrigger === 'probe' && c.wakeWhy ? c.wakeWhy
            : pr && pr.status === 'active' && blind ? `timer (the watch probe is blind: ${blind.reason})`
              : pr && pr.status === 'active' ? 'fallback timer (the watch probe saw no change)'
                : pr && pr.status === 'failed' ? `timer (the watch probe stopped: ${pr.stopWhy || 'failed'})` : 'timer';
          const entry = {
            wake: n, wakeAt: dueAt, wokeAt, lateMs: wokeAt - dueAt, ...(c.wakeDueAt && c.wakeDueAt !== c.wakeAt ? { retryAt: c.wakeAt } : {}), runner: process.pid, ...(c.revivedAt && c.revivedAt > (c.parkedAt || 0) ? { revived: true } : {}),
            trigger, why, contextTokens: c.context?.sessionId === c.sessionId ? c.context?.tokens ?? null : null, ...(pr ? { probe: { count: pr.count || 0, status: pr.status, source: pr.source || null } } : {}),
            // what happened to the watch probe in this park: Relay replaced the worker's command, or it went blind
            ...(c.probeSwitch ? { probeSwitch: { from: c.probeSwitch.from, to: c.probeSwitch.to, why: c.probeSwitch.why } } : {}),
            ...(blind ? { probeBlind: { kind: blind.kind, reason: blind.reason, since: blind.since } } : {}),
            ...(manual ? { manual: true, kind: 'manual check', by: manual.by || null, askedAt: manual.at, scheduledAt: manual.scheduledAt || null } : {}),
          };
          const checks = Array.isArray(c.manualChecks) ? c.manualChecks.map((m) => (manual && m.at === manual.at ? { ...m, state: 'running', wake: n, wokeAt } : m)) : c.manualChecks;
          const { manualWake, pendingWake, ...rest } = c;
          return { ...rest, ...(checks ? { manualChecks: checks } : {}), state: 'queued', wakes: n, wokenAt: wokeAt, wokeOnCode: BOOT_CODE, lastLine: `${manual ? 'Progress check' : 'Scheduled check'} ${n}…`, lastWake: entry, wakeDueAt: null, wakeWhy: null, wakeTrigger: null, wakeLog: [...(c.wakeLog || []), entry].slice(-100) };
        });
        if (!owned) { log('not waking: the job is', cur ? `${cur.state}, runner pid ${cur.pid}` : 'gone'); return; }
        // the wake keeps the job's priority (it is in the request) and its context state, for a handoff if it is full
        // final: a park at this check ends the job (too_many_wakes), so its changes are checked now
        // watch: the park was declared with a watch probe, so this check is a status check first (core/workers.js runs
        // it without the folder lock until it asks to write); why / probeOut go into the wake prompt
        const lastOut = cur.probe && cur.probe.last ? probe.stateTable(cur.probe.last) : '';
        // the project's probe for this job's run ids: the check may run it itself (exactly this command), so a
        // read-only or lock-free check can see live state
        let projectCmd = '';
        try {
          if (cur.probe && cur.probe.source === 'project') projectCmd = cur.probe.cmd;
          else {
            const pc = require('./core/project').loadConfig(cur.cwd);
            const fb = pc.config ? probe.projectFallback({ config: pc.config, runIds: (cur.probe && cur.probe.runIds) || [], report: cur.report || '', summaryRunIds: cur.relaySummary && Array.isArray(cur.relaySummary.run_ids) ? cur.relaySummary.run_ids : [] }) : null;
            if (fb && fb.probe) projectCmd = fb.probe.cmd;
          }
        } catch { /* no project probe */ }
        // the worker's own watch command failed as a command (not a connection problem) in this park: the wake prompt
        // says why, so the next park line can fix it (watch: project, or a command that only reads)
        let probeFail = '';
        try {
          const sw = cur.probeSwitch && cur.probeSwitch.fail ? cur.probeSwitch : null;
          const f = sw ? sw.fail : cur.probe && cur.probe.source === 'worker' && cur.probe.lastFail ? cur.probe.lastFail : null;
          if (f && f.kind === 'command' && (sw || cur.lastWake.trigger !== 'probe')) {
            let hasProject = !!(cur.probe && cur.probe.source === 'project');
            if (!hasProject) { try { const pc = require('./core/project').loadConfig(cur.cwd); hasProject = !!(pc.config && pc.config.watchProbe); } catch { /* none */ } }
            probeFail = probe.steerLine(f, { cmd: sw ? sw.from : cur.probe.cmd, hasProject });
          }
        } catch { /* only a hint */ }
        wake = {
          manual: !!manual, manualReq: manual, probeFail, sessionId: cur.sessionId, account: cur.account, provider: cur.provider,
          n, final: n >= park.maxWakes(), files: cur.files || [], jobId: id, report: cur.report || '', relaySummary: cur.relaySummary,
          parkCheck: cur.parkCheck, parkNote: cur.parkNote, watchCommand: cur.probe?.cmd, runIds: cur.probe?.runIds, commandResults: cur.commandResults,
          handoffMetrics: cur.handoffMetrics, context: cur.context || null, handoffs: cur.handoffs || 0, sessions: cur.sessions || [], dueAt: cur.lastWake.wakeAt,
          wokeAt, lateMs: cur.lastWake.lateMs, why: cur.lastWake.why, watch: !!cur.probe, probeOut: lastOut,
          probeSwitch: cur.probeSwitch || null, allowCmds: projectCmd ? [projectCmd] : [],
        };
        log(manual ? `waking (manual progress check${manual.by ? ` asked for by ${manual.by}` : ''}):` : 'waking:', n, 'on', cur.account || '?', 'code', BOOT_CODE, `due ${new Date(cur.lastWake.wakeAt).toISOString()}, late ${Math.round(cur.lastWake.lateMs / 1000)} s; why: ${cur.lastWake.why}`);
        releaseAwake();
        // the check itself: kept awake until it ends (the runner may park again and sleep in this same process)
        keepAwake = awake.hold({});
        if (keepAwake) {
          log(`keeping the Mac awake during the check (caffeinate ${keepAwake.args.join(' ')}, pid ${keepAwake.pid})`);
          try { jobs.update(id, (c) => ({ ...c, keepAwake: { pid: keepAwake.pid, since: keepAwake.since, until: null, phase: 'check' } })); } catch { /* only a note */ }
        }
      }
      const account = cur.pinnedAccount ?? cur.request.account;
      const model = cur.pinnedModel ?? cur.request.model;
      const canSwitchProvider = cur.request.readOnly && !model && (!account || cur.request.accountFallback);
      const runOnce = async (w, extra = {}) => {
        try {
          return await runWorker({
            ...cur.request, account, model,
            ...extra,
            jobId: id, queuedAt: cur.queuedAt || cur.createdAt, dispatchAccount: cur.dispatchAccount,
            wake: w,
            background: true, // waits for a worker and its folder as long as it takes (Settings: backgroundMaxWaitMin)
            // ...and, with every worker at its limit, for the first one back. Only a read-only check that can move to
            // another provider's worker reports the limit instead (below), so it can move.
            limitReport: !!(w && canSwitchProvider && !w.switchProvider && otherProvider(cur, { includeLimited: true })),
            signal: controller.signal,
            onProgress: (line) => {
              if (Date.now() - lastSave < 2000) return; // the live line is in the run file; the record keeps a recent one
              lastSave = Date.now();
              try { jobs.update(id, (c) => ({ ...c, lastLine: line, beat: Date.now() })); } catch { /* next one */ }
            },
          });
        } catch (e) {
          log('runWorker threw:', (e && e.stack) || e);
          return { ok: false, code: 'failed', text: `Relay error: ${(e && e.message) || e}` };
        }
      };
      let out = await runOnce(wake);
      if (controller.signal.aborted && out.code === 'cancelled') {
        const d = jobs.read(id);
        if (d && d.deadlineCancelled) out = { ...out, text: `${deadlineLine(d)}\n\n${out.text || ''}` };
      }
      // Every worker of the job's provider is at its limit at a check: a read-only job (it changes nothing, so a new
      // session on another provider can do its check) moves to a ready worker of another provider; any other job keeps
      // the usual retry below.
      if (wake && out.code === 'workers_limited' && !controller.signal.aborted && canSwitchProvider && !wake.switchProvider) {
        const other = otherProvider(cur);
        if (other) {
          log(`every ${cur.provider || 'claude'} worker is at its limit: this read-only check moves to a ${other} worker (new session with a handoff note)`);
          wake = { ...wake, switchProvider: other };
          out = await runOnce(wake, { model: '', agent: other });
        }
      }
      releaseAwake();
      if (wake) {
        // when a worker took the check (it may have waited for a free one) and how it ended: into the wake's entry
        const t = (out.meta && out.meta.wakeTiming) || null;
        try {
          jobs.update(id, (c) => {
            const h = [...(c.wakeLog || [])];
            // the wait split into its parts (folder lock, pre-start snapshot, worker), and a handoff this wake caused
            const parts = {};
            if (t) for (const k of ['lockWaitMs', 'snapshotMs', 'workerWaitMs', 'writeLockWaitMs', 'lockFree', 'needWrite', 'handoff', 'switchedTo', 'sessionMode', 'contextTokens']) if (t[k] != null) parts[k] = t[k];
            for (let k = h.length - 1; k >= 0; k--) if (h[k].wake === wake.n && h[k].wokeAt === wake.wokeAt) { h[k] = { ...h[k], workerAt: t ? t.workerAt : null, waitMs: t ? t.waitMs : null, ...parts, outcome: out.park ? 'parked' : out.code || (out.ok ? 'done' : 'failed') }; break; }
            return { ...c, wakeLog: h, ...(c.lastWake && c.lastWake.wokeAt === wake.wokeAt ? { lastWake: h[h.length - 1] && h[h.length - 1].wokeAt === wake.wokeAt ? h[h.length - 1] : c.lastWake } : {}), keepAwake: null };
          });
        } catch { /* only a note */ }
      }

      // The check failed to log in because this runner outlived its login session: the job goes back to parked, due
      // now, for a fresh runner from the Relay app (this does not count as a wake). No account was marked.
      if (wake && out.code === 'runner_session_gone' && !controller.signal.aborted && leaveForLiveSession('the check could not log in', (c) => ({
        ...(wake.manualReq ? { manualWake: wake.manualReq } : {}), state: 'parked', wakes: Math.max(0, (c.wakes || 1) - 1), wakeAt: Date.now(),
        wakeDueAt: wake.dueAt || null, parkedAt: c.parkedAt || Date.now(), wakeWhy: wake.why || null, wakeTrigger: null,
        lastLine: 'Waiting for a fresh runner from the Relay app: this runner outlived the login session it was started in.',
      }))) return;

      // A manual progress check: its outcome and short report go into the record (and into the notification below).
      let check = null;
      if (wake && wake.manual && !(['busy', 'workers_limited'].includes(out.code) && !controller.signal.aborted)) {
        const atWake = jobs.read(id);
        const m = atWake && Array.isArray(atWake.manualChecks) ? [...atWake.manualChecks].reverse().find((x) => x.wake === wake.n && x.wokeAt === wake.wokeAt) : null;
        check = {
          ...(m || { at: wake.wokeAt, by: null }), state: 'done', wake: wake.n, wokeAt: wake.wokeAt, finishedAt: Date.now(), ranOn: out.accountName || null,
          outcome: out.park ? 'parked again' : out.ok ? 'finished' : out.code === 'cancelled' ? 'cancelled' : `failed${out.code ? ` (${out.code})` : ''}`,
          short: jobs.shortReport(out.report || out.text),
        };
        try {
          jobs.update(id, (c) => {
            const list = Array.isArray(c.manualChecks) ? [...c.manualChecks] : [];
            const k = list.findIndex((x) => x.wake === wake.n && x.wokeAt === wake.wokeAt);
            if (k >= 0) list[k] = check; else list.push(check);
            return { ...c, manualChecks: list.slice(-20) };
          });
        } catch { /* the notification still says it */ }
        log('manual progress check ended:', check.outcome, '-', check.short);
      }

      if (out.ok && out.park && !controller.signal.aborted) {
        if ((cur.wakes || 0) >= park.maxWakes()) {
          const max = park.maxWakes();
          memory.appendLedger(cur.cwd, { thread: cur.request.thread || '', account: out.account || 'a worker account', title: cur.title || '', summary: `FAILED: the job parked again after ${max} scheduled checks, the most Relay does for one job.`, files: [], ok: false });
          const meta = { ...(out.meta || {}), flags: [...new Set([...((out.meta && out.meta.flags) || []), 'too_many_wakes'])] };
          const f = finishChain({ ...out, meta, ok: false, code: 'too_many_wakes', text: `Relay stopped this job: the worker parked again after ${max} scheduled checks, the most Relay does for one job. Check the launched work yourself, or start a new job to keep watching it.\n\nLatest report:\n${out.text}` });
          log('finished: failed too_many_wakes');
          await notify(f, check);
          return;
        }
        const p = jobs.update(id, (c) => jobs.parkedRecord(c, out));
        if (!loginSession.gone()) scheduler.kick();
        log('parked:', p.parkMinutes, 'min (the worker asked for', `${out.park.minutes}), until`, new Date(p.wakeAt).toISOString(), '-', p.parkNote || '');
        // the 6th wake in a row without progress: the job goes into Needs action and the tray says so
        const alert = Number(p.noProgress) === probe.NO_PROGRESS_FLAG ? probe.NO_PROGRESS_ITEM : null;
        if (alert) log(`needs action: ${alert}`);
        await notify(p, check, alert);
        continue;
      }
      // At a scheduled check every worker was busy or limited: try again a little later (this does not count as a wake).
      if (wake && ['busy', 'workers_limited'].includes(out.code) && !controller.signal.aborted) {
        // never later than RETRY_MINUTES from now: an account may be back before its reset time (a usage reading
        // cleared its limit), and the next try sees it
        const retry = Date.now() + park.RETRY_MINUTES * park.minuteMs();
        const at = out.code === 'workers_limited' && out.until ? Math.min(retry, Math.max(Date.now() + park.minuteMs(), out.until * 1000 + 5000)) : retry;
        if (wake.manual) {
          try { jobs.update(id, (c) => ({ ...c, manualChecks: (c.manualChecks || []).map((m) => (m.wake === wake.n && m.wokeAt === wake.wokeAt ? { ...m, state: 'waiting', note: `no free worker (${out.code}); trying again at ${park.localTime(at)}` } : m)) })); } catch { /* only a note */ }
        }
        jobs.update(id, (c) => ({ ...c, ...(wake.manualReq ? { manualWake: wake.manualReq } : {}), state: 'parked', wakes: Math.max(0, (c.wakes || 1) - 1), wakeAt: at, wakeDueAt: (c.lastWake && c.lastWake.wakeAt) || c.wakeAt, parkedAt: c.parkedAt || Date.now(), wakeWhy: (c.lastWake && c.lastWake.why) || null, wakeTrigger: c.lastWake && c.lastWake.trigger === 'probe' ? 'probe' : null, lastLine: `No free worker at the scheduled check (${out.code}); trying again at ${park.localTime(at)}.` }));
        log('no worker at wake:', out.code, '; retry at', new Date(at).toISOString());
        continue;
      }
      // a job with a follow-up that never really ran: the pair stays queued and the job tries again
      const again = !wake ? retryNotStarted(jobs.read(id) || cur, out) : null;
      if (again) {
        const line = `Not started (${again.why}); trying again at ${park.localTime(again.nextAt)}. Its follow-up (then) starts only after this job really runs.`;
        jobs.update(id, c => ({ ...c, state: 'queued', pid: null, dispatchAccount: null, runnerStartedAt: null,
          notStarted: { ...again, at: Date.now(), text: String(out.text || '').slice(0, 600) }, lastLine: line }));
        log('not started:', again.why, '; try', again.tries, '; again at', new Date(again.nextAt).toISOString());
        return; // the shared scheduler handles the retry, including after a restart
      }
      const f = finishChain(out);
      log('finished:', f.state, out.code || '');
      await notify(f, check);
      return;
    }
  } finally {
    clearInterval(watch);
  }
}

main()
  .catch((e) => log('failed:', (e && e.stack) || e))
  .finally(() => {
    releaseAwake();
    memory.releaseAll();
    if (!loginSession.gone()) scheduler.kick();
    process.exit(0);
  });
