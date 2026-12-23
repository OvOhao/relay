'use strict';
// Deny-only PreToolUse hook. A successful check leaves Claude's own permission
// checks in force, including hide_paths and the isolation rules.
const fs = require('fs');
const path = require('path');
const net = require('node:net');

// Claude's domain rules match hostnames, not the IP addresses returned by DNS.
const localSuffixes = ['localhost', 'local', 'localdomain', 'internal', 'lan', 'home', 'home.arpa', 'corp', 'intranet'];
const denyDomains = [
  ...localSuffixes.flatMap(name => [name, '*.' + name]),
  '0.*.*.*', '127.*.*.*', '10.*.*.*', '169.254.*.*', '192.168.*.*',
  ...Array.from({ length: 16 }, (_, i) => `172.${16 + i}.*.*`),
].map(name => `WebFetch(domain:${name})`);

// Exclude special-use IPv4 ranges and accept only global unicast IPv6, excluding
// special assignments, documentation and transition ranges (IANA registries).
const blocked = new net.BlockList();
for (const cidr of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3',
  '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20',
]) {
  const [address, prefix] = cidr.split('/');
  blocked.addSubnet(address, Number(prefix), net.isIPv6(address) ? 'ipv6' : 'ipv4');
}
function publicAddress({ address }) {
  if (net.isIPv4(address)) return !blocked.check(address);
  return net.isIPv6(address) && /^[23][0-9a-f]{3}:/i.test(address) && !blocked.check(address, 'ipv6');
}

// Validate the initial target only. WebFetch controls its own DNS lookup and redirects.
async function publicUrl(value, lookup = require('node:dns').promises.lookup) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\\\s]/.test(value)) return false;
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/\.$/, '');
    if (url.username || url.password || !host.includes('.') || net.isIP(host)) return false;
    if (host.split('.').some(part => !/^[a-z0-9-]+$/i.test(part))) return false;
    if (localSuffixes.some(s => host === s || host.endsWith('.' + s))) return false;
    const answers = await lookup(host, { all: true });
    return answers.length > 0 && answers.every(publicAddress);
  } catch { return false; }
}

function permitted({ tool_name: tool, tool_input: input }, cwd, outputs) {
  if (!['Read', 'Grep', 'Glob'].includes(tool)) return false;
  const file = tool === 'Read' ? input.file_path : input.path || '.';
  if (typeof file !== 'string' || !file || /^(~|[/\\]{2})/.test(file)) return false;
  // Glob accepts the search directory separately. Never let a pattern move it.
  const glob = tool === 'Glob' ? input.pattern : tool === 'Grep' ? input.glob : '';
  if (glob && (path.isAbsolute(glob) || glob.startsWith('~') || glob.includes('..'))) return false;
  const root = fs.realpathSync(cwd);
  const candidate = path.resolve(cwd, file);
  const inside = (p, dir) => p === dir || p.startsWith(dir + path.sep);
  // Reject unrelated paths before even looking them up. Account projects can be symlinked.
  const bases = [cwd, root, ...outputs];
  if (process.env.CLAUDE_CONFIG_DIR) bases.push(...outputs.map(dir =>
    path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', ...dir.split(path.sep).slice(-3))));
  if (!bases.some(dir => inside(candidate, dir))) return false;
  const real = fs.realpathSync(candidate);
  return inside(real, root) || outputs.some(dir => inside(real, dir));
}

async function main() {
  const web = process.argv[2] === '--web';
  const args = process.argv.slice(web ? 3 : 2);
  try {
    const event = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (permitted(event, args[0], args.slice(1))) return;
    if (web && event.tool_name === 'WebSearch') return;
    if (web && event.tool_name === 'WebFetch') {
      // Fail closed before Claude's hook timeout if name resolution stalls.
      setTimeout(() => process.exit(2), 5000).unref();
      if (await publicUrl(event.tool_input?.url)) return;
    }
  } catch { /* invalid input, missing path or unresolved link */ }
  process.stderr.write('Sealed job. Only permitted local files and this session’s saved tool outputs are available.' +
    (web ? ' Web access is limited to WebSearch and public HTTP(S) sites with domain names.' : '') + '\n');
  process.exitCode = 2;
}

if (require.main === module) main();
module.exports = { permitted, publicUrl, denyDomains };
