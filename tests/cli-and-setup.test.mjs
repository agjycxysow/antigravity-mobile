import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { temporary } from './fixture.mjs';
import { detectLanAddresses, detectTailscale, isEphemeralInstall, normalizePublicUrl, pairingOrigin } from '../src/config.js';
import { parseCliArgs } from '../src/cli-helpers.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(root, 'bin/cli.mjs');
const exec = promisify(execFile);
const run = (command, args, options) => execFileSync(command, args, { encoding: 'utf8', ...options });

function sandbox(t) {
  const dir = temporary();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(tmp);
  function mock(name, body) {
    fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  }
  mock('agy', 'exec "$NODE_BIN" "$MOCK_ACP" "$HOME" antigravity-cli');
  mock('tailscale', 'echo \'{"BackendState":"Running","Self":{"DNSName":"node.example.","TailscaleIPs":["100.67.1.2"]}}\'');
  // No test can reach a host service manager, even if the CLI takes the wrong branch.
  for (const name of ['launchctl', 'systemctl']) mock(name, 'echo "$@" >> "$HOME/manager-calls"; exit 1');
  const env = { ...process.env, HOME: dir, TMPDIR: tmp, AGY_MOBILE_HOME: path.join(dir, 'state'),
    XDG_CONFIG_HOME: path.join(dir, 'config'), PATH: bin + path.delimiter + process.env.PATH,
    HOST: '127.0.0.1', PORT: '0', AGY_APP_DATA_DIR: 'antigravity-cli', AGY_MOBILE_PUBLIC_URL: '',
    NODE_BIN: process.execPath, MOCK_ACP: path.join(root, 'tests/mock-acp.mjs') };
  return { dir, env, mock };
}

test('CLI accepts every command, defaults, aliases and command-specific flags', () => {
  assert.deepEqual(parseCliArgs([]), { command: 'up' });
  for (const c of ['up','run','pair','status','doctor','stop','restart','uninstall','help']) {
    assert.deepEqual(parseCliArgs([c]), { command: c });
  }
  for (const arg of ['-h','--help']) assert.equal(parseCliArgs([arg]).command, 'help');
  for (const arg of ['-v','--version']) assert.equal(parseCliArgs([arg]).command, 'version');
  assert.deepEqual(parseCliArgs(['-f','--host','::1','--port','0','--url','https://example.org/p','--dry-run']),
    { command: 'up', foreground: true, host: '::1', port: 0, url: 'https://example.org', 'dry-run': true });
  assert.equal(parseCliArgs(['up','--foreground']).foreground, true);
  assert.equal(parseCliArgs(['run','--port','65535']).port, 65535);
  assert.equal(parseCliArgs(['pair','--url','http://localhost/']).url, 'http://localhost');
  assert.deepEqual(parseCliArgs(['logs']), { command: 'logs', lines: 50 });
  assert.deepEqual(parseCliArgs(['logs','-n','2','-f']), { command: 'logs', lines: 2, follow: true });
  assert.deepEqual(parseCliArgs(['uninstall','--purge','--dry-run']), { command: 'uninstall', purge: true, 'dry-run': true });
});

test('CLI rejects unknown commands, cross-command flags, missing and invalid values', () => {
  for (const args of [['unknown'], ['toString'], ['up','--unknown'], ['up','--port'], ['up','--port','65536'],
    ['up','--port','-1'], ['up','--port','1.2'], ['pair','--port','80'], ['run','--host','https://foo'],
    ['run','--host','::bad::'], ['pair','--url',''], ['stop','--purge'], ['logs','-n','x'],
    ['logs','-n','-1'], ['doctor','extra'], ['--version','extra']]) assert.throws(() => parseCliArgs(args));
});

test('temporary installs match path components and physical OS temp directory', () => {
  for (const dir of ['/cache/_npx/hash/pkg', os.tmpdir(), path.join(os.tmpdir(), 'pkg'),
    path.join(fs.realpathSync(os.tmpdir()), 'pkg')]) assert.equal(isEphemeralInstall(dir), true);
  for (const dir of ['/opt/node/lib/pkg', '/opt/my_npx/pkg', os.tmpdir().replace(/\/$/, '') + '-stable/pkg']) {
    assert.equal(isEphemeralInstall(dir), false);
  }
});

