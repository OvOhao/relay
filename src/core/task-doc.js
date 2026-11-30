'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');
const memory = require('./memory');
const lock = require('./fslock');

const headings = ['目标和完成标准', '约束和决定', '当前状态', '索引', '未决问题', '变更记录'];
const instructions = 'End job, park and handoff reports with a fenced relay-task-update JSON object before any final park or dialogue line. Use strings status_done, status_doing, status_next, log and string arrays decisions_add, index_add, index_remove, open_add, open_resolve. Prefix user questions with [user]. Never edit the document directly.';
const listFields = ['decisions_add', 'index_add', 'index_remove', 'open_add', 'open_resolve'];
const stringFields = ['status_done', 'status_doing', 'status_next', 'log'];
function small(value, bytes = 512) {
  const s = String(value || '').replace(/\s+/g, ' ').trim();
  if (Buffer.byteLength(s) <= bytes) return s;
  return Buffer.from(s).subarray(0, bytes - 3).toString().replace(/\uFFFD$/, '') + '…';
}
function initialGoal(task) {
  if (Buffer.byteLength(task) <= 1536) return small(task, 1536);
  const criteria = task.match(/^(?:#{1,6}\s*)?(?:acceptance criteria|done criteria|completion criteria|完成标准|验收标准)\s*[:：]?[^\n]*(?:\n(?!#).*)*/im);
  return small(task, 980) + ' … ' + small(criteria?.[0] || task.slice(-400), 550);
}
function component(s) {
  if (/^[a-z0-9_-]{1,100}$/.test(s)) return s;
  return '~' + crypto.createHash('sha256').update(s).digest('hex');
}
// An isolated job never reads a document that a non-isolated job wrote: it ignores the chain's document (docThread)
// and keeps its thread's document under a separate name.
function location(job) {
  const r = job.request || {};
  const thread = r.isolated ? r.thread || job.id : r.thread || r.docThread || job.id;
  return path.join(memory.projectDir(job.cwd), 'tasks', component(r.isolated && r.thread ? 'isolated:' + thread : thread) + '.md');
}
const historyFile = file => file.slice(0, -3) + '.history.md';
const metadata = file => file.slice(0, -3) + '.json';
const rowsFile = owner => path.join(store.home(), 'leaders', component(owner), 'threads.json');
function parse(report) {
  const blocks = [...String(report || '').matchAll(/^```relay-task-update[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gm)];
  if (!blocks.length) return null;
  try {
    const body = blocks.at(-1)[1];
    if (Buffer.byteLength(body) > 65536) return null;
    const u = JSON.parse(body);
    if (!u || Array.isArray(u) || typeof u !== 'object' || !Object.keys(u).length) return null;
    for (const [k, v] of Object.entries(u)) {
      if (listFields.includes(k)) {
        if (!Array.isArray(v) || !v.every(x => typeof x === 'string')) return null;
      } else if (!stringFields.includes(k) || typeof v !== 'string') return null;
    }
    return u;
  } catch { return null; }
}
function render(d) {
  const sections = [[d.goal], d.decisions, ['已完成 · ' + d.done, '进行中 · ' + d.doing, '下一步 · ' + d.next], d.index, d.open, d.log];
  return ['# ' + [small(d.cwd, 256), small(d.thread, 180), small(d.owner, 100), d.at].join(' · '),
    ...headings.map((h, i) => '## ' + h + '\n' + sections[i].map(s => '- ' + s).join('\n'))].join('\n\n') + '\n';
}
function overview(owner, change, now = Date.now()) {
  const file = rowsFile(owner);
  return lock.withFileLock(file, () => {
    const rows = lock.readJson(file, []);
    if (change) {
      const i = rows.findIndex(r => r.file === change.file);
      if (i >= 0) rows.splice(i, 1);
      if (!change.remove) rows.push(change);
      lock.writeJson(file, rows);
    }
    const active = rows.filter(r => r.state !== 'done' || now - Date.parse(r.at) <= 3 * 86400000);
    const line = r => '- ' + [small(r.cwd, 256), small(r.thread, 180), r.state, r.next || '—', r.at, r.questions.length ? '等用户决定' : '—'].join(' · ');
    const text = ['# ' + owner, ...active.map(line), '', '## 等用户决定', ...active.flatMap(r => r.questions.map(q => '- ' + small(r.thread) + ' · ' + q)), ''].join('\n');
    const save = (name, body) => {
      const dest = path.join(path.dirname(file), name);
      if (!fs.existsSync(dest) || fs.readFileSync(dest, 'utf8') !== body) lock.writeFileAtomic(dest, body);
    };
    save('overview.md', text);
    const old = rows.filter(r => !active.includes(r));
    if (old.length) save('overview.history.md', old.map(line).join('\n') + '\n');
    return { text, rows };
  });
}
function persist(file, d, oldOwner) {
  const archive = [];
  let bytes = Buffer.byteLength(render(d));
  const trim = (list, dest, prefix = '') => {
    const item = list.shift();
    bytes -= Buffer.byteLength(item) + 3;
    dest.push(prefix + item);
  };
  const questions = d.open.filter(q => /^\[user\]/i.test(q));
  while (d.log.length > 20) trim(d.log, archive);
  for (const k of ['log', 'index']) {
    while (d[k].length && bytes > 6140) trim(d[k], archive, headings[k === 'log' ? 5 : 3] + ' · ');
  }
  // Decisions and unresolved questions remain in the authoritative record, even if they fill the digest.
  const overflow = [];
  const digest = { ...d, decisions: [...d.decisions], open: [...d.open] };
  for (const k of ['decisions', 'open']) {
    let n = 0;
    while (digest[k].length && bytes > 6020) { trim(digest[k], overflow, headings[k === 'decisions' ? 1 : 4] + ' · '); n++; }
    if (n) digest[k].unshift('另有 ' + n + ' 条，见历史文档');
  }
  const text = render(digest);
  const history = historyFile(file);
  if (archive.length || overflow.length || d.overflow) {
    const marker = '\n## 完整条目\n';
    const old = fs.existsSync(history) ? fs.readFileSync(history, 'utf8').split(marker)[0] : '';
    lock.writeFileAtomic(history, old + archive.map(s => '- ' + s + '\n').join('') +
      (overflow.length ? marker + overflow.map(s => '- ' + s + '\n').join('') : ''));
  }
  d.overflow = overflow.length;
  lock.writeJson(metadata(file), d);
  lock.writeFileAtomic(file, text);
  if (oldOwner && oldOwner !== d.owner) overview(oldOwner, { file, remove: true });
  overview(d.owner, { file, cwd: d.cwd, thread: d.thread, state: d.state, next: d.next, at: d.at, questions, jobs: d.jobs });
  return text;
}
function record(job, state, report = '', summary = {}, source = '') {
  const file = location(job);
  return lock.withFileLock(file, () => {
    const d = lock.readJson(metadata(file), null) || { cwd: job.cwd, thread: job.request.isolated ? job.request.thread || job.id : job.request.thread || job.request.docThread || job.id,
      goal: initialGoal(String(job.request.originalGoal || job.request.task)), decisions: [], open: [], index: [], log: [], done: '', doing: '', next: '' };
    const oldOwner = d.owner;
    d.jobs ||= [];
    if (!d.jobs.includes(job.id)) d.jobs.push(job.id);
    d.active ||= {};
    d.owner = job.ownerLeader;
    d.at = new Date().toISOString();
    d.state = state;
    if (['queued', 'running', 'waking'].includes(state)) {
      d.active[job.id] = state;
      if (!d.doing || d.doing === 'queued') d.doing = state;
    } else {
      const u = parse(report) || {};
      summary ||= {};
      const handoff = state === 'handoff';
      d.done = small(u.status_done ?? summary.status ?? (handoff ? d.done : state));
      d.doing = small(u.status_doing ?? (handoff ? d.doing : state === 'parked' ? state : ''));
      d.next = small(u.status_next ?? summary.next_step ?? (handoff ? d.next : ''));
      if (state === 'done' && summary.status && summary.status !== 'done') d.state = summary.status;
      for (const s of u.decisions_add || []) if (small(s)) d.decisions.push(d.at.slice(0, 10) + ' · ' + job.id + ' · ' + small(s));
      const merge = (old, remove = [], add = []) => {
        const removed = new Set(remove.map(x => small(x)));
        return [...new Set([...old.filter(x => !removed.has(x)), ...add.map(x => small(x)).filter(Boolean)])];
      };
      d.index = merge(d.index, u.index_remove, u.index_add || [...(summary.key_files || []), ...(summary.run_ids || [])]);
      d.open = merge(d.open, u.open_resolve, u.open_add || (summary.decisions_needed || []).map(x => '[user] ' + x));
      if (state === 'parked' || state === 'handoff') d.active[job.id] = state;
      else delete d.active[job.id];
      d.state = Object.values(d.active).at(-1) || d.state;
      d.log.push(d.at + ' · ' + job.id + ' · ' + state + ' · ' + small(u.log || summary.next_step || source || state));
    }
    return persist(file, d, oldOwner);
  });
}
// The document is bookkeeping: a failure to write it never fails or loses the job itself.
function event(...args) {
  try { return record(...args); } catch { return ''; }
}
// The document as a prompt section, or '' while it only repeats the task of the job that is starting
// (a new thread or one-off: no earlier job, no log entry yet).
function forPrompt(job) {
  try {
    const file = location(job);
    const d = lock.readJson(metadata(file), null);
    if (!d || (!(d.log || []).length && (d.jobs || []).every(id => id === job.id))) return '';
    return '## Task document (kept by Relay for this line of work; read-only, change it only with your relay-task-update block)\n' +
      fs.readFileSync(file, 'utf8').replace(/^# .*\n\n?/, '');
  } catch { return ''; }
}
// A handoff note without its relay-task-update block (Relay has merged it into the document already).
const stripUpdate = note => String(note || '').replace(/^```relay-task-update[ \t]*\r?\n[\s\S]*?^```[ \t]*\r?$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
function resolve(owner, args) {
  let file;
  if (args.job_id) {
    const job = require('./jobs').read(args.job_id);
    if (job?.request) file = location(job);
  }
  const matches = lock.readJson(rowsFile(owner), []).filter(r => {
    if (args.job_id) return file ? r.file === file : r.jobs?.includes(args.job_id);
    return r.thread === args.thread && (!args.cwd || path.resolve(args.cwd) === r.cwd);
  });
  if (matches.length !== 1) throw Error(matches.length ? 'Specify cwd or job_id to select the project.' : 'No matching task document for this leader.');
  return matches[0].file;
}
function read(file, history = false) {
  if (!history) return fs.readFileSync(file, 'utf8');
  return fs.existsSync(historyFile(file)) ? fs.readFileSync(historyFile(file), 'utf8') : '暂无历史记录';
}
function note(owner, args) {
  const file = resolve(owner, args);
  return lock.withFileLock(file, () => {
    const d = lock.readJson(metadata(file), null);
    if (!d || d.owner !== owner) throw Error('Task owner changed.');
    if (typeof args.text !== 'string' || !args.text.trim()) throw Error('Provide note text.');
    d.at = new Date().toISOString();
    if (args.section === 'goal') d.goal = small(args.text, 1536);
    else if (args.section === 'open') d.open = [...new Set([...d.open, small(args.text)])];
    else if (args.section === 'decisions') d.decisions.push(d.at.slice(0, 10) + ' · ' + owner + ' · ' + small(args.text));
    else throw Error('Unknown task section.');
    return persist(file, d);
  });
}
module.exports = { location, instructions, event, forPrompt, stripUpdate, overview, read, note, resolve };
