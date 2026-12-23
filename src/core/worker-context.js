'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const setup = require('./setup');

function optional(read, fallback) {
  try { return read(); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
const json = file => optional(() => JSON.parse(fs.readFileSync(file, 'utf8')), {});

function check(config, field, available) {
  for (const name of config[field]) {
    if (!available.includes(name)) throw new Error(`${config.file}: unknown ${field} name "${name}".`);
  }
}

// Allocate once per invocation, only if a file is needed. The engine cleans up on spawn failure or child close.
function writeContextFile(context, name, contents) {
  if (!context.temp) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-claude-'));
    context.temp = temp;
    context.cleanup = () => fs.rmSync(temp, { recursive: true, force: true });
  }
  const file = path.join(context.temp, name);
  try {
    fs.writeFileSync(file, contents, { mode: 0o600, flag: 'wx' });
  } catch (e) { context.cleanup(); throw e; }
  return file;
}

module.exports = function workerContext(account, config = {}, cwd) {
  const dir = account.configDir;
  const settings = {};
  const hub = path.resolve(setup.hubDir(), 'CLAUDE.md');
  const copy = path.resolve(dir, 'CLAUDE.md');
  if (fs.existsSync(copy)) {
    const rules = fs.readFileSync(copy);
    const duplicates = new Set();
    const mayImport = /(?:^|\s)@[^\s]+/m.test(rules.toString('utf8'));
    if (!mayImport && hub !== copy && fs.existsSync(hub) && rules.equals(fs.readFileSync(hub))) duplicates.add(hub);
    // Some users also keep a plain copy in ~/CLAUDE.md. Relative imports can mean
    // different things in two folders, so preserve those project files.
    if (rules.length && !mayImport) {
      for (let dir = path.resolve(cwd || process.cwd()); ; dir = path.dirname(dir)) {
        for (const name of ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md']) {
          const file = path.join(dir, name);
          if (file === copy || duplicates.has(file)) continue;
          try {
            const stat = fs.statSync(file);
            if (stat.isFile() && stat.size === rules.length && rules.equals(fs.readFileSync(file))) duplicates.add(file);
          } catch (e) { if (!['ENOENT', 'ENOTDIR', 'EPERM', 'EACCES'].includes(e.code)) throw e; }
        }
        if (dir === path.dirname(dir)) break;
      }
    }
    if (duplicates.size) settings.claudeMdExcludes = [...duplicates].map(file =>
      file.split(path.sep).join('/').replace(/[\\*?()[\]{}!+@]/g, '\\$&'));
  }
  if (config.worker_skills) {
    const folder = path.join(dir, 'skills');
    const names = optional(() => fs.readdirSync(folder), []).filter(name => fs.existsSync(path.join(folder, name, 'SKILL.md')));
    check(config, 'worker_skills', names);
    settings.skillOverrides = Object.fromEntries(names.filter(name => !config.worker_skills.includes(name)).map(name => [name, 'off']));
  }
  if (config.worker_plugins) {
    const installed = json(path.join(dir, 'plugins', 'installed_plugins.json')).plugins || {};
    const enabled = json(path.join(dir, 'settings.json')).enabledPlugins || {};
    const names = [...new Set([...Object.keys(installed), ...Object.keys(enabled)])];
    check(config, 'worker_plugins', names);
    settings.enabledPlugins = Object.fromEntries(names.filter(name => !config.worker_plugins.includes(name)).map(name => [name, false]));
  }
  if (!config.worker_mcp) return { settings };
  const file = path.resolve(dir) === path.resolve(setup.hubDir()) && !process.env.RELAY_HUB
    ? path.join(os.homedir(), '.claude.json') : path.join(dir, '.claude.json');
  const accountConfig = config.worker_mcp.length ? json(file) : {};
  const local = accountConfig.projects?.[cwd] || {};
  const projectServers = Object.create(null);
  if (local.enabledMcpjsonServers?.length && cwd) {
    const declared = json(path.join(cwd, '.mcp.json')).mcpServers || {};
    for (const name of local.enabledMcpjsonServers) {
      if (Object.hasOwn(declared, name)) projectServers[name] = declared[name];
    }
  }
  const servers = { ...accountConfig.mcpServers, ...projectServers, ...local.mcpServers };
  check(config, 'worker_mcp', Object.keys(servers));
  const context = { settings };
  const mcpServers = Object.fromEntries(config.worker_mcp.map(name => [name, servers[name]]));
  context.mcpFile = writeContextFile(context, 'servers.json', JSON.stringify({ mcpServers }));
  return context;
};

module.exports.writeContextFile = writeContextFile;
