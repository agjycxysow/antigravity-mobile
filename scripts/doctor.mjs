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
result('agy', agy.status === 0 ? agy.stdout.match(/\d+\.\d+\.\d+/)?.[0] || '可用' : '未检测到');
result('数据目录', config.brainDir + (fs.existsSync(config.brainDir) ? ' ✓' : '（尚未创建）'));
const secretFile = path.join(config.homeDir, 'secrets.json');
result('密钥文件权限', fs.existsSync(secretFile) ? (fs.statSync(secretFile).mode & 0o777).toString(8).padStart(4, '0') : '尚未配对');
const service = serviceStatus(config.homeDir, root);
result(service.name, service.active ? '运行中' : '未运行');
if (service.pid || service.stale || service.foreign) result('后台进程', service.pid ? '运行中' : 'PID 已失效');
const health = await probeHealth(config);
result('HTTP /api/health', health ? '200' : '不可达');
result('持久 ACP', health ? (health.ready ? '已预热' : '未就绪') : '未取得运行状态');
const vpn = detectTailscale();
result('Tailscale', vpn ? '已连接 (' + (vpn.dnsName || vpn.ipv4) + ')' : '未检测到');
if (process.env.AGY_MOBILE_PUBLIC_URL) {
  try { result('AGY_MOBILE_PUBLIC_URL', normalizePublicUrl(process.env.AGY_MOBILE_PUBLIC_URL)); }
  catch (err) { result('AGY_MOBILE_PUBLIC_URL', err.message); process.exitCode = 1; }
}
result('LAN IPv4', detectLanAddresses().join(', ') || '未检测到');
for (const name of ['antigravity-mobile.user.js', 'antigravity-mobile-engine.js']) {
  result(name, fs.existsSync(path.join(root, 'fallback-userscript', name)) ? '存在' : '缺失');
}
