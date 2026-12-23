'use strict';

// Leave headroom under macOS ARG_MAX (1 MiB) for the pointer tables and launcher overhead.
const MAX_BYTES = 800 * 1024;
const bytes = (s) => Buffer.byteLength(String(s)) + 1; // trailing NUL

function checkSpawnSize(cmd, args, env = process.env) {
  const argvBytes = args.reduce((n, arg) => n + bytes(arg), bytes(cmd));
  const entries = Object.entries(env).filter(([, value]) => value !== undefined);
  const envBytes = entries.reduce((n, [key, value]) => n + bytes(key) + bytes(value), 0); // KEY=value\0
  const total = argvBytes + envBytes;
  if (total <= MAX_BYTES) return;

  // Group repeated flags and multi-value lists. Report names and sizes only, never prompts or environment values.
  const parts = new Map();
  let part = 'positional arguments';
  for (const arg of args) {
    const flag = /^--?[a-zA-Z][\w-]{0,63}(?==|$)/.exec(arg);
    if (flag) part = flag[0];
    else if (part === '-c' || part === '--config') {
      const key = /^[\w.-]{1,64}(?==)/.exec(arg);
      if (key) part = `${part} ${key[0]}`;
    }
    parts.set(part, (parts.get(part) || 0) + bytes(arg));
  }
  parts.set('executable', bytes(cmd));
  for (const [key, value] of entries) parts.set(`env ${key.slice(0, 64)}`, bytes(key) + bytes(value));
  const largest = [...parts].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, size]) => `${name} (${size} bytes)`).join(', ');
  throw Object.assign(new Error(`Worker command too large to spawn: ${total} bytes (argv ${argvBytes}, env ${envBytes}, limit ${MAX_BYTES}). Largest parts: ${largest}.`), { code: 'worker_spawn_size' });
}

module.exports = { checkSpawnSize };
