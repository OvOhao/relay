'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const day = 86400000;
const labels = { running: '运行中', queued: '排队中', parked: '已暂停', failed: '失败', blocked: '受阻', partial: '部分完成', done: '已完成', waking: '唤醒中', handoff: '交接中', cancelled: '已取消', wake_overdue: '唤醒逾期' };
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const wording = q => q.replace(/^\[user\]\s*/i, '');
function tokens(q) {
  const normalized = wording(q).normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, ' ').trim();
  return new Set(Array.from(segmenter.segment(normalized)).filter(x => x.isWordLike).map(x => x.segment));
}
function similar(a, b) {
  const overlap = [...a].filter(x => b.has(x)).length;
  return overlap > 0 && overlap / (a.size + b.size - overlap) >= 0.8;
}
// Keep each exact spelling so resolving an id clears every alias from the task document.
function decisions(file, questions, previous = []) {
  const groups = [];
  for (const q of questions) {
    const words = tokens(q);
    let group = groups.find(g => g.aliases.includes(q) || similar(g.words, words));
    if (!group) {
      const prior = previous.find(g => g.aliases.includes(q) || similar(tokens(g.question), words));
      const id = prior?.id || 'D' + crypto.createHash('sha256').update(file + '\0' + q).digest('hex').slice(0, 9);
      group = groups.find(g => g.id === id) || { id, aliases: [] };
      if (!groups.includes(group)) groups.push(group);
    }
    group.words = words;
    group.question = q;
    group.aliases.push(q);
  }
  return groups.map(({ words, ...group }) => group);
}
// A review packet (a cwd at or below a `review_packets` folder) belongs to the nearest project root above that folder,
// or, with none on disk, to <project> in <project>/<area>/review_packets. Cached: the panel asks every few seconds.
const packetProjects = new Map();
function project(cwd) {
  const parent = cwd.match(/^(.+?)[/\\]review_packets(?:[/\\]|$)/)?.[1];
  if (!parent) return cwd;
  if (!packetProjects.has(cwd)) packetProjects.set(cwd, projectRoot(parent) || parent.match(/^(.+)[/\\][^/\\]+$/)?.[1] || cwd);
  return packetProjects.get(cwd);
}
function projectRoot(dir) {
  // A relative path would be looked up from Relay's own folder.
  if (!path.isAbsolute(dir)) return null;
  for (;;) {
    if (['.git', path.join('.relay', 'project.json')].some(f => fs.existsSync(path.join(dir, f)))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}
function local(at) {
  const d = new Date(at);
  const pad = n => String(n).padStart(2, '0');
  return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}
function compact(s) {
  const chars = [...String(s || '—').replace(/\s+/g, ' ').trim()];
  if (chars.length <= 70) return chars.join('');
  const cut = chars.slice(0, 69).join('');
  // Back off to a word boundary, but not so far that a long path or URL swallows most of the line.
  const word = /\w$/.test(cut) && /\w/.test(chars[69]) ? cut.replace(/\s+\S*$/, '') : cut;
  return ([...word].length >= 50 ? word : cut).trimEnd() + '…';
}
// The digest uses its own labels. The panel translates the key in the current language.
function actionFlags(related, now, overdue = 'wake_overdue') {
  const jobs = require('./jobs');
  return [...new Set(related.flatMap(j => [...jobs.needsAction(j), ...(jobs.isOverdue(j, now) ? [overdue] : [])]))];
}
function render(rows, now, all = false) {
  const jobs = require('./jobs');
  const records = new Map(jobs.listLight().map(j => [j.id, j]));
  const projects = new Map();
  const totals = { active: 0, done: 0, failed: 0, questions: 0 };
  for (const r of [...rows].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))) {
    const key = project(r.cwd);
    if (!projects.has(key)) projects.set(key, { action: [], active: [], done: [], older: [], questions: [] });
    const p = projects.get(key);
    const related = (r.jobs || []).map(id => records.get(id)).filter(Boolean);
    const flags = actionFlags(related, now, labels.wake_overdue);
    const end = Date.parse(r.stateAt || r.at);
    const recent = now - end <= day;
    const qs = (r.decisions || decisions(r.file, r.questions || [])).filter(g =>
      all || r.state !== 'done' || now - end <= 3 * day || Date.parse(g.at) > end);
    if (qs.length) p.questions.push({ r, qs });
    totals.questions += qs.length;
    const active = ['running', 'queued', 'parked', 'waking', 'handoff'].includes(r.state);
    if (active) totals.active++;
    if (r.state === 'done' && recent) totals.done++;
    if (r.state === 'blocked' || (recent && r.state === 'failed')) totals.failed++;
    let section;
    if (flags.length || r.state === 'blocked' || (r.state === 'failed' && recent) || (r.state === 'partial' && (r.next || qs.length))) section = 'action';
    else if (active) section = 'active';
    else if (r.state === 'done' && recent) section = 'done';
    else if (all) section = 'older';
    if (!section) continue;
    const wake = related.findLast(j => j.state === 'parked')?.wakeAt || r.wakeAt;
    const state = (labels[r.state] || r.state) + (r.state === 'parked' && wake ? '（唤醒 ' + local(wake) + '）' : '');
    const next = [...flags, r.next].filter(Boolean).join(' · ');
    p[section].push({ r, line: '- ' + [r.thread, state, compact(next), local(r.at)].join(' · ') });
  }
  for (const p of projects.values()) p.done.sort((a, b) => Date.parse(b.r.stateAt || b.r.at) - Date.parse(a.r.stateAt || a.r.at));
  const header = '进行中 ' + totals.active + ' · 等你决定 ' + totals.questions + ' · 今天完成 ' + totals.done + ' · 失败/受阻 ' + totals.failed;
  function lines(collapse) {
    const out = [{ line: header }];
    const add = line => out.push({ line });
    for (const [name, p] of projects) {
      if (!(p.action.length || p.active.length || p.done.length || p.older.length)) continue;
      add('\n## ' + path.basename(name));
      for (const [k, title] of [['action', '需要处理'], ['active', '进行中'], ['done', '今天完成'], ['older', '历史']]) {
        if (!p[k].length) continue;
        add('### ' + title + (k === 'done' ? ' ' + p.done.length : ''));
        out.push(...(k === 'done' && !all ? p.done.slice(0, collapse ? 0 : 3) : p[k]));
      }
    }
    if (totals.questions) out.push({ line: '\n## 等你决定', heading: true });
    for (const [name, p] of projects) {
      if (!p.questions.length) continue;
      out.push({ line: '### ' + path.basename(name), heading: true });
      for (const { r, qs } of p.questions) {
        out.push({ line: r.thread, r, heading: true });
        for (const g of qs) out.push({ line: '- ' + g.id + ' · ' + wording(g.question), r });
      }
    }
    return out;
  }
  const join = out => out.map(x => x.line).join('\n') + '\n';
  let out = lines(false);
  if (!all && Buffer.byteLength(join(out)) > 6144) {
    out = lines(true);
    const hint = '更多条目请用 relay_overview {"all":true} 查看。';
    let bytes = Buffer.byteLength(hint + '\n');
    const limit = out.findIndex(x => (bytes += Buffer.byteLength(x.line + '\n')) > 6144);
    if (limit >= 0) out.length = limit;
    // A cut must not leave a project or thread name with none of its decisions under it.
    while (out.length > 1 && out.at(-1).heading) out.pop();
    out.push({ line: hint });
  }
  return { text: join(out), visible: [...new Set(out.map(x => x.r).filter(Boolean))] };
}
function cardStatus(state, at, now, flagged, hasQuestions, next) {
  if (flagged || state === 'blocked' || (state === 'failed' && now - at <= day) ||
      (state === 'partial' && (next || hasQuestions))) return 'action';
  if (hasQuestions) return 'decision';
  if (state === 'running') return 'running';
  if (state === 'parked') return 'parked';
  if (['queued', 'waking', 'handoff'].includes(state)) return 'queued';
  if (state === 'done') return new Date(at).toDateString() === new Date(now).toDateString() ? 'today' : 'older';
  return null;
}
function panelCard(r, records, now) {
  const related = (r.jobs || []).map(id => records.get(id)).filter(Boolean);
  const job = related.findLast(j => j.state === r.state) || related.at(-1) || {};
  const flags = actionFlags(related, now);
  const end = Date.parse(r.stateAt || r.at);
  // Same rule as the digest (render): a thread done more than 3 days ago keeps only the questions asked after it ended.
  const questions = (r.decisions || decisions(r.file, r.questions || [])).filter(g =>
    r.state !== 'done' || now - end <= 3 * day || Date.parse(g.at) > end).map(g => ({ id: g.id, text: wording(g.question) }));
  const status = cardStatus(r.state, end, now, flags.length, questions.length, r.next);
  if (!status) return null;
  const hash = value => crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);
  const dir = project(r.cwd);
  // The goal is often a whole brief: the card needs only its opening, and the panel polls this every few seconds.
  const cut = (s, n) => { const c = [...String(s || '')]; return c.length <= n ? c.join('') : c.slice(0, n - 1).join('').trimEnd() + '…'; };
  return { id: hash(r.file), projectId: hash(dir), project: path.win32.basename(dir), thread: r.thread,
    title: cut(job.title || r.title || r.goal || r.thread, 160), status, at: Date.parse(r.at), wakeAt: job.wakeAt || r.wakeAt || null,
    account: job.account || r.account || '', agent: job.provider || r.agent || '', doing: r.doing || '', next: r.next || '',
    goal: cut(r.goal, 400), questions, flags, log: (r.log || []).slice(-3), jobs: r.jobs || [] };
}
module.exports = { decisions, render, cardStatus, panelCard };
