'use strict';
// Shared waiting for the tests that drive real processes (tool calls, detached job runners, the fake Claude CLI).
// A busy computer (other work, a full test run) makes every process start and every timer fire later, so a test waits
// for a condition, not for a fixed time, and its ceilings are generous: they only decide how long a broken run takes to
// fail, never whether a slow but correct run passes.
//
// RELAY_TEST_TIME_SCALE multiplies every ceiling and every "took no longer than" margin (default 1). Above 1 for a
// very slow machine; below 1 (e.g. 0.3) to see how much margin the suite has left, as if the machine were that much
// slower. It never changes the timing the code under test uses (RELAY_PARK_MINUTE_MS and the like).
const SCALE = (() => {
  const v = Number(process.env.RELAY_TEST_TIME_SCALE);
  return Number.isFinite(v) && v > 0 ? v : 1;
})();

// A ceiling or margin of `n` ms, scaled.
const ms = (n) => Math.round(n * SCALE);
// A ceiling of `n` seconds (relay_wait's timeout_sec), scaled; at least 1.
const sec = (n) => Math.max(1, Math.round(n * SCALE));
const sleep = (n) => new Promise((r) => setTimeout(r, n));

// The default ceiling of until(): long enough for any condition a test waits on to come true on a loaded machine.
const CEILING_MS = 60000;

// Waits until fn() (sync or async) returns something truthy and returns it. Fails after `ceiling` ms (scaled) with
// `what` in the message. Checks every `every` ms.
async function until(fn, ceiling = CEILING_MS, { every = 50, what = '' } = {}) {
  const limit = ms(ceiling);
  const end = Date.now() + limit;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${limit} ms waiting${what ? ` for ${what}` : ''}`);
    await sleep(every);
  }
}

module.exports = { SCALE, ms, sec, sleep, until, CEILING_MS };
