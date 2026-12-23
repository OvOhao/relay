'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const lock = require('./fslock');
const store = require('./store');
const jobs = require('./jobs');
const docs = require('./task-doc');
const project = require('./project');
const template = require('../templates/review');

const root = () => path.join(store.home(), 'reviews');
const digest = data => crypto.createHash('sha256').update(data).digest('hex');
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
function directory(id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{12}-[a-f0-9]{24}$/.test(id)) throw Error('Invalid loop_id.');
  return path.join(root(), id.slice(0, 12), id);
}
const file = id => path.join(directory(id), 'loop.json');
const read = f => fs.readFileSync(f, 'utf8');
const artifact = (id, n, suffix) => path.join(directory(id), 'round-' + n + '-' + suffix + '.md');
const publicPath = (id, name) => path.posix.join('.relay-reviews', id, name);
function archive({ id, n }, text) {
  lock.withFileLock(file(id), () => {
    const loop = lock.readJson(file(id), null);
    lock.writeFileAtomic(artifact(id, n, 'review'), text);
    mirror(loop, loop.rounds[n - 1], 'Review round ' + n + ' received');
  });
}
function load(id, caller) {
  const loop = lock.readJson(file(id), null);
  if (!loop || loop.owner !== caller) throw Error('Unknown review loop.');
  return loop;
}
function all() {
  if (!fs.existsSync(root())) return [];
  return fs.readdirSync(root(), { withFileTypes: true }).filter(k => k.isDirectory()).flatMap(k =>
    fs.readdirSync(path.join(root(), k.name), { withFileTypes: true }).filter(d => d.isDirectory())
      .map(d => lock.readJson(path.join(root(), k.name, d.name, 'loop.json'), null)).filter(Boolean));
}
function parsed(loop, round) {
  const f = artifact(loop.id, round.n, 'review');
  if (!fs.existsSync(f)) return null;
  const review = read(f).replace(/\r\n/g, '\n');
  // The review ends with its verdict, so the last Verdict line counts; an earlier one must not cut off the plan.
  const verdictLine = [...review.matchAll(/^\s*(?:\*\*)?Verdict(?:\*\*)?:[ \t]*(?:\*\*)?([^\n]+)$/gim)].at(-1);
  const sections = review.slice(0, verdictLine?.index).split(/^##[ \t]+(优化意见|修改计划)[ \t]*$/gm);
  const [, suggestionsHeading, suggestions, planHeading, plan] = sections;
  const hasPlan = sections.length === 5 && suggestionsHeading === '优化意见' && nonempty(suggestions) &&
    planHeading === '修改计划' && nonempty(plan);
  const points = [...sections[0].matchAll(/^(\d+)[.)]\s+(.*)$/gm)].map(m => ({ point: Number(m[1]), text: m[2] }));
  const verdict = verdictLine?.[1]?.trim();
  const valid = hasPlan && !!verdict && (points.length || /^No points\.[ \t]*$/im.test(sections[0])) && points.every((p, i) => p.point === i + 1 && /^(?:\*\*)?\[?(FATAL|MAJOR|MINOR)\b/.test(p.text));
  return { points, verdict, valid: !!valid };
}
function status(loop) {
  const rounds = loop.rounds.map(r => {
    const review = parsed(loop, r);
    const open = (review?.points || []).filter(p => !r.response?.responses.some(v => v.point === p.point && v.decision === 'accept'));
    const state = jobs.read(r.job)?.state || 'dispatching';
    return { round: r.n, job_id: r.job, verdict: review?.verdict, open_points: open, state,
      action: r.response ? 'answered' : review ? (review.valid ? 'respond' : 'invalid review') : jobs.FINISHED.has(state) ? 'inspect job report' : 'wait' };
  });
  const action = rounds.at(-1)?.action;
  return { loop_id: loop.id, title: loop.title, rounds, next: loop.closed ? 'closed' : !action || action === 'answered' ? 'start' : action };
}
function mirror(loop, round, message) {
  const report = parsed(loop, round);
  const points = (report?.points || []).map(p => 'Round ' + round.n + ' point ' + p.point + ': ' + p.text);
  const update = { log: message, index_add: [directory(loop.id)], status_next: status(loop).next };
  if (report) {
    update.index_add.push(artifact(loop.id, round.n, 'review'));
    update.open_add = points;
  }
  if (round.response) {
    update.index_add.push(artifact(loop.id, round.n, 'response'));
    update.open_resolve = points;
    update.open_add = points.filter((p, i) => !round.response.responses.some(r => r.point === report.points[i].point && r.decision === 'accept'));
    update.decisions_add = round.response.responses.map(r => 'Round ' + round.n + ' point ' + r.point + ': ' + r.decision + ' — ' + r.explanation);
  }
  if (loop.closed) update.index_add.push(path.join(directory(loop.id), 'final-summary.md'));
  docs.event({ id: round.job, cwd: loop.cwd, ownerLeader: loop.owner, request: { thread: loop.id, task: loop.title } },
    loop.closed ? 'done' : 'review', '```relay-task-update\n' + JSON.stringify(update) + '\n```');
}
function publish(loop, name, text) {
  const result = project.writeOutputFile(loop.cwd, publicPath(loop.id, name), text, { overwrite: true });
  if (!result.ok) throw Error(result.error);
  lock.writeFileAtomic(path.join(directory(loop.id), name), text);
}
function snapshots(loop, n, paths) {
  if (!Array.isArray(paths) || !paths.length) throw Error('Provide doc_paths.');
  const entries = [];
  for (const raw of paths) {
    if (!nonempty(raw)) throw Error('Invalid document path.');
    const source = fs.realpathSync(path.resolve(loop.cwd, raw));
    const name = path.relative(loop.cwd, source);
    if (!name || name === '..' || name.startsWith('..' + path.sep) || path.isAbsolute(name) || !fs.statSync(source).isFile()) throw Error('Documents must be files inside cwd.');
    if (entries.some(e => e.name === name)) throw Error('Duplicate document.');
    const data = fs.readFileSync(source);
    if (!Buffer.from(data.toString('utf8')).equals(data) || data.includes(0)) throw Error('Provide UTF-8 text documents.');
    const snapshot = path.join('round-' + n, String(entries.length));
    lock.writeFileAtomic(path.join(directory(loop.id), snapshot), data);
    entries.push({ name, snapshot, sha256: digest(data) });
  }
  return entries;
}
function changes(loop, before, after) {
  return [...new Set([...before, ...after].map(d => d.name))].map(name => {
    const filename = docs => {
      const entry = docs.find(d => d.name === name);
      return entry ? path.join(directory(loop.id), entry.snapshot) : process.platform === 'win32' ? 'NUL' : '/dev/null';
    };
    const result = spawnSync('diff', ['-u', '-L', 'previous/' + name, '-L', 'current/' + name, filename(before), filename(after)], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    if (![0, 1].includes(result.status)) throw Error('diff failed: ' + (result.error || result.stderr));
    return result.stdout;
  }).join('\n');
}
async function start(args, owner) {
  if (typeof args.cwd !== 'string' || !path.isAbsolute(args.cwd) || !nonempty(args.title) || !Object.hasOwn(template.roles, args.kind)) throw Error('Provide cwd, title and a supported kind.');
  const paper = args.kind === 'paper';
  if (paper && Object.hasOwn(args, 'self_review')) throw Error('Paper reviews do not accept self_review. The author keeps their self-review to themselves.');
  const cwd = fs.realpathSync(args.cwd);
  const id = args.loop_id ?? digest(cwd).slice(0, 12) + '-' + crypto.randomBytes(12).toString('hex');
  let loop, round, task;
  lock.withFileLock(file(id), () => {
    loop = args.loop_id ? load(id, owner) : { id, owner, cwd, title: args.title, kind: args.kind, rounds: [] };
    // A round whose job finished without a usable review (failed, cancelled, malformed) is run again under the same
    // number; otherwise the loop could neither be answered nor continued.
    const last = loop.rounds.at(-1);
    if (!loop.closed && last && !last.response && jobs.FINISHED.has(jobs.read(last.job)?.state) && !parsed(loop, last)?.valid) {
      loop.rounds.pop();
      fs.rmSync(artifact(id, last.n, 'review'), { force: true });
    }
    if (loop.closed || loop.rounds.length >= 3) throw Error('Review loop closed to new rounds.');
    if (loop.cwd !== cwd || loop.kind !== args.kind) throw Error('Loop cwd and kind must match.');
    const prev = loop.rounds.at(-1);
    if (prev && !prev.response) throw Error('Respond to the previous round first.');
    const n = loop.rounds.length + 1;
    round = { n, job: jobs.newId(), docs: snapshots(loop, n, args.doc_paths) };
    const sections = [args.title, args.focus && 'Focus: ' + args.focus, args.self_review && 'Author self-review: ' + args.self_review].filter(Boolean);
    if (prev) sections.push('First classify every earlier point as resolved / partly / not resolved, using lines beginning with Previous point N: resolved / partly / not resolved, followed by the rationale. Then review changes and new issues. Base the revision plan for the next version on those checks and the remaining work.',
      'Previous review:\n' + read(artifact(id, prev.n, 'review')), 'Author responses:\n' + read(artifact(id, prev.n, 'response')), 'Unified diff:\n' + changes(loop, prev.docs, round.docs));
    sections.push(...round.docs.map(d => d.name + '\n' + read(path.join(directory(id), d.snapshot))));
    task = template.prompt(args.kind, sections, { revision: !!prev });
    loop.rounds.push(round);
    lock.writeJson(file(id), loop);
  });
  try {
    const r = await jobs.start({ task, cwd, preset: 'none', title: loop.title, thread: 'review-' + round.job, agent: 'claude', model: 'opus', effort: 'xhigh',
      isolated: true, read_only: true, ...(paper ? { sealed: true, web: true } : {}), hide_paths: ['.relay-reviews'], output_file: publicPath(id, 'round-' + round.n + '-review.md'), overwrite: true },
    { ownerLeader: owner, reviewRound: { id, n: round.n, job: round.job } });
    if (!r.job) throw Error(r.text);
  } catch (error) {
    lock.withFileLock(file(id), () => { loop.rounds.pop(); lock.writeJson(file(id), loop); });
    throw error;
  }
  lock.withFileLock(file(id), () => {
    if (!parsed(loop, round)) mirror(loop, round, 'Started review round ' + round.n);
  });
  return status(loop);
}
function respond(args, caller) {
  return lock.withFileLock(file(args.loop_id), () => {
    const loop = load(args.loop_id, caller);
    const r = loop.rounds.at(-1);
    if (!r || loop.closed || r.response || r.n !== args.round) throw Error('Select the current unanswered round.');
    const review = parsed(loop, r);
    if (!review?.valid) throw Error('A complete review with points, 优化意见, 修改计划 and a verdict is required.');
    if (!nonempty(args.summary)) throw Error('Provide a short summary of what changed and why.');
    const responses = args.responses ?? [];
    if (!Array.isArray(responses) || !responses.every(v => v && review.points.some(p => p.point === v.point) &&
        ['accept', 'partial', 'reject'].includes(v.decision) && nonempty(v.explanation) && (v.change === undefined || typeof v.change === 'string')) ||
        new Set(responses.map(v => v.point)).size !== responses.length)
      throw Error('Each supplied response needs a distinct review point, decision and non-empty explanation.');
    r.response = { responses, summary: args.summary };
    const body = ['Summary: ' + args.summary.trim(), ...review.points.map(p => {
      const v = responses.find(response => response.point === p.point);
      return 'Point ' + p.point + ': ' + p.text + '\n' + (v ? v.decision + ' — ' + v.explanation + (v.change ? '\nChange: ' + v.change : '') : 'no response');
    })].join('\n\n');
    publish(loop, 'round-' + r.n + '-response.md', body);
    loop.closed = args.close === true || r.n === 3;
    if (loop.closed) {
      const disagreements = [];
      for (const [index, round] of loop.rounds.entries()) {
        const next = loop.rounds[index + 1];
        const nextReview = next ? read(artifact(loop.id, next.n, 'review')) : '';
        for (const response of round.response.responses.filter(v => v.decision !== 'accept')) {
          const disposition = nextReview.match(new RegExp('^Previous point ' + response.point + ':\\s*(not resolved|partly(?: resolved)?|resolved)\\b', 'im'))?.[1];
          if (disposition?.toLowerCase() !== 'resolved') disagreements.push('Round ' + round.n + ', point ' + response.point + ' (' + (disposition || response.decision) + '): ' + response.explanation);
        }
      }
      publish(loop, 'final-summary.md', ['# ' + loop.title, ...loop.rounds.flatMap(v => ['## Round ' + v.n, read(artifact(loop.id, v.n, 'review')),
        read(artifact(loop.id, v.n, 'response'))]), '## Remaining disagreements', ...(disagreements.length ? disagreements : ['None reported.'])].join('\n\n'));
    }
    lock.writeJson(file(loop.id), loop);
    mirror(loop, r, 'Round ' + r.n + ': ' + review.verdict + '. ' + args.summary);
    return status(loop);
  });
}
async function call(name, args, owner) {
  if (name === 'relay_review_start') return start(args, owner);
  if (name === 'relay_review_respond') return respond(args, owner);
  if (name === 'relay_review_status') return args.loop_id ? status(load(args.loop_id, owner)) : all().filter(l => l.owner === owner).map(status);
  throw Error('Unknown review tool.');
}
const openLines = () => all().filter(l => !l.closed && l.rounds.length).map(l => 'Review ' + l.id + ' · ' + l.title + ' · round ' + l.rounds.length).join('\n');
module.exports = { call, archive, openLines };
