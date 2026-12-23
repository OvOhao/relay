'use strict';
const { cleanThen } = require('./followup');

function compile(args) {
  if (args.steps == null && args.dialogue == null) return { args };
  if ([args.steps, args.dialogue, args.then].filter(x => x != null).length !== 1) throw Error('Choose one of steps, dialogue and then.');
  let steps = args.steps;
  let dialogue;
  if (args.dialogue != null) {
    const d = args.dialogue;
    if (!Array.isArray(d.participants) || d.participants.length !== 2 || !Number.isInteger(d.rounds) || d.rounds < 1 || d.rounds > 6 ||
        !['agree', 'rounds'].includes(d.stop_when ?? 'agree') || typeof d.task !== 'string' || !d.task.trim()) throw Error('Dialogue needs two participants, a task and 1–6 rounds.');
    const pair = d.participants.map(p => {
      if (!p || !['claude', 'codex'].includes(p.agent) || typeof p.role !== 'string' || !p.role.trim()) throw Error('Each participant needs an agent and role.');
      const read_only = p.read_only ?? d.read_only ?? true;
      if (typeof read_only !== 'boolean' || (!read_only && ![p.scope, p.write_paths].some(a => Array.isArray(a) && a.some(s => typeof s === 'string' && s.trim())))) throw Error('Writing participants need scope or write_paths.');
      return { agent: p.agent, model: p.model, effort: p.effort, scope: p.scope, write_paths: p.write_paths, read_only, on: 'success', title: p.role,
        task: [d.task, 'Role: ' + p.role, 'Include SUMMARY: <one line>. End with AGREE or DISAGREE: <one line>.'].join('\n') };
    });
    steps = Array.from({ length: d.rounds * 2 }, (_, i) => pair[i % 2]);
    args = { cwd: args.cwd, account: args.account, account_fallback: args.account_fallback, force: args.force, priority: args.priority, context: args.context, deadline_min: args.deadline_min, on_deadline: args.on_deadline, ...steps.shift() };
    dialogue = { roles: d.participants.map(p => p.role), stop: d.stop_when ?? 'agree', turn: 0, summary: '', positions: [] };
  } else if (!Array.isArray(steps) || !steps.length || steps.length > 6) throw Error('steps must contain 1–6 follow-ups.');
  const cleaned = steps.map(s => {
    const c = cleanThen({ ...s, on: s?.on ?? 'success' });
    if (c.error) throw Error(c.error);
    return { ...c.then, title: c.then.title || c.then.task.trim().slice(0, 60) };
  });
  return { args: { ...args, then: cleaned[0] }, remaining: cleaned.slice(1), dialogue };
}

function recordTurn(d, out) {
  const report = String(out.report || '').trim();
  const lines = report.split(/\r?\n/);
  // the last non-empty line, without Markdown emphasis or a closing full stop: "**AGREE**" and "AGREE." count
  const bare = (l) => String(l || '').trim().replace(/[*_`]/g, '').trim();
  const verdict = bare(lines.filter(l => l.trim()).at(-1)).replace(/^(AGREE)\.$/i, '$1');
  const agreed = !!out.ok && /^AGREE$/i.test(verdict);
  const summary = bare(lines.findLast(l => /^SUMMARY:/i.test(bare(l)))).slice(8).trim();
  const positions = [...d.positions];
  positions[d.turn % 2] = { role: d.roles[d.turn % 2], agreed, summary: summary.slice(0, 2000),
    disagreement: agreed ? '' : verdict.match(/^DISAGREE:\s*(.+)/i)?.[1]?.slice(0, 2000) || 'No valid decision' };
  const consensus = agreed && d.positions[(d.turn + 1) % 2]?.agreed === true;
  return { next: { ...d, turn: d.turn + 1, positions, summary: [d.summary, summary].filter(Boolean).join('\n').slice(-2000) },
    input: report.length > 8000 ? report.slice(0, 5997) + '\n…\n' + report.slice(-2000) : report, stop: consensus && d.stop === 'agree',
    result: { rounds: Math.ceil((d.turn + 1) / 2), positions, agreed_points: consensus ? [...new Set(positions.map(p => p.summary).filter(Boolean))] : [],
      open_disagreements: positions.map(p => p.disagreement).filter(Boolean) } };
}
module.exports = { compile, recordTurn };
