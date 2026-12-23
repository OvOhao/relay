#!/usr/bin/env node
'use strict';
// Terminal companion to the Relay panel. Sign-in runs Claude Code's own `claude auth login` in
// this terminal, so the browser / code flow is exactly the one you already know.
//   relay add [--email you@x.com] [--name acct-b] [--desktop]
//   relay login <name>        sign in again
//   relay list                accounts and their state
//   relay account-effort <name> <level|default>   set or clear a worker's default reasoning effort
//   relay weekly-pacing <name> on|off             reduce parallel jobs as weekly quota runs low (default on)
//   relay desktop <name>      mark the account your Claude desktop app is signed in to
//   relay remove <name>       unregister only, keeping the folder and saved sign-in
//   relay add-codex <name> <codexHome> --model <id>
//                             register an existing Codex CLI login (CODEX_HOME=<codexHome> codex login) as a
//                             worker for relay_run's agent "codex" (reviews, or code writing with scope / write_paths)
//   relay max-jobs <name> <1-6|default>
//                             the most jobs that worker runs at once (accounts.json maxJobs); default = Settings' value
//   relay connect | disconnect       wire Relay into Claude Code (hooks, tool, skill) or take it out again
//   relay remove-all [--logins]      disconnect; with --logins also delete every saved sign-in, profile and note
//   relay prune --dry-run            preview storage retention and bytes saved

const path = require('path');
const { spawn } = require('child_process');
const store = require('./core/store');
const codexAccounts = require('./core/codex-accounts');
const setup = require('./core/setup');
const hook = require('./core/hook');
const connect = require('./core/connect');
const { spawnClaude, accountEnv, authStatus } = require('./core/claude');
const { getBackend } = require('./core/backends');

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name) => {
  const i = rest.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = rest[i + 1];
  return v && !v.startsWith('--') ? v : true;
};
const positional = rest.filter((a, i) => !a.startsWith('--') && !(rest[i - 1] || '').startsWith('--') || (i > 0 && rest[i - 1] === undefined));

function fmt(sec) {
  return new Date(sec * 1000).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
}

function runLogin(acct) {
  return new Promise((resolve) => {
    const args = ['auth', 'login', ...(acct.email ? ['--email', acct.email] : [])];
    console.log(`\nSigning in "${acct.name}" with Claude Code's own login. Follow the browser page; if it is already\nsigned in to a different Claude account, open the printed link in a private window instead.\n`);
    const child = spawnClaude(args, { env: accountEnv(acct), stdio: 'inherit' });
    child.on('error', (e) => { console.error(e.message); resolve(-1); });
    child.on('close', resolve);
  }).then(async (code) => {
    const info = await authStatus(acct);
    if (code === 0 && info.loggedIn) {
      store.update(acct.name, { needsLogin: false, email: info.email || acct.email, plan: info.subscriptionType || '' });
      console.log(`\n✓ ${acct.name}: signed in as ${info.email} (${info.subscriptionType || 'unknown plan'})`);
      return true;
    }
    console.log(`\n✗ ${acct.name}: sign-in did not finish (exit ${code}). Run \`relay login ${acct.name}\` to retry.`);
    return false;
  });
}

