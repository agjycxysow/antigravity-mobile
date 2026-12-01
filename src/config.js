import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { isIPv4 } from 'node:net';

export function normalizePublicUrl(raw) {
  if (raw == null || raw === '') return null;
  const invalid = () => new Error('Public URL must use http:// or https:// without embedded credentials');
  if (typeof raw !== 'string') throw invalid();
  const value = raw.trim();
  if (!value) return null;
  const authority = /^https?:\/\/([^/?#\\\s]+)/i.exec(value)?.[1];
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!authority || authority.includes('@') || !url || url.username || url.password || /[\\\s]/.test(value)) throw invalid();
  return url.origin;
}

export function detectTailscale(execFn = execFileSync) {
  try {
    const status = JSON.parse(execFn('tailscale', ['status', '--json'], {
      encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'],
    }));
    if (status?.BackendState !== 'Running') return null;
    const self = status.Self;
    const dnsName = typeof self?.DNSName === 'string' && /^[a-z0-9.-]+$/i.test(self.DNSName)
      ? self.DNSName.replace(/\.$/, '') : null;
    const ipv4 = Array.isArray(self?.TailscaleIPs)
      ? self.TailscaleIPs.find(ip => isIPv4(ip) && ip.startsWith('100.')) || null : null;
    return dnsName || ipv4 ? { dnsName, ipv4 } : null;
  } catch {
    // The optional client may be absent, stopped, timed out, or return incomplete JSON.
    return null;
  }
}

export function isEphemeralInstall(root) {
  const absolute = path.resolve(root);
  // On macOS the OS temp path can have a /private-prefixed physical alias.
  const temp = path.resolve(os.tmpdir());
  return absolute.split(path.sep).includes('_npx') ||
    [temp, fs.realpathSync(temp)].some(dir => absolute === dir || absolute.startsWith(dir + path.sep));
}

export function getConfig(env = process.env) {
  const gemini = path.join(os.homedir(), '.gemini');
  const homeDir = path.resolve(env.AGY_MOBILE_HOME || path.join(os.homedir(), '.antigravity-mobile'));
  const source = env.AGY_APP_DATA_DIR ||
    (fs.existsSync(path.join(gemini, 'antigravity')) ? 'antigravity' : 'antigravity-cli');
  if (!/^[\w-]+$/.test(source)) throw new Error('Invalid AGY_APP_DATA_DIR');
  let installed = {};
  try { installed = JSON.parse(fs.readFileSync(path.join(homeDir, 'listen.json'), 'utf8')); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
  const port = Number(env.PORT ?? installed.port ?? 18421);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid PORT');
  return { homeDir, gemini, source, brainDir: path.join(gemini, source, 'brain'),
    host: env.HOST || installed.host || '0.0.0.0', port };
}

export function loadOrCreateSecrets(homeDir) {
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const file = path.join(homeDir, 'secrets.json');
  if (!fs.existsSync(file)) {
    const tmp = path.join(homeDir, randomUUID());
    fs.writeFileSync(tmp, JSON.stringify({ signingKey: randomBytes(32).toString('hex') }), { mode: 0o600, flag: 'wx' });
    try { fs.linkSync(tmp, file); } catch (err) { if (err.code !== 'EEXIST') throw err; }
    finally { fs.unlinkSync(tmp); }
  }
  fs.chmodSync(file, 0o600);
  const secrets = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!/^[a-f0-9]{64}$/.test(secrets.signingKey)) throw new Error('Invalid secrets file');
  return secrets;
}

export function detectLanAddresses(interfaces = os.networkInterfaces()) {
  const candidates = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const { family, internal, address } of entries || []) {
      if (internal || family !== 'IPv4' || address.startsWith('169.254.')) continue;
      const physical = /^(en\d|wlan|eth|ens|eno|enp|wlp)/.test(name);
      const privateIp = /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address);
      const virtual = /^(utun|bridge|docker|veth|awdl|llw)/.test(name) || address.startsWith('198.18.');
      candidates.push({ address, rank: virtual ? 4 : Number(!physical) + Number(!privateIp) });
    }
  }
  return candidates.sort((a, b) => a.rank - b.rank).map(item => item.address);
}

export function pairingOrigin({ host, port, publicUrl }, env = process.env) {
  const origin = normalizePublicUrl(publicUrl) || normalizePublicUrl(env.AGY_MOBILE_PUBLIC_URL);
  if (origin) return origin;
  const address = ['0.0.0.0', '::'].includes(host) ? detectLanAddresses()[0] || os.hostname() : host;
  return 'http://' + (address.includes(':') ? '[' + address + ']' : address) + ':' + port;
}

export function readFallbackRemoteUrl(sessionId, config = getConfig()) {
  let instance = process.env.AGY_REMOTE_INSTANCE_ID;
  if (!instance) {
    try {
      const settings = JSON.parse(fs.readFileSync(path.join(config.gemini, config.source, 'settings.json'), 'utf8'));
      instance = settings.remoteControlHostname;
    } catch (err) { if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err; }
  }
  const base = 'https://antigravity.google.com/';
  if (typeof instance !== 'string' || !/^[\w-]{1,128}$/.test(instance)) return base;
  return base + 'r/' + instance + (sessionId ? '?p=' + encodeURIComponent('c/' + sessionId) : '');
}