test('public origin validation strips private URL components and rejects credentials', () => {
  for (const empty of [undefined, null, '', ' ']) assert.equal(normalizePublicUrl(empty), null);
  assert.equal(normalizePublicUrl('HTTPS://Example.Org:443/path?key=hidden#fragment'), 'https://example.org');
  assert.equal(normalizePublicUrl('http://[::1]:1234/'), 'http://[::1]:1234');
  for (const raw of ['https://name:secret@host/path', 'http://user@host','http://@host',
    'javascript:x','ftp://host','https://','http:///path','bad URL']) {
    assert.throws(() => normalizePublicUrl(raw), /http.*https/);
  }
});

test('read-only Tailscale probe handles running, stopped, unavailable and malformed responses', () => {
  function status(Self) {
    return detectTailscale((bin, args, options) => {
      assert.equal(bin, 'tailscale'); assert.deepEqual(args, ['status','--json']); assert.equal(options.timeout, 1500);
      return JSON.stringify({ BackendState: 'Running', Self });
    });
  }
  assert.deepEqual(status({ DNSName: 'node.example.', TailscaleIPs: ['fd00::1','100.300.2.2','100.64.1.2','100.65.1.2'] }),
    { dnsName: 'node.example', ipv4: '100.64.1.2' });
  assert.deepEqual(status({ TailscaleIPs: ['100.64.1.3'] }), { dnsName: null, ipv4: '100.64.1.3' });
  assert.equal(detectTailscale(() => '{"BackendState":"Stopped"}'), null);
  assert.equal(detectTailscale(() => { throw new Error('ENOENT'); }), null);
  assert.equal(detectTailscale(() => 'invalid json'), null);
});

test('pairing origin selects config, environment, then LAN', () => {
  const config = { host: '0.0.0.0', port: 123 };
  const env = { AGY_MOBILE_PUBLIC_URL: 'https://env.example/p' };
  assert.equal(pairingOrigin({ ...config, publicUrl: 'https://flag.example/' }, env), 'https://flag.example');
  assert.equal(pairingOrigin(config, env), 'https://env.example');
  assert.equal(pairingOrigin(config, {}), 'http://' + (detectLanAddresses()[0] || os.hostname()) + ':123');
});

async function foregroundSmoke(t, args, signal, ephemeral) {
  const { dir, env } = sandbox(t);
  let entry = cli;
  if (ephemeral) {
    const pkg = path.join(dir, '_npx', 'pkg');
    for (const name of ['bin','src','web','scripts','package.json']) fs.cpSync(path.join(root, name), path.join(pkg, name), { recursive: true });
    entry = path.join(pkg, 'bin/cli.mjs');
  }
  const proc = spawn(process.execPath, [entry, ...args, '--host','127.0.0.1','--port','0'], { env, stdio: ['ignore','pipe','pipe'] });
  const exited = once(proc, 'exit');
  t.after(() => { if (proc.exitCode === null && !proc.signalCode) proc.kill('SIGKILL'); });
  const lines = createInterface({ input: proc.stdout });
  let qr = false, url, vpn, tip = false;
  const timer = setTimeout(() => proc.kill('SIGKILL'), 8000);
  try {
    for await (const line of lines) {
      if (/[▀▄]/.test(line)) qr = true;
      if (line.startsWith('http://127.0.0.1:')) url = new URL(line);
      if (line.startsWith('Tailscale  ')) vpn = new URL(line.slice('Tailscale  '.length));
      if (line.includes('Ctrl+C')) { tip = true; break; }
    }
    assert.ok(qr && tip && url && vpn, 'expected QR, two pairing URLs and foreground instructions');
    assert.equal(vpn.hostname, 'node.example');
    assert.ok(vpn.search === url.search && url.searchParams.get('code')?.length === 32);
    assert.notEqual(url.port, '0');
    const health = await fetch(url.origin + '/api/health');
    assert.equal((await health.json()).ready, true);
    const pair = () => fetch(url, { redirect: 'manual' });
    assert.equal((await pair()).status, 302);
    assert.equal((await pair()).status, 403);
    proc.kill(signal);
    assert.deepEqual(await exited, [0, null]);
    await assert.rejects(fetch(url.origin + '/api/health'));
    assert.equal(fs.existsSync(path.join(dir, 'manager-calls')), false);
    assert.equal(fs.existsSync(path.join(env.AGY_MOBILE_HOME, 'listen.json')), false);
  } finally { clearTimeout(timer); }
}
test('foreground run pairs after gateway ready and shuts down on SIGTERM', t => foregroundSmoke(t, ['run'], 'SIGTERM', false));
test('npx default up stays foreground and handles SIGINT', t => foregroundSmoke(t, [], 'SIGINT', true));

