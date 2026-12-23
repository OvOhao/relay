'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Keep native filenames for fs, git and Codex. Only Claude's rules use //c/...
// (https://code.claude.com/docs/en/permissions#how-path-patterns-match).
function pathsFor(api, realpath = api === path.win32 ? fs.realpathSync.native : fs.realpathSync) {
  const windows = api === path.win32;
  const slash = p => String(p).split(api.sep).join('/');
  const fold = p => windows ? p.toLowerCase() : p;

  // On Windows realpathSync alone can retain an 8.3 name. Expand the prefix
  // through the last short component, even for a glob or a not-yet-created file.
  // Do not follow links in the rest of the path (including the final file).
  function expand(p) {
    if (!windows || !p.includes('~')) return p;
    const parts = api.normalize(p).split('\\');
    for (let i = parts.length - 1; i > 0; i--) {
      if (!/~\d+(?:\.|$)/.test(parts[i])) continue;
      try { return api.join(realpath(parts.slice(0, i + 1).join('\\')), ...parts.slice(i + 1)); } catch { /* try the parent */ }
    }
    return p;
  }

  const key = p => fold(expand(api.resolve(p)));
  const same = (p, q) => key(p) === key(q);
  const within = (p, root) => {
    const rel = api.relative(key(root), key(p));
    return rel !== '..' && !rel.startsWith('..' + api.sep) && !api.isAbsolute(rel);
  };
  const relative = (root, p) => slash(api.relative(expand(root), expand(p)));

  function fileMatcher(files) {
    if (!windows) return p => files.has(p);
    const keys = new Set([...files].map(key));
    return p => keys.has(key(p));
  }

  function forms(cwd) {
    const abs = api.resolve(cwd);
    const paths = new Set([abs, expand(abs)]);
    try { paths.add(realpath(abs)); } catch { /* not created yet */ }
    return [...paths];
  }

  // Map a tool's real path back to the spelling used in the folder snapshot.
  function cwdForm(cwd, p) {
    const given = String(p);
    let abs = api.resolve(cwd, given);
    // /x/path can mean a rooted Windows path or Git Bash's X:/path.
    // Prefer the native spelling if it is already under this cwd.
    if (windows && /^\/[a-z]\//i.test(given) && !within(abs, cwd)) abs = api.resolve(given[1] + ':' + given.slice(2));
    for (const root of forms(cwd)) {
      if (within(abs, root)) return api.resolve(cwd, relative(root, abs));
    }
    return abs;
  }

  function claudePath(p) {
    if (!windows) return p;
    const abs = slash(expand(api.resolve(p))).replace(/^\/\/\?\/([a-z]:\/)/i, '$1');
    if (!/^[a-z]:\//i.test(abs)) throw Error('Claude file permissions on Windows require a drive letter. Map the network share to a drive first.');
    return '/' + abs[0].toLowerCase() + abs.slice(2);
  }

  const absRule = (tool, abs) => `${tool}(/${claudePath(abs)})`;
  function pathRules(tool, base, pattern) {
    const abs = api.join(base, pattern);
    return pattern.endsWith('**') ? [absRule(tool, abs)] : [absRule(tool, abs), absRule(tool, `${abs}/**`)];
  }

  // CLI /foo anchors at cwd. When moved to --settings it would instead
  // anchor at the temporary settings directory. Never re-anchor //foo.
  function fileRule(rule, cwd) {
    return rule.replace(/^((?:Read|Edit|Write)\()\/(?!\/)(.*)$/, (_, tool, rest) => {
      const base = claudePath(api.resolve(cwd || '.'));
      return `${tool}/${windows ? base.replace(/\/$/, '') : base}/${slash(rest)}`;
    });
  }

  // Porcelain paths are relative to the repository root, even from a subdirectory.
  function gitPathAbs(cwd, prefix, rel) {
    const r = slash(rel).split(' -> ').pop();
    const sub = prefix ? path.posix.relative('/' + slash(prefix), '/' + r) : r;
    return api.resolve(cwd, sub) + (r.endsWith('/') ? api.sep : '');
  }

  return { api, windows, slash, fold, expand, key, same, within, relative, fileMatcher, forms, cwdForm, claudePath, absRule, pathRules, fileRule, gitPathAbs };
}

module.exports = { pathsFor, ...pathsFor(path) };
