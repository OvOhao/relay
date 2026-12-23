'use strict';
// ssh for write-capable Codex jobs (settings.codexSsh): ~/.ssh readable and the network on, only when asked for;
// the preflight skips its ~/.ssh probe then, and the post-run check accepts ~/.ssh only for such a job.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');
const FAKE_CLAUDE = path.join(__dirname, 'fake-claude.js');
const FAKE_CODEX = path.join(__dirname, 'fake-codex.js');

function sandbox() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-cxssh-test-')));
  Object.assign(process.env, {
    RELAY_HOME: path.join(root, 'home'), RELAY_HUB: path.join(root, 'hub'), FAKE_STATE: path.join(root, 'state'), FAKE_PLAN: '{}',
    RELAY_CLAUDE_CMD: JSON.stringify([process.execPath, FAKE_CLAUDE]), RELAY_CODEX_CMD: JSON.stringify([process.execPath, FAKE_CODEX]), RELAY_TICK: '0.05', RELAY_SLACK: '0',
  });
  for (const d of [process.env.FAKE_STATE, process.env.RELAY_HUB]) fs.mkdirSync(d, { recursive: true });
  const store = require(`${SRC}/core/store`);
  const cx = path.join(root, 'home', 'codex', 'cx1');
  fs.mkdirSync(cx, { recursive: true });
  store.save([{ ...store.newAccount('lead', path.join(root, 'home', 'accounts', 'lead'), 'lead@x.com'), desktop: true }, { ...store.newAccount('cx1', cx, ''), provider: 'codex', model: 'gpt-test' }]);
  const cwd = path.join(root, 'proj');
  fs.mkdirSync(cwd, { recursive: true });
  return { root, store, cwd };
}
const codex = () => require(`${SRC}/core/backends`).getBackend('codex');
const sshDir = path.join(os.homedir(), '.ssh');

test('~/.ssh is readable only for a write job with ssh and the network on', () => {
  const s = sandbox();
  const cx = codex();
  const base = { write: [s.cwd], gitDirs: [], readOnly: [] };
  assert.equal(cx.profileEntries(s.cwd, [], { ...base, network: true, ssh: true })[sshDir], 'read');
  assert.equal(cx.profileEntries(s.cwd, [], { ...base, network: true })[sshDir], undefined, 'network on alone: no ~/.ssh');
  assert.equal(cx.profileEntries(s.cwd, [], { ...base, network: 'local', ssh: true })[sshDir], undefined, 'loopback only: no ssh');
  assert.equal(cx.profileEntries(s.cwd, [], null)[sshDir], undefined, 'read-only job: no ssh');
  assert.equal(cx.profileEntries(s.cwd, [], { ...base, network: true, ssh: true })[os.homedir()], 'deny', 'the rest of home stays denied');
  assert.equal(cx.sshMode({ ...base, network: true, ssh: true }), true);
  assert.equal(cx.sshMode({ ...base, network: 'off', ssh: true }), false);
});

test('the post-run check accepts ~/.ssh only for an ssh job', () => {
  const s = sandbox();
  const cx = codex();
  const acct = s.store.get('cx1');
  const day = path.join(acct.configDir, 'sessions', '2026', '12', '21');
  fs.mkdirSync(day, { recursive: true });
  const P = (p, access) => ({ path: { type: 'path', path: p }, access });
  fs.writeFileSync(path.join(day, 'rollout-2026-12-21T00-00-00-sshjob.jsonl'), `${JSON.stringify({ type: 'turn_context', payload: {
    active_permission_profile: { id: 'relay-write' }, file_system_sandbox_policy: { kind: 'restricted', entries: [P(os.homedir(), 'deny'), P(sshDir, 'read'), P(s.cwd, 'write')] },
    permission_profile: { type: 'managed', network: 'enabled' }, sandbox_policy: { type: 'workspace-write', writable_roots: [s.cwd], network_access: true },
  } })}\n`);
  const base = { write: [s.cwd], gitDirs: [], readOnly: [], network: true };
  const ok = cx.verifyRun(acct, 'sshjob', { sandbox: { ...base, ssh: true } });
  assert.equal(ok.status, 'ok', ok.text);
  assert.match(ok.text, /except ~\/\.ssh \(read, for ssh\)/);
  const bad = cx.verifyRun(acct, 'sshjob', { sandbox: base });
  assert.equal(bad.status, 'violation');
  assert.match(bad.text, /~\/\.ssh readable/);
});

test('settings.codexSsh turns ssh on for write Codex jobs unless the job asked for the network off or loopback', () => {
  const s = sandbox();
  const workers = require(`${SRC}/core/workers`);
  const note = workers.codexSandboxNote;
  assert.match(note({ write: ['.'], network: 'on', ssh: true }), /ssh works with the user's ~\/\.ssh\/config/);
  assert.match(note({ write: ['.'], network: 'on', ssh: true }), /except ~\/\.ssh/);
  assert.doesNotMatch(note({ write: ['.'], network: 'on' }), /ssh works/);
  s.store.saveSettings({ codexSsh: true });
  assert.equal(s.store.loadSettings().codexSsh, true, 'an unknown setting is kept');
});
