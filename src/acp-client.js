import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

export class AcpClient extends EventEmitter {
  constructor({ source = 'antigravity-cli', spawnFactory = spawn, rpcTimeoutMs = 15000 } = {}) {
    super();
    this.source = source;
    this.spawnFactory = spawnFactory;
    this.requests = new Map();
    this.pendingPermissions = new Map();
    this.loads = new Map();
    this.counter = 0;
    this.ready = false;
    this.stopped = false;
    this.rpcTimeoutMs = rpcTimeoutMs;
    this.restartDelay = 500;
    this.restarts = 0;
  }

  start() {
    if (this.stopped) return Promise.reject(new Error('ACP stopped'));
    if (this.starting) return this.starting;
    if (this.restart) return Promise.reject(new Error('ACP restarting'));
    const args = this.source === 'antigravity-cli' ? ['acp'] : ['acp', '--app-data-dir', this.source];
    const proc = this.spawnFactory('agy', args, { stdio: ['pipe', 'pipe', 'ignore'] });
    this.proc = proc;
    const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    const lost = () => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.ready = false;
      this.starting = null;
      this.cache = null;
      lines.close();
      for (const { reject, timer } of this.requests.values()) {
        clearTimeout(timer);
        reject(new Error('ACP disconnected'));
      }
      this.requests.clear();
      this.pendingPermissions.clear();
      this.emit('disconnect');
      if (!this.stopped) {
        this.restart = setTimeout(() => {
          this.restart = null;
          this.restarts++;
          this.start().catch(() => {});
        }, this.restartDelay).unref();
        this.restartDelay = Math.min(10000, this.restartDelay * 2);
      }
    };
    proc.once('error', lost);
    proc.once('exit', lost);
    proc.stdin.on('error', () => { proc.kill(); lost(); });
    lines.on('line', line => {
      if (this.proc !== proc) return;
      try { this.receive(JSON.parse(line)); }
      catch { proc.kill(); lost(); }
    });
    this.starting = this.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
      .then(() => { this.ready = true; this.restartDelay = 500; })
      .catch(err => { proc.kill(); lost(); throw err; });
    return this.starting;
  }

  write(message) {
    if (!this.proc) throw new Error('ACP disconnected');
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  request(method, params) {
    const id = ++this.counter;
    const proc = this.proc;
    return new Promise((resolve, reject) => {
      const timer = method === 'session/prompt' ? null : setTimeout(() => {
        this.requests.delete(id);
        reject(new Error(method + ' timed out'));
        this.ready = false;
        proc.kill('SIGKILL');
      }, this.rpcTimeoutMs).unref();
      this.requests.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch (err) { clearTimeout(timer); this.requests.delete(id); reject(err); }
    });
  }

  receive({ id, method, params, result, error }) {
    if (method === 'session/update') {
      const replay = this.loads.get(params.sessionId);
      if (replay) replay.push(params.update);
      else this.emit('update', params);
    } else if (method === 'session/request_permission' && id != null) {
      this.pendingPermissions.set(id, params);
      this.emit('permission', { id, ...params });
    } else if (method && id != null) {
      this.write({ id, error: { code: -32601, message: 'Unsupported method' } });
    } else if (id != null && this.requests.has(id)) {
      const pending = this.requests.get(id);
      clearTimeout(pending.timer);
      this.requests.delete(id);
      if (error) pending.reject(new Error('ACP request failed', { cause: error.code }));
      else pending.resolve(result);
    }
  }

  respondPermission(id, optionId) {
    const req = this.pendingPermissions.get(id);
    if (!req?.options.some(o => o.optionId === optionId)) return false;
    this.write({ id, result: { outcome: { outcome: 'selected', optionId } } });
    this.pendingPermissions.delete(id);
    return true;
  }

  async call(method, params) { await this.start(); return this.request(method, params); }

  listSessions({ fresh = false } = {}) {
    if (!this.refresh && (fresh || !this.cache || Date.now() - this.cachedAt > 15000)) {
      this.refresh = (async () => {
        const sessions = [];
        let cursor;
        do {
          const page = await this.call('session/list', cursor ? { cursor } : {});
          sessions.push(...page.sessions);
          cursor = page.nextCursor;
        } while (cursor);
        this.cache = sessions;
        this.cachedAt = Date.now();
        return sessions;
      })().finally(() => { this.refresh = null; });
    }
    if (!fresh && this.cache) {
      this.refresh?.catch(() => {});
      return Promise.resolve(this.cache);
    }
    return this.refresh;
  }

  async loadSession(sessionId, cwd) {
    const updates = [];
    if (this.loads.has(sessionId)) throw new Error('Session already loading');
    this.loads.set(sessionId, updates);
    try {
      const info = await this.call('session/load', { sessionId, cwd, mcpServers: [] });
      return { ...info, updates };
    } finally { this.loads.delete(sessionId); }
  }

  resumeSession(sessionId, cwd) { return this.call('session/resume', { sessionId, cwd, mcpServers: [] }); }
  newSession(cwd) { return this.call('session/new', { cwd, mcpServers: [] }); }
  promptSession(sessionId, text, paths = []) {
    const prompt = [{ type: 'text', text }, ...paths.map(({ file, name, mimeType }) => ({
      type: 'resource_link', uri: pathToFileURL(file).href, name, mimeType,
    }))];
    return this.call('session/prompt', { sessionId, prompt });
  }
  cancelSession(sessionId) { this.write({ method: 'session/cancel', params: { sessionId } }); }
  setMode(sessionId, modeId) { return this.call('session/set_mode', { sessionId, modeId }); }
  setConfigOption(sessionId, configId, value) { return this.call('session/set_config_option', { sessionId, configId, value }); }
  setModel(sessionId, modelId) { return this.call('session/set_model', { sessionId, modelId }); }
  closeSession(sessionId) { return this.call('session/close', { sessionId }); }

  stop() {
    this.stopped = true;
    clearTimeout(this.restart);
    this.proc?.kill();
  }
}

export class AcpPool {
  constructor(config, spawnFactory, rpcTimeoutMs) {
    this.primary = new AcpClient({ source: config.source, spawnFactory, rpcTimeoutMs });
    this.clients = [this.primary];
    if (config.source === 'antigravity' && existsSync(path.join(config.gemini, 'antigravity-cli', 'brain'))) {
      this.clients.push(new AcpClient({ source: 'antigravity-cli', spawnFactory, rpcTimeoutMs }));
    }
  }
  start() {
    const primaryReady = this.primary.start();
    const secondary = this.clients[1];
    // Each client reconnects independently. Only the primary gates startup.
    secondary?.start().then(() => secondary.listSessions({ fresh: true })).catch(() => {});
    return primaryReady;
  }
  async list(options) {
    const lists = await Promise.all(this.clients.map(async client => {
      if (client !== this.primary) {
        if (!client.ready) return [];
        if (!options?.fresh && !client.cache) {
          client.listSessions({ fresh: true }).catch(() => {});
          return [];
        }
      }
      let sessions;
      try { sessions = await client.listSessions(options); }
      catch (err) { if (client === this.primary) throw err; return []; }
      return sessions.map(row => ({ ...row, source: client.source }));
    }));
    const seen = new Set();
    return lists.flat().filter(s => !seen.has(s.sessionId) && seen.add(s.sessionId))
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }
  stop() { this.clients.forEach(c => c.stop()); }
}
