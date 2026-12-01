import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createGatewayServer } from '../src/server.js';
import { issuePairingToken } from '../src/auth.js';

const mock = fileURLToPath(new URL('./mock-acp.mjs', import.meta.url));
export const temporary = () => fs.mkdtempSync(path.join(path.dirname(mock), '.run-'));
export async function gatewayFixture(t, options = {}) {
  const dir = temporary();
  const config = { homeDir: path.join(dir, 'runtime'), source: 'antigravity', gemini: dir };
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const sessionDir = path.join(dir, 'antigravity/brain/main');
  fs.mkdirSync(path.join(sessionDir, '.system_generated/logs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'antigravity-cli/brain'), { recursive: true });
  const processes = [];
  const create = () => createGatewayServer({ ...options, config, spawnFactory: (_, args, options) => {
    const proc = spawn(process.execPath, [mock, dir, args[2] || 'antigravity-cli'], options);
    processes.push(proc);
    return proc;
  } });
  let gateway, base;
  async function start() {
    gateway = create();
    await new Promise(resolve => gateway.server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + gateway.server.address().port;
  }
  async function stop() {
    const exits = processes.filter(p => p.exitCode === null && !p.signalCode)
      .map(p => new Promise(resolve => p.once('exit', resolve)));
    await gateway.close();
    await Promise.all(exits);
  }
  async function restart() { await stop(); await start(); }
  await start();
  t.after(async () => { await stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await gateway.ready;
  const token = issuePairingToken(config.homeDir);
  const pair = await fetch(base + '/pair?code=' + token, { redirect: 'manual' });
  const cookie = pair.headers.get('set-cookie').split(';')[0];
  const get = route => fetch(base + route, { headers: { cookie } });
  const post = (route, data = {}) => fetch(base + route, { method: 'POST',
    headers: { cookie, 'X-AGY-Client': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const wire = () => fs.readFileSync(path.join(dir, 'wire.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { dir, config, repo, sessionDir, get gateway() { return gateway; }, get base() { return base; }, token, pair, cookie, get, post, wire, processes, restart };
}

export async function events(f, since = '', headers = {}) {
  const ctrl = new AbortController();
  const response = await fetch(f.base + '/api/events?since=' + encodeURIComponent(since), {
    headers: { cookie: f.cookie, ...headers }, signal: ctrl.signal });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const seen = [];
  const waiters = new Set();
  const pumping = (async () => {
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const line = frame.split('\n').find(l => l.startsWith('data: '));
        if (line) {
          seen.push(JSON.parse(line.slice(6)));
          for (const wake of [...waiters]) wake();
        }
      }
    }
  })().catch(err => { if (!ctrl.signal.aborted) throw err; });
  function until(test, from = 0) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiters.delete(wake); reject(new Error('SSE timeout')); }, 5000);
      const wake = () => {
        const event = seen.slice(from).find(test);
        if (event) { clearTimeout(timer); waiters.delete(wake); resolve(event); }
      };
      waiters.add(wake);
      wake();
    });
  }
  return { seen, until, close: async () => { ctrl.abort(); await pumping; } };
}
