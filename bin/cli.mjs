#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { getConfig, detectLanAddresses, detectTailscale, isEphemeralInstall, normalizePublicUrl } from '../src/config.js';
import { parseCliArgs, printPairingInfo, probeHealth, runCommand, serviceStatus, showLogs, stopService } from '../src/cli-helpers.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const help = `用法  agy-mobile [命令] [选项]（别名 antigravity-mobile）

  up [--host H] [--port N] [--url ORIGIN] [--foreground|-f] [--dry-run]
       启动网关并显示配对二维码，省略命令时执行 up
  run [--host H] [--port N] [--url ORIGIN]   前台运行
  pair [--url ORIGIN]                       生成一次性配对链接
  status                                    查看服务和网络地址
  doctor                                    检查环境与连接
  logs [-f] [-n N]                          查看日志，默认最近 50 行
  stop                                      停止后台服务
  restart                                   重启后台服务
  uninstall [--purge] [--dry-run]           移除服务，可选清理运行数据
  help, -h, --help                          显示帮助
  -v, --version                             显示版本`;

async function foreground(config) {
  const { createGatewayServer } = await import('../src/server.js');
  const gateway = createGatewayServer({ config });
  let closing;
  const close = () => closing ??= gateway.close();
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
  try {
    gateway.server.listen(config.port, config.host);
    await Promise.all([once(gateway.server, 'listening'), gateway.ready]);
    if (!closing) {
      // Run QR rendering and the bounded Tailscale probe outside the gateway event loop.
      const status = await runCommand(process.execPath, [path.join(root, 'scripts/pair.mjs')], {
        ...process.env, HOST: config.host, PORT: String(gateway.server.address().port),
        AGY_MOBILE_PUBLIC_URL: config.publicUrl || '',
      });
      if (closing) return;
      if (status) { await close(); return status; }
      console.log('按 Ctrl+C 停止；如需后台常驻，请运行 setup.sh 或 npm install -g');
      await once(gateway.server, 'close');
    }
  } catch (err) {
    if (!closing) { await close(); throw err; }
  } finally {
    process.off('SIGTERM', close);
    process.off('SIGINT', close);
  }
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const command = args.command;
  if (command === 'help') return console.log(help);
  if (command === 'version') return console.log(JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).version);
  if (command === 'uninstall') return runCommand('bash', [path.join(root, 'uninstall.sh'),
    ...(args.purge ? ['--purge'] : []), ...(args['dry-run'] ? ['--dry-run'] : [])]);
  if (command === 'doctor') return runCommand(process.execPath, [path.join(root, 'scripts/doctor.mjs')]);

  const config = getConfig();
  if (command === 'logs') return showLogs(config.homeDir, args);
  if (command === 'stop') {
    await stopService(config.homeDir, root);
    return console.log('后台服务已停止');
  }
  if (command === 'status') {
    const daemon = serviceStatus(config.homeDir, root);
    const health = await probeHealth(config);
    const vpn = detectTailscale();
    const state = daemon.name === 'LaunchAgent' ? (daemon.active ? '已加载' : '未加载') : (daemon.active ? '运行中' : '未运行');
    console.log(daemon.name + '  ' + state);
    if (daemon.pid || daemon.stale || daemon.foreign) console.log('后台 PID  ' + (daemon.pid || '记录已失效'));
    console.log('监听  ' + config.host + '  端口 ' + config.port);
    console.log('/api/health  ' + (health ? 'ready=' + health.ready + ' warmSessions=' + (health.warmSessions ?? '未知') : '不可达'));
    console.log('LAN  ' + (detectLanAddresses().join(', ') || '未检测到'));
    if (vpn) console.log('Tailscale  ' + [vpn.dnsName, vpn.ipv4].filter(Boolean).join('  '));
    return;
  }

  const publicUrl = normalizePublicUrl(args.url ?? process.env.AGY_MOBILE_PUBLIC_URL);
  const effective = { ...config, port: args.port ?? config.port, host: args.host ?? config.host, publicUrl };
  if (command === 'pair') return printPairingInfo(effective);
  const ephemeral = isEphemeralInstall(root);
  if (!args['dry-run'] && (command === 'run' || (command === 'up' && (ephemeral || args.foreground)))) {
    return foreground(effective);
  }
  if (!effective.port) throw new Error('后台服务需要固定端口，请指定 1–65535');
  const script = [path.join(root, 'install.sh'), '--host', effective.host, '--port', String(effective.port)];
  if (args['dry-run']) script.push('--dry-run');
  else if (command === 'restart') {
    if (ephemeral) throw new Error('请通过 setup.sh 或 npm install -g 安装后重启后台服务');
    await stopService(config.homeDir, root);
    script.push('--no-pair');
  } else {
    const installed = getConfig({ ...process.env, HOST: undefined, PORT: undefined });
    const changed = (args.host !== undefined && args.host !== installed.host) ||
      (args.port !== undefined && args.port !== installed.port);
    if (!changed && (await probeHealth(effective))?.ready) {
      console.log('网关已运行');
      return printPairingInfo(effective);
    }
  }
  return runCommand('bash', script, { ...process.env, AGY_MOBILE_PUBLIC_URL: publicUrl || '' });
}

try { process.exitCode = await main() ?? 0; }
catch (err) { console.error(err.message); process.exitCode = 1; }