test('pair and doctor use sanitized origins, and diagnostics keep pairing credentials private', t => {
  const { env, mock } = sandbox(t);
  mock('agy', 'echo 1.0.0');
  env.AGY_MOBILE_PUBLIC_URL = 'https://env.example/private?key=hidden';
  const pair = run(process.execPath, [cli, 'pair','--url','https://flag.example/p'], { env });
  assert.match(pair, /https:\/\/flag\.example\/pair\?code=/);
  assert.doesNotMatch(pair, /Tailscale  http|env\.example/);
  const code = pair.match(/code=([\w-]+)/)[1];
  const key = JSON.parse(fs.readFileSync(path.join(env.AGY_MOBILE_HOME, 'secrets.json'))).signingKey;
  const report = run(process.execPath, [cli, 'doctor'], { env });
  assert.match(report, /Tailscale  connected \(node.example\)/);
  assert.match(report, /AGY_MOBILE_PUBLIC_URL  https:\/\/env.example\n/);
  assert.ok(![code,key,'private?','hidden','pair?code='].some(value => report.includes(value)));
});

test('stable up reuses a ready gateway and issues a fresh pairing token', async t => {
  const { dir, env } = sandbox(t);
  const service = http.createServer((req, res) => {
    assert.equal(req.url, '/api/health');
    res.end(JSON.stringify({ ready: true, warmSessions: 2 }));
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  t.after(() => service.close());
  const port = service.address().port;
  fs.mkdirSync(env.AGY_MOBILE_HOME);
  fs.writeFileSync(path.join(env.AGY_MOBILE_HOME, 'listen.json'), JSON.stringify({ host: env.HOST, port }));
  const args = [cli, 'up','--host',env.HOST,'--port',String(port),'--url','https://gateway.example'];
  const first = (await exec(process.execPath, args, { env })).stdout;
  const second = (await exec(process.execPath, args, { env })).stdout;
  assert.match(first, /Gateway already running/);
  assert.ok(first.match(/code=([\w-]+)/)[1] !== second.match(/code=([\w-]+)/)[1]);
  assert.equal(fs.existsSync(path.join(dir, 'manager-calls')), false);
});

test('logs, status, stop and service previews operate only on the isolated installation', t => {
  const { dir, env, mock } = sandbox(t);
  const invoke = (...args) => run(process.execPath, [cli, ...args], { env });
  fs.mkdirSync(env.AGY_MOBILE_HOME);
  assert.match(invoke('logs'), /No service logs yet/);
  fs.writeFileSync(path.join(env.AGY_MOBILE_HOME, 'server.log'), 'one\ntwo\nthree\n');
  assert.equal(invoke('logs','-n','2'), 'two\nthree\n');
  assert.match(invoke('status'), /Tailscale.*node.example/);
  assert.match(invoke('up','--dry-run','--port','19001'), /19001/);
  assert.match(invoke('uninstall','--dry-run','--purge'), /purge runtime directory: 1/);
  const manager = process.platform === 'darwin' ? 'launchctl' : 'systemctl';
  mock(manager, 'echo "$@" >> "$HOME/manager-calls"; exit 0');
  assert.match(invoke('stop'), /stopped/);
  const calls = fs.readFileSync(path.join(dir, 'manager-calls'), 'utf8');
  assert.match(calls, process.platform === 'darwin' ? /bootout gui\/\d+\/com.antigravity.mobile/ : /--user stop antigravity-mobile.service/);
  const pidFile = path.join(env.AGY_MOBILE_HOME, 'server.pid');
  fs.writeFileSync(pidFile, String(process.pid));
  assert.throws(() => run(process.execPath, [cli,'stop'], { env, stdio: 'pipe' }), /PID belongs to another process/);
});

// Seed an isolated local mirror with Git's fixture import format. The project
// itself may be an unpublished checkout with an empty index and no HEAD yet.
function importRevision(repo, files, parent) {
  const chunks = ['commit refs/heads/main\ncommitter Fixture <fixture@example.org> 1700000000 +0000\ndata 7\nfixture\n'];
  if (parent) chunks.push('from ' + parent + '\n');
  for (const [name, bytes] of files) {
    const mode = name.endsWith('.sh') || name === 'bin/cli.mjs' ? '100755' : '100644';
    chunks.push('M ' + mode + ' inline ' + name + '\ndata ' + bytes.length + '\n', bytes, '\n');
  }
  chunks.push('\ndone\n');
  run('git', ['-C',repo,'fast-import','--quiet'], { input: Buffer.concat(chunks.map(part => Buffer.from(part))) });
  return run('git', ['-C',repo,'rev-parse','refs/heads/main']).trim();
}

test('piped setup clones, links both real CLI aliases, fast-forwards and preserves local edits', t => {
  const { dir, env } = sandbox(t);
  const app = path.join(dir, 'app dir'), bin = path.join(dir, 'links'), repo = path.join(dir, 'mirror.git');
  Object.assign(env, { AGY_MOBILE_REPO: repo, AGY_MOBILE_APP_DIR: app, AGY_MOBILE_BIN_DIR: bin,
    AGY_MOBILE_BRANCH: 'main', AGY_MOBILE_SKIP_UP: '1' });
  run('bash', ['-n',path.join(root,'setup.sh')]);
  run('git', ['init','--quiet','--bare','--initial-branch=main',repo]);
  const files = ['package.json','bin/cli.mjs','setup.sh','install.sh','uninstall.sh',
    ...fs.readdirSync(path.join(root, 'src')).map(name => 'src/' + name)];
  const first = importRevision(repo, files.map(name => [name, fs.readFileSync(path.join(root, name))]));
  const setup = () => run('bash', ['-s','--'], { env, input: fs.readFileSync(path.join(root, 'setup.sh')), stdio: 'pipe' });
  assert.match(setup(), /export PATH=/);
  for (const name of ['agy-mobile','antigravity-mobile']) {
    const link = path.join(bin, name);
    assert.equal(fs.readlinkSync(link), path.join(app, 'bin/cli.mjs'));
    assert.equal(run(link, ['--version'], { env }).trim(), '0.4.0');
    assert.match(run(link, ['--help'], { env }), /logs \[-f\]/);
  }
  const next = importRevision(repo, [['README.md', Buffer.from('updated\n')]], first);
  setup();
  assert.equal(run('git', ['-C',app,'rev-parse','HEAD']).trim(), next);
  assert.equal(fs.readFileSync(path.join(app,'README.md'), 'utf8'), 'updated\n');
  fs.writeFileSync(path.join(app,'README.md'), 'user edit\n');
  importRevision(repo, [['README.md', Buffer.from('next update\n')]], next);
  setup();
  assert.equal(fs.readFileSync(path.join(app,'README.md'), 'utf8'), 'user edit\n');
  assert.equal(run('git', ['-C',app,'rev-parse','HEAD']).trim(), next);
  assert.equal(fs.existsSync(env.AGY_MOBILE_HOME), false);
  assert.equal(fs.existsSync(path.join(dir, 'manager-calls')), false);
});

test('publishable files exclude runtime secrets, user paths and unauthorized tunnel commands', () => {
  const names = run('git', ['ls-files','-z','--cached','--others','--exclude-standard','--','.',
    ':(exclude)tests/.run-*/**'], { cwd: root }).split('\0').filter(Boolean);
  assert.ok(names.includes('README.md') && names.includes('bin/cli.mjs'));
  for (const name of names) {
    assert.doesNotMatch(name, /(?:^|\/)(?:secrets\.json|pairing|listen\.json|server\.pid|server\.log)$/, 'runtime artifact in ' + name);
    const content = fs.readFileSync(path.join(root, name), 'utf8');
    if (name !== 'AGENTS.md' && !name.startsWith('tests/')) {
      assert.doesNotMatch(content, /\b(?:cloudflared|ngrok)\b/i, 'unauthorized tunnel tool in ' + name);
      assert.doesNotMatch(content, /\/Users\/[a-z0-9._-]+\//i, 'local macOS home path in ' + name);
    }
  }
});

test('changed listen settings reinstall and restart waits for health without rotating credentials', async t => {
  const { dir, env, mock } = sandbox(t);
  // Simulate manager state transitions with marker files; no real job is loaded.
  const manager = process.platform === 'darwin' ? 'launchctl' : 'systemctl';
  mock(manager, `echo "$@" >> "$HOME/manager-calls"
case "$*" in
  print*|*"is-active"*) test -e "$HOME/loaded" ;;
  bootout*|*" stop "*) rm -f "$HOME/loaded" ;;
  bootstrap*|*" restart "*) touch "$HOME/loaded" ;;
  *) exit 0 ;;
esac`);
  let probes = 0;
  const server = http.createServer((_req, res) => {
    probes++;
    res.end(JSON.stringify({ ready: fs.existsSync(path.join(dir, 'loaded')), warmSessions: 0 }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  fs.mkdirSync(env.AGY_MOBILE_HOME);
  const port = server.address().port;
  fs.writeFileSync(path.join(env.AGY_MOBILE_HOME, 'listen.json'), JSON.stringify({ host: '0.0.0.0', port }));
  fs.writeFileSync(path.join(dir,'loaded'), '');
  delete env.PORT;
  const up = await exec(process.execPath, [cli,'up','--host','127.0.0.1','--url','https://custom.example'], { env, timeout: 8000 });
  assert.match(up.stdout, /https:\/\/custom\.example\/pair\?code=/);
  const secret = path.join(env.AGY_MOBILE_HOME,'secrets.json'), pairing = path.join(env.AGY_MOBILE_HOME,'pairing');
  const key = fs.readFileSync(secret), digest = fs.readFileSync(pairing);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.AGY_MOBILE_HOME, 'listen.json'))), { host: '127.0.0.1', port });
  const before = probes;
  const restarted = await exec(process.execPath, [cli,'restart'], { env, timeout: 8000 });
  assert.ok(probes > before);
  assert.match(restarted.stdout, /Gateway is ready/);
  assert.ok(!restarted.stdout.includes('/pair?code='));
  assert.ok(key.equals(fs.readFileSync(secret)) && digest.equals(fs.readFileSync(pairing)));
  assert.equal(fs.existsSync(path.join(dir,'loaded')), true);
});

test('PID fallback stops its own gateway and keeps listen settings and signing key', async t => {
  const { env } = sandbox(t);
  fs.mkdirSync(env.AGY_MOBILE_HOME);
  const listen = path.join(env.AGY_MOBILE_HOME, 'listen.json');
  fs.writeFileSync(listen, '{"port":0,"host":"127.0.0.1"}');
  const child = spawn(process.execPath, [path.join(root,'src/server.js')], { env, stdio: 'ignore' });
  const exited = once(child,'exit');
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM'); });
  const pidFile = path.join(env.AGY_MOBILE_HOME, 'server.pid');
  fs.writeFileSync(pidFile, String(child.pid));
  const report = await exec(process.execPath, [cli,'status'], { env });
  assert.ok(report.stdout.includes('Background PID  ' + child.pid));
  const secret = path.join(env.AGY_MOBILE_HOME, 'secrets.json');
  const key = fs.readFileSync(secret);
  await exec(process.execPath, [cli,'stop'], { env, timeout: 8000 });
  assert.deepEqual(await exited, [0, null]);
  assert.equal(fs.existsSync(pidFile), false);
  assert.ok(fs.existsSync(listen) && key.equals(fs.readFileSync(secret)));
});

test('purge preflights side files, rejects unknown entries and removes private gateway state', t => {
  const { dir, env } = sandbox(t);
  const runtime = env.AGY_MOBILE_HOME;
  const sides = path.join(runtime, 'btw');
  fs.mkdirSync(sides, { recursive: true });
  for (const file of ['sessions-cache.json', 'push.json', 'server.pid']) fs.writeFileSync(path.join(runtime, file), '');
  fs.writeFileSync(path.join(sides, 'main-1.json'), '{}');
  const alien = path.join(sides, 'personal.txt');
  fs.writeFileSync(alien, '');
  const purge = () => run('bash', ['uninstall.sh', '--purge'], { env, stdio: 'pipe' });
  assert.throws(purge, /Directory contains unrelated files/);
  assert.ok(fs.existsSync(path.join(sides, 'main-1.json')));
  fs.unlinkSync(alien);
  fs.symlinkSync(dir, path.join(sides, 'alias.json'));
  assert.throws(purge, /Directory contains unrelated files/);
  fs.unlinkSync(path.join(sides, 'alias.json'));
  assert.match(purge(), /Uninstalled/);
  assert.equal(fs.existsSync(runtime), false);
});
