'use strict';
// Account views served with ui/app.js. Keep the panel's existing controls for ordinary accounts.
Object.assign(T.zh, {
  weekly_pacing: '每周限流',
  weekly_pacing_tip: '开启时，本周额度不足会减少并行任务。关闭时，按账号上限接任务，直到额度用完。',
  weekly_pacing_off: '每周限流已关闭',
  paced: n => `限流中：最多 ${n} 个`,
  usage_all: '本周（所有模型）',
  usage_pace: pct => `已过 ${pct}% 的时间`,
  usage_day: (day, days) => `第 ${day} 天，共 ${days} 天`,
  model_week: '各模型周用量',
  running_count: n => `${n} 运行`, parked_count: n => `${n} 暂停`, queued_count: n => `${n} 排队`,
  job_limit: n => `上限 ${n}`, job_queued: '排队中', job_paused: '暂停', job_elapsed: '已运行',
  job_wake: time => `暂停 · ${time} 唤醒`,
  leader_seen: time => `上次连接 ${time}`, leader_unseen: '尚未连接',
  health_week: '最近 7 天的健康检查',
  duplicate_login: name => `与 ${name} 登录相同，不接新任务`,
  duplicate_wait: '请等任务完成后再移除',
  remove_duplicate: '移除重复项',
  confirm_remove: name => `仅从 Relay 的账号列表移除 ${name}，保留本机的账号文件夹和登录信息。`,
});
Object.assign(T.en, {
  weekly_pacing: 'Weekly pacing',
  weekly_pacing_tip: 'When on, run fewer jobs in parallel as weekly quota runs low. When off, use the account’s maximum until quota runs out.',
  weekly_pacing_off: 'Weekly pacing off',
  paced: n => `Weekly pacing · up to ${n} ${n === 1 ? 'job' : 'jobs'}`,
  usage_all: 'Week (all models)',
  usage_pace: pct => `${pct}% of window elapsed`,
  usage_day: (day, days) => `Day ${day} of ${days}`,
  model_week: 'Weekly by model',
  running_count: n => `${n} running`, parked_count: n => `${n} parked`, queued_count: n => `${n} queued`,
  job_limit: n => `cap ${n}`, job_queued: 'Queued', job_paused: 'Parked', job_elapsed: 'Elapsed',
  job_wake: time => `Parked · wakes ${time}`,
  leader_seen: time => `Last seen ${time}`, leader_unseen: 'Never connected',
  health_week: 'Health checks in the last 7 days',
  duplicate_login: name => `Duplicate of ${name} · no new jobs`,
  duplicate_wait: 'Wait for running jobs to finish before removing',
  remove_duplicate: 'Remove duplicate',
  confirm_remove: name => `Remove ${name} from Relay’s account list and keep the local folder and saved sign-in.`,
});

// Compare the two percentages at the time of the reading, even if a later refresh failed.
function windowProgress(row, at) {
  if (row.elapsedMin != null && row.windowMin > 0) return row.elapsedMin / row.windowMin;
  const duration = row.windowDays ? row.windowDays * 86400 : row.windowMins * 60;
  if (duration > 0 && row.resetsAt && at) {
    const fraction = 1 - (row.resetsAt - at / 1000) / duration;
    if (fraction >= 0 && fraction <= 1) return fraction;
  }
  // "Day 2" means one complete day. Without a reset we only know the start of that day.
  return row.day > 0 && row.windowDays > 0 ? (row.day - 1) / row.windowDays : null;
}

