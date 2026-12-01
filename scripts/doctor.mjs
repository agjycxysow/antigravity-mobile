import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getConfig, detectLanAddresses, detectTailscale, normalizePublicUrl } from '../src/config.js';

import { probeHealth, serviceStatus } from '../src/cli-helpers.js';

const config = getConfig();
const root = fileURLToPath(new URL('../', import.meta.url));
const result = (label, message) => console.log(label + '  ' + message);
result('Node', process.version);
const agy = spawnSync('agy', ['--version'], { encoding: 'utf8', timeout: 3000 });
result('agy', agy.status === 0 ? agy.stdout.match(/\d+\.\d+\.\d+/)?.[0] || 'available' : 'not found');
result('Data dir', config.brainDir + (fs.existsSync(config.brainDir) ? ' ✓' : ' (not created yet)'));
const secretFile = path.join(config.homeDir, 'secrets.json');
result('Secrets mode', fs.existsSync(secretFile) ? (fs.statSync(secretFile).mode & 0o777).toString(8).padStart(4, '0') : 'not paired yet');
const service = serviceStatus(config.homeDir, root);
result(service.name, service.active ? 'running' : 'stopped');
if (service.pid || service.stale || service.foreign) result('Background process', service.pid ? 'running' : 'stale PID');
const health = await probeHealth(config);
result('HTTP /api/health', health ? '200' : 'unreachable');
result('Persistent ACP', health ? (health.ready ? 'warm' : 'not ready') : 'unavailable');
const vpn = detectTailscale();
result('Tailscale', vpn ? 'connected (' + (vpn.dnsName || vpn.ipv4) + ')' : 'not detected');
if (process.env.AGY_MOBILE_PUBLIC_URL) {
  try { result('AGY_MOBILE_PUBLIC_URL', normalizePublicUrl(process.env.AGY_MOBILE_PUBLIC_URL)); }
  catch (err) { result('AGY_MOBILE_PUBLIC_URL', err.message); process.exitCode = 1; }
}
result('LAN IPv4', detectLanAddresses().join(', ') || 'not detected');
for (const name of ['antigravity-mobile.user.js', 'antigravity-mobile-engine.js']) {
  result(name, fs.existsSync(path.join(root, 'fallback-userscript', name)) ? 'present' : 'missing');
}