async function main() {
  switch (cmd) {
    case 'prune': {
      if (rest.length !== 1 || rest[0] !== '--dry-run') throw Error('usage: relay prune --dry-run');
      const retention = require('./core/retention');
      console.log(retention.healthLine());
      const result = retention.prune(Date.now(), {
        dryRun: true,
        onChange: ({ kind, file, bytes }) => console.log(`${kind === 'files' ? 'Remove' : 'Trim'} ${file} (${bytes} bytes saved)`),
      });
      const count = (n, label) => `${n} ${label}${n === 1 ? '' : 's'}`;
      console.log(`Dry run · ${count(result.histories, 'archive')} to trim · ${count(result.jobs, 'job')} to summarize · ${count(result.files, 'file')} to remove · ${result.bytesFreed} bytes saved`);
      if (result.errors) throw Error(`${count(result.errors, 'file')} could not be checked`);
      break;
    }
    case 'leader': {
      const leaders = require('./core/leaders');
      const [action, name, option, value] = rest;
      if (action === 'list' && rest.length === 1) {
        for (const leader of leaders.list()) console.log(leader.name + '\t' + leader.provider + (leader.role ? '\t' + leader.role : ''));
      } else if (action === 'add' && (rest.length === 4 || (rest.length === 6 && rest[4] === '--role')) && option === '--provider') {
        leaders.change({ name, provider: value, role: rest[5] });
      } else if (action === 'remove' && rest.length === 2) {
        leaders.change({ name }, true);
      } else if (action === 'mcp-config' && name && (rest.length === 2 || (rest.length === 4 && option === '--app' && value === 'antigravity'))) {
        leaders.resolve({ RELAY_LEADER: name });
        const entry = connect.mcpEntry(name);
        if (value === 'antigravity') entry.timeoutSeconds = 3600;
        console.log(JSON.stringify({ mcpServers: { relay: entry } }, null, 2));
      } else {
        throw Error('usage: relay leader add <name> --provider google|openai|anthropic [--role full|review] | list | remove <name> | mcp-config <name> [--app antigravity]');
      }
      break;
    }
    case 'add': {
      const taken = new Set(store.load().map((a) => a.name));
      let n = 1;
      while (taken.has(`acct-${n}`)) n++;
      const name = typeof flag('name') === 'string' ? flag('name') : `acct-${n}`;
      if (taken.has(name)) throw new Error(`"${name}" already exists`);
      const email = typeof flag('email') === 'string' ? flag('email') : '';
      const dir = setup.accountDir(name);
      setup.prepareConfigDir(dir);
      store.upsert({ ...store.newAccount(name, dir, email), needsLogin: true });
      const ok = await runLogin(store.get(name));
      if (ok && flag('desktop')) { store.setDesktop(name); console.log(`  marked as your Claude desktop app account`); }
      break;
    }
    case 'codex-login': {
      const opts = rest.filter((a) => a.startsWith('--'));
      const names = rest.filter((a) => !a.startsWith('--'));
      if (names.length !== 1 || opts.some((o) => !['--device-auth', '--force'].includes(o))) throw new Error('usage: relay codex-login <name> [--device-auth] [--force]');
      const acct = codexAccounts.account(names[0]);
      const manager = codexAccounts.loginManager(({ phase, message }) => console.log(message || phase));
      let session;
      try {
        session = await manager.start(acct, { device: opts.includes('--device-auth'), force: opts.includes('--force'), source: 'cli' });
      } catch (e) {
        if (e.code === 'already_signed_in') throw new Error(`${e.message}\nTo sign in again anyway: relay codex-login ${names[0]}${opts.includes('--device-auth') ? ' --device-auth' : ''} --force`);
        throw e;
      }
      if (opts.includes('--force')) console.log('Signing in again: the current login of this account is discarded now. Finish the sign-in, or the account stays signed out.');
      const cancel = () => manager.cancel(acct, 'cli');
      process.once('SIGINT', cancel);
      try { await session.done; } finally { process.removeListener('SIGINT', cancel); }
      if (session.state.phase !== 'signedIn') process.exitCode = 1;
      break;
    }
    case 'codex-model': {
      if (rest.length !== 2 && !(rest.length === 3 && rest[2] === '--other')) throw new Error('usage: relay codex-model <name> <model> [--other]');
      console.log(await codexAccounts.saveModel(codexAccounts.account(rest[0]), rest[1], rest[2] === '--other'));
      break;
    }
    case 'account-effort': {
      if (rest.length !== 2 || !rest[1].trim()) throw new Error('usage: relay account-effort <name> <level|default>');
      const effort = store.setAccountEffort(rest[0], rest[1]);
      console.log(`${rest[0]}: effort ${effort || 'default'}`);
      break;
    }
    case 'add-codex': {
      const args = rest.filter((a, i) => !a.startsWith('--') && rest[i - 1] !== '--model');
      const model = typeof flag('model') === 'string' ? flag('model') : '';
      if (args.length < 2 || !model) throw new Error('usage: relay add-codex <name> <codexHome> --model <id>');
      const r = await getBackend('codex').register({ name: args[0], codexHome: args[1], model });
      console.log(`${r.loggedIn ? '✓' : '!'} ${r.name}: Codex account at ${r.configDir}, model ${r.model}${r.loggedIn ? '' : ` (not signed in: run CODEX_HOME="${r.configDir}" codex login)`}`);
      break;
    }
    case 'login': {
      const acct = store.get(rest[0]);
      if (!acct) throw new Error(`no account named "${rest[0]}" (see \`relay list\`)`);
      if (acct.provider === 'codex') { console.log(`Sign in to a Codex account with: CODEX_HOME="${acct.configDir}" codex login`); break; }
      await runLogin(acct);
      break;
    }
    case 'list': {
      const accounts = store.load();
      if (!accounts.length) return console.log('No accounts yet. Add one with `relay add`.');
      // the last usage reading (or why there is none) and what each account's runs reported, from Relay's files only
      const usage = require('./core/usage');
      const cache = usage.readCache();
      const used = usage.tokenLines(accounts, cache);
      for (const a of accounts) {
        if (a.duplicateOf) {
          console.log(`  ${a.name} (${a.email}) · duplicate of ${a.duplicateOf} · no new jobs · remove when idle with relay remove ${a.name}`);
          continue;
        }
        const state = a.needsLogin ? 'SIGN IN NEEDED' : a.blockedUntil > store.nowSec() ? `limited until ${fmt(a.blockedUntil)} (${a.blockedReason})` : 'ready';
        const effort = store.effortOf(a);
        const model = a.provider === 'codex' ? ` model ${a.model || '(none)'}` : '';
        const pacing = store.isWorker(a) && !store.weeklyPacing(a) ? ' · weekly pacing off' : '';
        console.log(`${a.desktop ? '★' : ' '} ${a.name.padEnd(12)} ${(a.provider || 'claude').padEnd(6)} ${(a.email || '-').padEnd(34)} ${(a.plan || '-').padEnd(6)} ${state}${model}${effort ? ` · effort ${effort}` : ''}${store.isWorker(a) ? ` · up to ${store.maxJobsOf(a)} at once${store.cleanMaxJobs(a.maxJobs) != null ? ' (own)' : ''}` : ''}${pacing}`);
        console.log(`    ${usage.describe(cache[a.name], { provider: a.provider || 'claude' })}`);
        if (store.isWorker(a)) console.log(`    ${used.get(a.name)}`);
      }
      console.log('\n★ = the account your Claude desktop app is signed in to');
      break;
    }
    case 'takes-jobs': {
      if (rest.length !== 2 || !['on', 'off'].includes(rest[1])) throw new Error('usage: relay takes-jobs <name> on|off');
      store.setTakesJobs(rest[0], rest[1] === 'on');
      console.log(`${rest[0]} takes jobs: ${rest[1]}`);
      break;
    }
    case 'takes-code-jobs': {
      if (rest.length !== 2 || !['on', 'off'].includes(rest[1])) throw new Error('usage: relay takes-code-jobs <name> on|off   (Codex accounts: Codex jobs that may change files)');
      store.setTakesCodeJobs(rest[0], rest[1] === 'on');
      console.log(`${rest[0]} takes code jobs: ${rest[1]}${rest[1] === 'off' ? ' (read-only Codex jobs still go to it)' : ''}`);
      break;
    }
    case 'weekly-pacing': {
      if (rest.length !== 2 || !['on', 'off'].includes(rest[1])) throw new Error('usage: relay weekly-pacing <name> on|off');
      store.setWeeklyPacing(rest[0], rest[1] === 'on');
      console.log(`${rest[0]}: weekly pacing ${rest[1]}`);
      break;
    }
    case 'max-jobs': {
      if (!rest[0] || rest[1] == null) throw new Error(`usage: relay max-jobs <name> <1-${store.MAX_JOBS_PER_ACCOUNT}|default>`);
      const r = store.setMaxJobs(rest[0], rest[1]);
      console.log(`${rest[0]}: up to ${r.maxJobsEff} jobs at once (${r.maxJobs != null ? 'its own setting' : 'Settings\' value'})`);
      break;
    }
    case 'desktop': {
      if (!store.get(rest[0])) throw new Error(`no account named "${rest[0]}"`);
      store.setDesktop(rest[0]);
      console.log(`${rest[0]} is now marked as your Claude desktop app account`);
      break;
    }
    case 'remove': {
      const acct = store.get(rest[0]);
      if (!acct) throw new Error(`no account named "${rest[0]}"`);
      store.remove(acct.name);
      console.log(`removed ${acct.name} (kept ${acct.configDir} and its saved sign-in)`);
      break;
    }
    case 'connect': {
      const st = await connect.install();
      console.log(`connected: hooks ${st.hook ? 'yes' : 'NO'}, tool ${st.mcp ? 'yes' : 'NO'}, skill ${st.skill ? 'yes' : 'NO'}`);
      break;
    }
    case 'disconnect': {
      const st = await connect.uninstall();
      console.log(`disconnected (all wired: ${st.all})`);
      break;
    }
    case 'remove-all': {
      const logins = rest.includes('--logins');
      await connect.removeAll({ logins });
      console.log(logins
        ? 'Relay was removed from Claude Code and all of its data, including saved sign-ins, was deleted.'
        : 'Relay was removed from Claude Code. Saved account sign-ins were kept (add --logins to delete them too).');
      break;
    }
    case 'hook': {
      const sub = rest[0];
      if (!['install', 'uninstall', 'status'].includes(sub)) throw new Error('usage: relay hook install|uninstall|status');
      const s = hook[sub]();
      console.log(`hook ${s.installed ? 'INSTALLED' : 'not installed'} in ${s.settingsPath}`);
      break;
    }
    default:
      console.log('relay leader add|list|remove|mcp-config | add | add-codex <name> <codexHome> --model <id> | codex-login <name> [--device-auth] [--force] | codex-model <name> <model> [--other] | account-effort <name> <level|default> | login <name> | list | takes-jobs <name> on|off | weekly-pacing <name> on|off | takes-code-jobs <name> on|off | desktop <name> | remove <name> | connect | disconnect | remove-all | prune --dry-run | hook install|uninstall|status');
  }
}

main().catch((e) => { console.error(`relay: ${e.message}`); process.exitCode = 1; });
