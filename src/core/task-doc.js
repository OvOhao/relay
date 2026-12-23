'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');
const memory = require('./memory');
const lock = require('./fslock');

const leaderOverview = require('./leader-overview');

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
const overflowMarker = '\n## 完整条目\n';
// Each update can archive several lines together. Older archives have no update boundaries,
// so count each legacy bullet once. The overflow section belongs to the current document.
function trimHistory(text, keep) {
  const at = text.indexOf(overflowMarker);
  const archive = at < 0 ? text : text.slice(0, at);
  if (!archive.startsWith('- ') && !archive.startsWith('### ')) return text;
  const versions = archive.split(/(?=^### )/m);
  const legacy = versions[0].startsWith('- ') ? versions.shift().split(/(?=^- )/m) : [];
  return legacy.concat(versions).slice(-keep).join('') + text.slice(archive.length);
}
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
    const result = leaderOverview.render(rows, now);
    const save = (name, body) => {
      const dest = path.join(path.dirname(file), name);
      if (!fs.existsSync(dest) || fs.readFileSync(dest, 'utf8') !== body) lock.writeFileAtomic(dest, body);
    };
    save('overview.md', result.text);
    const old = rows.filter(r => r.state === 'done' && now - Date.parse(r.stateAt || r.at) > 86400000);
    if (old.length || fs.existsSync(path.join(path.dirname(file), 'overview.history.md'))) {
      save('overview.history.md', leaderOverview.render(old, now, true).text);
    }
    return { ...result, rows };
  });
}
function questionGroups(file, d) {
  return d.questionGroups || leaderOverview.decisions(file, d.open.filter(q => /^\[user\]/i.test(q)));
}
function persist(file, d, oldOwner, opened = []) {
  const archive = [];
  let bytes = Buffer.byteLength(render(d));
  const trim = (list, dest, prefix = '') => {
    const item = list.shift();
    bytes -= Buffer.byteLength(item) + 3;
    dest.push(prefix + item);
  };
  const questions = d.open.filter(q => /^\[user\]/i.test(q));
  const previous = d.questionGroups || [];
  d.questionGroups = leaderOverview.decisions(file, questions, previous);
  const priorDates = new Map(previous.map(g => [g.id, g.at]));
  for (const g of d.questionGroups) g.at = g.aliases.some(q => opened.includes(q)) ? d.at : priorDates.get(g.id);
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
    const old = fs.existsSync(history) ? fs.readFileSync(history, 'utf8').split(overflowMarker)[0] : '';
    const version = archive.length ? '### ' + d.at + '\n' + archive.map(s => '- ' + s + '\n').join('') : '';
    lock.writeFileAtomic(history, old + version +
      (overflow.length ? overflowMarker + overflow.map(s => '- ' + s + '\n').join('') : ''));
  }
  d.overflow = overflow.length;
  lock.writeJson(metadata(file), d);
  lock.writeFileAtomic(file, text);
  if (oldOwner && oldOwner !== d.owner) overview(oldOwner, { file, remove: true });
  overview(d.owner, { file, cwd: d.cwd, thread: d.thread, state: d.state, next: d.next, doing: d.doing, goal: d.goal, title: d.title, account: d.account, agent: d.agent, log: d.log.slice(-3), at: d.at, questions, decisions: d.questionGroups, stateAt: d.stateAt, wakeAt: d.wakeAt, jobs: d.jobs });
  return text;
}
function record(job, state, report = '', summary = {}, source = '') {
  const file = location(job);
  return lock.withFileLock(file, () => {
    const d = lock.readJson(metadata(file), null) || { cwd: job.cwd, thread: job.request.isolated ? job.request.thread || job.id : job.request.thread || job.request.docThread || job.id,
      goal: initialGoal(String(job.request.originalGoal || job.request.task)), decisions: [], open: [], index: [], log: [], done: '', doing: '', next: '' };
    d.questionGroups = questionGroups(file, d);
    const oldOwner = d.owner;
    d.jobs ||= [];
    if (!d.jobs.includes(job.id)) d.jobs.push(job.id);
    d.active ||= {};
    d.owner = job.ownerLeader;
    d.title = job.title || job.request.title || d.goal;
    d.account = job.account || '';
    d.agent = job.provider || job.request.agent || 'claude';
    d.at = new Date().toISOString();
    d.stateAt = d.at;
    d.wakeAt = job.wakeAt;
    let opened = [];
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
      opened = (u.open_add || (summary.decisions_needed || []).map(x => '[user] ' + x)).map(x => small(x));
      const resolved = new Set((u.open_resolve || []).map(q => small(q)));
      if (resolved.size) {
        for (const g of d.questionGroups) if (g.aliases.some(q => resolved.has(q))) {
          for (const q of g.aliases) resolved.add(q);
        }
      }
      d.open = merge(d.open, [...resolved, ...opened], opened);
      if (state === 'parked' || state === 'handoff') d.active[job.id] = state;
      else delete d.active[job.id];
      d.state = Object.values(d.active).at(-1) || d.state;
      d.log.push(d.at + ' · ' + job.id + ' · ' + state + ' · ' + small(u.log || summary.next_step || source || state));
    }
    return persist(file, d, oldOwner, opened);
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
    d.stateAt ||= d.at;
    d.at = new Date().toISOString();
    d.questionGroups = questionGroups(file, d);
    if (args.section === 'goal') d.goal = small(args.text, 1536);
    else if (args.section === 'open') d.open = [...new Set([...d.open.filter(q => q !== small(args.text)), small(args.text)])];
    else if (args.section === 'decisions') d.decisions.push(d.at.slice(0, 10) + ' · ' + owner + ' · ' + small(args.text));
    else throw Error('Unknown task section.');
    return persist(file, d, null, args.section === 'open' ? [small(args.text)] : []);
  });
}
function overviewTool(owner, args) {
  if (args.resolve !== undefined && (!Array.isArray(args.resolve) || !args.resolve.every(x => typeof x === 'string'))) throw Error('resolve requires decision ids.');
  const ids = new Set(args.resolve || []);
  if (ids.size || args.resolve_thread) {
    const rows = lock.readJson(rowsFile(owner), []);
    const threadFile = args.resolve_thread && resolve(owner, { thread: args.resolve_thread, cwd: args.cwd });
    const targets = new Map();
    const found = new Set();
    for (const r of rows) {
      const groups = r.decisions || leaderOverview.decisions(r.file, r.questions);
      const selected = groups.filter(g => ids.has(g.id) || r.file === threadFile);
      if (selected.length) targets.set(r.file, new Set(selected.map(g => g.id)));
      for (const g of selected) found.add(g.id);
    }
    for (const id of ids) if (!found.has(id)) throw Error('未找到待决定项 ' + id);
    // Writers always lock the document before its overview. Recheck ownership and ids under that lock.
    for (const [file, selected] of targets) lock.withFileLock(file, () => {
      const d = lock.readJson(metadata(file), null);
      if (d?.owner !== owner) throw Error('Task owner changed.');
      const groups = questionGroups(file, d);
      const closing = groups.filter(g => selected.has(g.id));
      if (!closing.length) return;
      const aliases = new Set(closing.flatMap(g => g.aliases));
      d.stateAt ||= d.at;
      d.at = new Date().toISOString();
      d.open = d.open.filter(q => !aliases.has(q));
      for (const g of closing) d.open.push(['[已解决]', g.id, d.at.slice(0, 10), g.question, small(args.note)].filter(Boolean).join(' · '));
      persist(file, d);
    });
  }
  const result = overview(owner);
  return args.all === true ? leaderOverview.render(result.rows, Date.now(), true).text : result.text;
}
// Older indexes stored the goal and changelog only in the task metadata. The panel asks every few seconds: a metadata
// file is parsed again only when its mtime or size changed.
const metaCache = new Map();
function cachedMetadata(file) {
  let st;
  try { st = fs.statSync(file); } catch { metaCache.delete(file); return {}; }
  const hit = metaCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.d;
  const d = lock.readJson(file, {});
  metaCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, d });
  return d;
}
function panelThreads(owner, records, now = Date.now()) {
  return lock.readJson(rowsFile(owner), []).map(row => {
    const detail = row.log ? row : { ...cachedMetadata(metadata(row.file)), ...row, decisions: row.decisions };
    return leaderOverview.panelCard(detail, records, now);
  }).filter(Boolean).sort((a, b) => b.at - a.at);
}
module.exports = { panelThreads, location, instructions, event, forPrompt, stripUpdate, overview, overviewTool, read, note, resolve, trimHistory };
