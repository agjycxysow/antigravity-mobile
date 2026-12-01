import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { isIP } from 'node:net';
import { parseArgs } from 'node:util';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { detectTailscale, loadOrCreateSecrets, normalizePublicUrl, pairingOrigin } from './config.js';
import { issuePairingToken } from './auth.js';
import { renderTerminalQr } from './qr.js';

const listenOptions = { host: { type: 'string' }, port: { type: 'string' }, url: { type: 'string' } };
const dryRun = { type: 'boolean' };
const options = {
  up: { ...listenOptions, foreground: { type: 'boolean', short: 'f' }, 'dry-run': dryRun },
  run: listenOptions,
  pair: { url: listenOptions.url },
  logs: { follow: { type: 'boolean', short: 'f' }, lines: { type: 'string', short: 'n', default: '50' } },
  uninstall: { purge: { type: 'boolean' }, 'dry-run': dryRun },
  status: {}, doctor: {}, stop: {}, restart: {}, help: {}, version: {},
};

function integer(raw, max, label) {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value > max) throw new Error(label + ' 数值无效');
  return value;
}

export function parseCliArgs(argv) {
  const args = [...argv];
  const aliases = new Map([['-h', 'help'], ['--help', 'help'], ['-v', 'version'], ['--version', 'version']]);
  let command = 'up';
  if (aliases.has(args[0])) command = aliases.get(args.shift());
  else if (args.length && !args[0].startsWith('-')) command = args.shift();
  if (!Object.hasOwn(options, command)) throw new Error('未知命令，请运行 agy-mobile --help');
  let values;
  try { ({ values } = parseArgs({ args, options: options[command] })); }
  catch { throw new Error('参数无效，请运行 agy-mobile --help'); }
  const parsed = { command, ...values };
  if ('port' in values) parsed.port = integer(values.port, 65535, '--port');
  if ('lines' in values) parsed.lines = integer(values.lines, Number.MAX_SAFE_INTEGER, '-n');
  if ('host' in values && !isIP(values.host) &&
      !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.?$/i.test(values.host)) {
    throw new Error('--host 需要 IP 地址或主机名');
  }
  if ('url' in values) {
    parsed.url = normalizePublicUrl(values.url);
    if (!parsed.url) throw new Error('--url 需要公开地址');
  }
  return parsed;
}

export async function probeHealth({ host, port }) {
  const address = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
  const origin = 'http://' + (address.includes(':') ? '[' + address + ']' : address) + ':' + port;
  try {
    const response = await fetch(origin + '/api/health', { signal: AbortSignal.timeout(1500), redirect: 'error' });
    if (!response.ok) return null;
    const { ready, warmSessions } = await response.json();
    if (typeof ready !== 'boolean') return null;
    return { ready, warmSessions: Number.isSafeInteger(warmSessions) && warmSessions >= 0 ? warmSessions : null };
  } catch { return null; }
}

export function printPairingInfo(config) {
  const publicUrl = normalizePublicUrl(config.publicUrl || process.env.AGY_MOBILE_PUBLIC_URL);
  const origin = pairingOrigin({ ...config, publicUrl });
  loadOrCreateSecrets(config.homeDir);
  const suffix = '/pair?code=' + issuePairingToken(config.homeDir);
  console.log(renderTerminalQr(origin + suffix));
  console.log(origin + suffix);
  if (!publicUrl) {
    if (['0.0.0.0', '::'].includes(config.host)) console.log('主机名地址  http://' + os.hostname() + ':' + config.port + suffix);
    const vpn = detectTailscale();
    if (vpn) console.log('Tailscale  http://' + (vpn.dnsName || vpn.ipv4) + ':' + config.port + suffix);
  }
  console.log('手机与主机连接同一 Wi-Fi，或通过 Tailscale / VPN 访问。配对链接使用一次后失效。');
}

export async function runCommand(file, args, env = process.env) {
  const child = spawn(file, args, { env, stdio: 'inherit' });
  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (status, signal) => resolve(status ?? (128 + os.constants.signals[signal])));
    });
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

function manager() {
  if (process.platform === 'darwin') {
    const job = 'gui/' + process.getuid() + '/com.antigravity.mobile';
    return { name: 'LaunchAgent', bin: 'launchctl', query: ['print', job], stop: ['bootout', job] };
  }
  const unit = 'antigravity-mobile.service';
  return { name: 'systemd', bin: 'systemctl', query: ['--user', 'is-active', '--quiet', unit], stop: ['--user', 'stop', unit] };
}

function pidState(file, root) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8').trim(); }
  catch (err) { if (err.code === 'ENOENT') return {}; throw err; }
  if (!/^[1-9]\d*$/.test(raw) || Number(raw) > 2147483647) return { stale: true };
  const ps = spawnSync('ps', ['-ww', '-p', raw, '-o', 'args='], { encoding: 'utf8' });
  if (ps.error) throw ps.error;
  if (ps.status === 1 && !ps.stdout.trim()) return { stale: true };
  if (ps.status !== 0) throw new Error('读取后台进程状态失败');
  const entry = path.join(root, 'src/server.js');
  const args = ps.stdout.trim();
  if (!args.endsWith(' ' + entry)) return { foreign: true };
  const executable = args.slice(0, -entry.length - 1);
  if (executable !== 'node' && !(path.isAbsolute(executable) && path.basename(executable) === 'node' && fs.existsSync(executable))) {
    return { foreign: true };
  }
  // macOS truncates comm when it precedes another ps column.
  const command = spawnSync('ps', ['-ww', '-p', raw, '-o', 'comm='], { encoding: 'utf8' });
  if (command.error) throw command.error;
  if (command.status === 1 && !command.stdout.trim()) return { stale: true };
  return path.basename(command.stdout.trim()) === 'node' ? { pid: Number(raw) } : { foreign: true };
}

export function serviceStatus(homeDir, root) {
  const service = manager();
  const active = spawnSync(service.bin, service.query, { stdio: 'ignore', timeout: 3000 }).status === 0;
  return { name: service.name, active, ...pidState(path.join(homeDir, 'server.pid'), root) };
}

export async function stopService(homeDir, root) {
  const service = manager();
  const state = serviceStatus(homeDir, root);
  if (state.foreign) throw new Error('PID 已由其他进程使用');
  if (state.active) {
    const result = spawnSync(service.bin, service.stop, { stdio: 'inherit' });
    if (result.status !== 0) throw new Error('停止 ' + service.name + ' 失败');
  }
  const file = path.join(homeDir, 'server.pid');
  const current = pidState(file, root);
  if (current.foreign) throw new Error('PID 已由其他进程使用');
  if (current.pid) {
    try { process.kill(current.pid, 'SIGTERM'); }
    catch (err) { if (err.code !== 'ESRCH') throw err; }
    for (let i = 0; i < 50 && pidState(file, root).pid === current.pid; i++) await delay(100);
    if (pidState(file, root).pid === current.pid) throw new Error('后台进程仍在运行');
  }
  if (pidState(file, root).stale) fs.rmSync(file, { force: true });
}

export async function showLogs(homeDir, { lines, follow }) {
  const file = path.join(homeDir, 'server.log');
  if (!fs.existsSync(file)) { console.log('暂无服务日志，启动后台服务后可查看。'); return; }
  return runCommand('tail', ['-n', String(lines), ...(follow ? ['-f'] : []), file]);
}
