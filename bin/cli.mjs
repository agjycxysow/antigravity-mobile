#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { getConfig, detectLanAddresses, detectTailscale, isEphemeralInstall, normalizePublicUrl } from '../src/config.js';
import { parseCliArgs, printPairingInfo, probeHealth, runCommand, serviceStatus, showLogs, stopService } from '../src/cli-helpers.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const help = `Usage: agy-mobile [command] [options] (alias: antigravity-mobile)

  up [--host H] [--port N] [--url ORIGIN] [--foreground|-f] [--dry-run]
       Start the gateway and print a pairing QR code (default command)
  run [--host H] [--port N] [--url ORIGIN]   Run in the foreground
  pair [--url ORIGIN]                        Generate a one-time pairing link
  status                                     Show service and network status
  doctor                                     Check environment and connectivity
  logs [-f] [-n N]                           Show recent logs (default: 50 lines)
  stop                                       Stop the background service
  restart                                    Restart the background service
  uninstall [--purge] [--dry-run]            Remove service (optional data purge)
  help, -h, --help                           Show this help
  -v, --version                              Show version`;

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
      console.log('Press Ctrl+C to stop; for a background service, install via setup.sh or npm install -g');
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
    return console.log('Background service stopped');
  }
  if (command === 'status') {
    const daemon = serviceStatus(config.homeDir, root);
    const health = await probeHealth(config);
    const vpn = detectTailscale();
    const state = daemon.name === 'LaunchAgent' ? (daemon.active ? 'loaded' : 'not loaded') : (daemon.active ? 'running' : 'stopped');
    console.log(daemon.name + '  ' + state);
    if (daemon.pid || daemon.stale || daemon.foreign) console.log('Background PID  ' + (daemon.pid || 'stale'));
    console.log('Listen  ' + config.host + '  port ' + config.port);
    console.log('/api/health  ' + (health ? 'ready=' + health.ready + ' warmSessions=' + (health.warmSessions ?? 'unknown') : 'unreachable'));
    console.log('LAN  ' + (detectLanAddresses().join(', ') || 'not detected'));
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
  if (!effective.port) throw new Error('Background service requires a fixed port between 1 and 65535');
  const script = [path.join(root, 'install.sh'), '--host', effective.host, '--port', String(effective.port)];
  if (args['dry-run']) script.push('--dry-run');
  else if (command === 'restart') {
    if (ephemeral) throw new Error('Install via setup.sh or npm install -g before restarting the background service');
    await stopService(config.homeDir, root);
    script.push('--no-pair');
  } else {
    const installed = getConfig({ ...process.env, HOST: undefined, PORT: undefined });
    const changed = (args.host !== undefined && args.host !== installed.host) ||
      (args.port !== undefined && args.port !== installed.port);
    if (!changed && (await probeHealth(effective))?.ready) {
      console.log('Gateway already running');
      return printPairingInfo(effective);
    }
  }
  return runCommand('bash', script, { ...process.env, AGY_MOBILE_PUBLIC_URL: publicUrl || '' });
}

try { process.exitCode = await main() ?? 0; }
catch (err) { console.error(err.message); process.exitCode = 1; }