const standardUsageBlock = usageBlock;
usageBlock = function (a, where) {
  const u = a.usage;
  const models = [];
  for (const r of u?.others || []) {
    const match = /^Current week\s*\((.+)\)$/i.exec(r.label);
    if (match && r.pct > 0) models.push(`${match[1]} ${r.pct}%`);
  }
  const note = models.length ? h('div', { class: 'u-models' }, `${t('model_week')} · ${models.join(' · ')}`) : null;
  if (!u?.week && !u?.session) {
    const fallback = standardUsageBlock(a, where);
    return note ? h('div', {}, fallback, note) : fallback;
  }
  const row = (kind, name, r) => {
    if (!r) return null;
    const pct = Math.min(100, Math.max(0, r.pct));
    const grow = fresh(`${where}:${a.name}:${kind}`, onScreen(where));
    const elapsed = windowProgress(r, a.usageAt);
    const pace = elapsed == null ? null : Math.min(100, Math.max(0, elapsed * 100));
    const detail = [r.day ? t('usage_day', r.day, r.windowDays) : '', pace == null ? '' : t('usage_pace', Math.round(pace))].filter(Boolean).join(' · ');
    const label = kind === 'week' ? t('usage_all') : name;
    const reset = r.resetsAt ? fmtTime(r.resetsAt) : r.resetsText;
    return h('div', { class: `u-row ${kind}`, 'data-key': kind },
      h('span', { class: 'u-k', title: label }, name),
      h('span', { class: 'u-bar', role: 'progressbar', title: detail || label, 'aria-label': label,
        'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct), 'aria-valuetext': detail ? `${pct}% · ${detail}` : null },
        h('i', { class: `${pct >= 90 ? 'hot' : pct >= 70 ? 'warm' : ''} ${grow ? 'grow' : ''}`.trim(), style: { '--p': String(pct / 100) } }),
        pace == null ? null : h('span', { class: 'u-pace', style: { left: `${pace}%` } })),
      h('span', { class: 'u-pct num', 'data-count': grow && Number.isInteger(pct) ? String(pct) : null }, `${pct}%`),
      h('span', { class: 'u-reset', title: reset }, reset ? t('resets_at', reset) : ''));
  };
  return h('div', { class: 'usage' }, row('week', t('usage_wk'), u.week), row('session', t('usage_5h'), u.session), note);
};

const standardWorkerControls = workerControls;
workerControls = function (a) {
  const row = standardWorkerControls(a);
  if (!row || a.desktop || a.role === 'leader') return row;
  const toggle = switchBtn(a.weeklyPacing !== false, 'weekly-pacing', t('weekly_pacing'), a.name);
  row.querySelector('[data-act="takes-jobs"]').after(
    h('span', { class: 'weekly-pacing', title: t('weekly_pacing_tip') }, t('weekly_pacing'), toggle));
  return row;
};
ACT['weekly-pacing'] = guard(el => {
  const a = nameOf(el);
  if (a) return api('/api/accounts/weekly-pacing', { name: a.name, on: a.weeklyPacing === false });
});

const standardStatusLine = statusLine;
statusLine = function (a) {
  const n = a.work?.length || 0;
  const parked = a.parked?.length || 0;
  const waiting = a.queued?.length || 0;
  const counts = [t('running_count', n), parked && t('parked_count', parked), waiting && t('queued_count', waiting)].filter(Boolean).join(' · ');
  const summary = a.cap ? `${counts} / ${t('job_limit', a.cap.cap)}` : counts;
  if (!n && (parked || waiting) && (a.status === 'limited' || a.status === 'login')) {
    return [standardStatusLine({ ...a, parked: [] }), h('div', { class: 'hint' }, summary)];
  }
  const line = !n && !parked && !waiting ? standardStatusLine(a)
    : h('div', { class: `status job-counts s-${n ? 'working' : 'ready'}`, title: a.cap ? t('cap_title', a.cap) : null },
      h('i', { class: 'dot' }), h('span', {}, summary));
  if (a.cap && a.weeklyPacing === false) line.setAttribute('title', t('weekly_pacing_off'));
  else if (a.cap && a.cap.cap < a.cap.max) line.append(h('span', { class: 'badge warn' }, t('paced', a.cap.cap)));
  return line;
};

function fmtElapsed(startedAt) {
  const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const two = n => String(n).padStart(2, '0');
  const hours = Math.floor(seconds / 3600);
  return `${hours ? hours + ':' : ''}${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
}
// Use the panel's visible-only timer so elapsed clocks keep moving between progress events.
const standardTick = tick;
tick = function () {
  standardTick();
  document.querySelectorAll('[data-started]').forEach(el => { el.textContent = fmtElapsed(Number(el.dataset.started)); });
};

ICONS.pause = '<path d="M8 5v14M16 5v14" stroke-width="3.5"/>';
acctJobs = function (a) {
  const items = [];
  for (const j of a.work || []) {
    const progress = j.lastLine && liveLine(j.lastLine).text;
    const title = j.title || j.project;
    items.push(h('li', { class: 'aj run', 'data-key': `aw-${j.id}`, title: [title, j.project, j.lastLine].filter(Boolean).join('\n') },
      h('i', { class: 'dot' }), h('span', { class: 'aj-t' }, title, progress ? h('span', { class: 'aj-s' }, ` · ${progress}`) : null),
      j.startedAt ? h('time', { class: 'aj-s', 'data-started': j.startedAt, title: t('job_elapsed') }, fmtElapsed(j.startedAt)) : null));
  }
  for (const j of a.parked || []) {
    // A completed manual check can park the same job again. Keep its report on the
    // paused row instead of showing a second, apparently completed job.
    const check = a.checks?.find(c => c.id === j.id);
    const wake = j.wakeAt ? t('job_wake', fmtTime(j.wakeAt / 1000)) : t('job_paused');
    const title = j.title || j.project;
    const report = check?.state === 'done';
    const label = report ? `${title} · ${check.short || t('check_open')}`
      : check ? t(check.state === 'waiting' ? 'check_waiting' : 'checking', title) : title;
    items.push(h('li', { class: `aj parked${j.overdueMin ? ' overdue' : ''}`, 'data-key': `ap-${j.id}`,
      title: [title, check?.note, j.overdueMin ? t('wake_overdue_tip', j.overdueMin) : t('parked_tip')].filter(Boolean).join('\n') },
      icon('pause', 'ic xs'), j.overdueMin ? h('span', { class: 'badge warn' }, t('wake_overdue')) : null, localTag(j.local),
      h('span', { class: 'aj-s' }, wake),
      report ? h('button', { class: 'aj-btn', type: 'button', 'data-act': 'check-report', 'data-id': j.id, title: `${label}\n${t('check_open')}` },
        h('span', { class: 'aj-t' }, label)) : h('span', { class: 'aj-t' }, label)));
  }
  for (const j of a.queued || []) {
    items.push(h('li', { class: 'aj queued', 'data-key': `aq-${j.id}`, title: j.title || j.project },
      icon('clock', 'ic xs'), h('span', { class: 'aj-s' }, t('job_queued')), h('span', { class: 'aj-t' }, j.title || j.project)));
  }
  return items.length ? h('ul', { class: 'acct-jobs' }, items) : null;
};

healthLine = function (a) {
  if (!a.worker || isCodex(a)) return null;
  const view = a.health;
  if (!view && !a.healthBusy) return null;
  const detail = (view?.projects || []).map(p => `${p.root} · ${p.status} · ${fmtTime(p.at / 1000)}`);
  const title = [t('health_week'), view?.summary, ...detail].filter(Boolean).join('\n');
  const state = a.healthBusy ? 'busy' : view.hasProblems ? 'bad' : view.pending ? 'pending' : view.limited ? 'limited' : 'ok';
  const glyph = { busy: 'refresh', bad: 'alert', pending: 'info', limited: 'info', ok: 'check' }[state];
  const others = a.healthBusy ? '' : view.others;
  const text = a.healthBusy ? t('health_checking') : t('health_bad', view.summary.slice(0, view.summary.length - others.length));
  return h('div', { class: `acct-health ${state}`, 'data-key': `ah-${a.name}`, title },
    icon(glyph, 'ic xs'), h('span', { class: 'aj-t' }, text), others ? h('span', { class: 'aj-s' }, others) : null);
};

// Show a duplicate as a compact registry entry. Its running jobs stay visible under their original name.
const standardAccountCard = accountCard;
accountCard = function (a, options) {
  if (options?.overview && a.duplicateOf) a = acctOf(a.duplicateOf) || a;
  if (!a.duplicateOf) return standardAccountCard(a, options);
  return h('article', { class: 'card acct', 'data-key': `a-${a.name}` },
    h('div', { class: 'acct-head' }, icon('info'),
      h('div', { class: 'acct-id' },
        h('div', { class: 'email selectable', title: a.label }, a.name),
        h('div', { class: 'hint' }, t('duplicate_login', a.duplicateOf))),
      h('button', { class: 'btn sm', type: 'button', 'data-act': 'remove-duplicate', 'data-name': a.name,
        disabled: a.active, title: a.active ? t('duplicate_wait') : t('confirm_remove', a.name) }, t('remove_duplicate'))),
    acctJobs(a));
};
ACT['remove-duplicate'] = guard(el => {
  const a = nameOf(el);
  if (a?.duplicateOf && !a.active) return api('/api/accounts/remove', { name: a.name, duplicateOf: a.duplicateOf });
});

// Only order the visible cards. Keep the registry order for dispatch, setup and the scheduler.
function accountRows(accounts, leaders = []) {
  const external = leaders.filter(l => !l.automatic && !accounts.some(a => a.name === l.name));
  const rank = a => a.desktop ? 0 : a.role === 'leader' ? 1 : isCodex(a) ? 3 : 2;
  return [...accounts, ...external.map(l => ({ ...l, role: 'leader', external: true }))]
    .sort((a, b) => rank(a) - rank(b));
}

// External leaders dispatch work but have no local worker login, usage or worker controls.
function externalLeaderCard(l) {
  return h('article', { class: 'card acct', 'data-key': `leader-${l.name}` },
    h('div', { class: 'acct-head' }, icon('monitor'),
      h('div', { class: 'acct-id' },
        h('div', { class: 'acct-line' },
          h('span', { class: 'email selectable', title: l.name }, l.name),
          h('span', { class: 'tag accent' }, t('leader_tag')), h('span', { class: 'tag' }, l.provider)),
        h('div', { class: 'hint' }, l.lastSeen ? t('leader_seen', fmtTime(l.lastSeen / 1000)) : t('leader_unseen')))));
}

accountsPanel = function () {
  const rows = accountRows(S.accounts, S.leaders);
  return [
    h('section', { class: 'section', 'aria-labelledby': 'h-accts' },
      h('div', { class: 'section-head' }, h('h2', { class: 'label', id: 'h-accts' }, t('accounts')), h('span', { class: 'count num' }, String(rows.length)),
        h('button', { class: 'icon-btn sm push', type: 'button', 'data-act': 'refresh', 'aria-label': t('refresh_usage'), title: t('refresh_usage') }, icon('refresh'))),
      h('div', { class: 'stack' }, rows.map(a => a.external ? externalLeaderCard(a) : accountCard(a))),
      h('button', { class: 'add-row', type: 'button', 'data-act': 'add' }, icon('plus', 'ic sm'), t('add_account'))),
  ];
};
