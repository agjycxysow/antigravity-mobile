import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { getConfig, loadOrCreateSecrets, readFallbackRemoteUrl } from './config.js';
import { consumePairingToken, createSessionCookie, hasCsrfHeader, isAuthedRequest } from './auth.js';
import { AcpPool } from './acp-client.js';
import { localState } from './local-state.js';
import { replayAttachment, normalizeDesktopEntries, promptAttachments, saveAttachment, readImage, transcriptDirectory, detectDesktopActivity, getSessionOverview, isValidId, readArtifact, readTranscriptTail, transcriptStamp } from './overview.js';

const web = fileURLToPath(new URL('../web/', import.meta.url));
const assets = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'],
  '/app.css': ['app.css', 'text/css'], '/sw.js': ['sw.js', 'text/javascript'],
  '/manifest.json': ['manifest.json', 'application/manifest+json'], '/icon.svg': ['icon.svg', 'image/svg+xml'] };
const fail = (status, message) => Object.assign(new Error(message), { status });
const role = { user_message_chunk: 'user', agent_thought_chunk: 'thought', agent_message_chunk: 'assistant' };

function record(messages, update) {
  const kind = role[update.sessionUpdate];
  if (kind) {
    const text = update.content?.text;
    if (typeof text !== 'string') return;
    const last = messages.at(-1);
    if (last?.kind === kind) {
      last.text += text;
      return { index: messages.length - 1, append: text };
    }
    if (!text.trim()) return;
    messages.push({ kind, text });
  } else if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
    const index = messages.findLastIndex(m => m.kind === 'tool' && m.toolCallId === update.toolCallId);
    const message = { ...(messages[index] || {}), ...update, kind: 'tool', toolKind: update.kind ?? messages[index]?.toolKind };
    if (index >= 0) { messages[index] = message; return { index, message }; }
    messages.push(message);
  } else return;
  return { index: messages.length - 1, message: messages.at(-1) };
}

export function summarizeMessage(msg, index) {
  const result = { ...msg, index };
  const args = msg.rawInput ?? msg.args;
  if (msg.kind === 'tool' && args != null) {
    const json = JSON.stringify(args);
    const argsBytes = Buffer.byteLength(json);
    if (argsBytes > 512) {
      delete result.rawInput;
      delete result.args;
      Object.assign(result, { argsTruncated: true, argsBytes, argsPreview: json.slice(0, 160) });
    }
  }
  return result;
}

function integer(value, fallback, min, max) {
  const n = value === null || value.trim() === '' ? NaN : Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.trunc(n))) : fallback;
}
function page(messages, limit, before = messages.length) {
  const oldestIndex = Math.max(0, before - limit);
  return { messages: messages.slice(oldestIndex, before).map((m, i) => summarizeMessage(m, oldestIndex + i)),
    totalMessages: messages.length, oldestIndex, hasMore: oldestIndex > 0 };
}

function shellVersion() {
  const hash = createHash('sha256');
  for (const name of fs.readdirSync(web, { recursive: true }).sort()) {
    const file = path.join(web, name);
    if (!fs.statSync(file).isFile()) continue;
    const bytes = fs.readFileSync(file);
    hash.update(JSON.stringify([name, bytes.length])).update(bytes);
  }
  return hash.digest('hex').slice(0, 16);
}

async function body(req, attachment = false) {
  const chunks = [];
  let length = 0;
  const limit = attachment ? 6 * 1024 * 1024 : 256 * 1024;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if ((length += chunk.length) > limit) throw fail(413, attachment ? 'attachment_too_large' : 'body_too_large');
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch (err) { if (!(err instanceof SyntaxError)) throw err; }
  throw fail(400, 'invalid_json');
}
function decodeName(value) {
  try { return decodeURIComponent(value); } catch { throw fail(400, 'invalid_path'); }
}
function string(value) {
  if (typeof value !== 'string' || !value.trim()) throw fail(400, 'missing_value');
  return value;
}

export function createGatewayServer(options = {}) {
  const config = { ...getConfig(), ...options.config };
  const pool = options.pool || new AcpPool(config, options.spawnFactory, options.rpcTimeoutMs);
  const staticFiles = new Map(Object.entries(assets).map(([route, [file, mime]]) => {
    let bytes = fs.readFileSync(path.join(web, file));
    if (route === '/sw.js') bytes = Buffer.from(bytes.toString().replace('__SW_CACHE_VERSION__', shellVersion()));
    const etag = 'W/"' + createHash('sha256').update(bytes).digest('base64url') + '"';
    return [route, { bytes, gzip: gzipSync(bytes), mime, etag }];
  }));
  const { signingKey } = loadOrCreateSecrets(config.homeDir);
  const states = new Map(), loading = new Map(), rows = new Map(), newRows = new Map();
  const disk = localState(config.homeDir, pool.clients.map(client => client.source));
  const btwSessions = disk.sides(), sideOwners = new Map();
  for (const [id, side] of btwSessions) sideOwners.set(side.sideSessionId, id);
  const sideIds = new Set(sideOwners.keys());
  const reserved = new Set(), permissions = new Map(), subscribers = new Set();
  const replay = [];
  const epoch = randomUUID();
  let sequence = 0, replayBytes = 0, watching = false;
  const cursor = () => epoch + '.' + sequence;
  const clientFor = row => pool.clients.find(c => c.source === row.source);
  const brain = row => path.join(config.gemini, row.source, 'brain');
  const scopeFor = id => sideOwners.has(id) ? { sessionId: sideOwners.get(id), scope: 'btw' } : { sessionId: id, scope: 'main' };

  function deliver(res, frame) {
    if (res.writableLength > 1024 * 1024) res.destroy();
    else res.write(frame);
  }
  function publish(type, fields) {
    sequence++;
    const frame = 'id: ' + cursor() + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n';
    replay.push({ sequence, frame });
    replayBytes += Buffer.byteLength(frame);
    while (replay.length && (replay.length > 2048 || replayBytes > 2 * 1024 * 1024)) {
      replayBytes -= Buffer.byteLength(replay.shift().frame);
    }
    for (const res of subscribers) deliver(res, frame);
  }
  function addMessage(sessionId, store, update) {
    const patch = record(store.messages, update);
    if (patch?.message) patch.message = summarizeMessage(patch.message, patch.index);
    if (patch) publish('message', { ...scopeFor(sessionId), ...patch });
  }
  for (const client of pool.clients) {
    client.on('update', ({ sessionId, update }) => {
      const side = sideOwners.get(sessionId);
      const store = side ? btwSessions.get(side) : states.get(sessionId);
      if (!store) return;
      // The gateway records submitted text before sending the RPC. Some hosts echo it.
      if (store.running && update.sessionUpdate === 'user_message_chunk') return;
      if (update.sessionUpdate === 'config_option_update') {
        store.info = { ...store.info, configOptions: update.configOptions };
        publish('config', { ...scopeFor(sessionId), info: store.info });
      } else addMessage(sessionId, store, update);
    });
    client.on('permission', ({ id, sessionId, toolCall, options: choices }) => {
      const key = randomUUID();
      const card = { id: key, ...scopeFor(sessionId), toolCall, options: choices };
      permissions.set(key, { client, id, card });
      publish('permission', { card, ...scopeFor(sessionId) });
    });
    client.on('disconnect', () => {
      for (const [key, p] of permissions) if (p.client === client) {
        permissions.delete(key);
        publish('permission_done', { ...scopeFor(p.card.sessionId), ...p.card, id: key });
      }
      for (const state of states.values()) if (state.row.source === client.source) state.stale = true;
      for (const side of btwSessions.values()) if (side.source === client.source) side.needsResume = true;
    });
  }

  function remember(current) {
    for (const s of current) { rows.set(s.sessionId, s); newRows.delete(s.sessionId); }
    return [...newRows.values(), ...current].filter(s => isValidId(s.sessionId) && !sideIds.has(s.sessionId));
  }
  let refreshing, savedCaches = [];
  function saveList(sessions) {
    disk.saveSessions(sessions);
    savedCaches = pool.clients.map(client => client.cache);
  }
  function refreshList() {
    refreshing ??= pool.list({ fresh: true }).then(current => {
      const sessions = remember(current);
      saveList(sessions);
      return sessions;
    }).finally(() => { refreshing = null; });
    return refreshing;
  }
  async function list(fresh = false) {
    if (fresh) return refreshList();
    if (!pool.primary.cache?.length) {
      const cached = disk.sessions();
      if (cached) {
        refreshList().catch(() => {});
        return remember(cached);
      }
      return refreshList();
    }
    if (pool.clients.some(c => c.ready && Date.now() - (c.cachedAt || 0) > 15000)) refreshList().catch(() => {});
    const sessions = remember(await pool.list({ fresh: false }));
    if (!refreshing && pool.clients.some((client, i) => client.cache !== savedCaches[i])) saveList(sessions);
    return sessions;
  }
  async function rowFor(id) {
    if (!isValidId(id) || sideIds.has(id)) throw fail(400, 'invalid_session');
    if (!rows.has(id)) await list(true);
    const row = rows.get(id);
    if (!row) throw fail(404, 'unknown_session');
    return row;
  }
  function stamp(row) { return transcriptStamp(brain(row), row.sessionId); }
  function busy(state) {
    const { row } = state;
    return row.source === 'antigravity' && !state.running && state.ownStamp !== stamp(row) &&
      detectDesktopActivity(brain(row), row.sessionId);
  }
  async function hydrate(row) {
    const id = row.sessionId;
    const previous = states.get(id);
    const currentStamp = stamp(row);
    if (previous && (previous.running || (!previous.stale && previous.stamp === currentStamp))) return previous;
    if (loading.has(id)) return loading.get(id);
    const promise = (async () => {
      const { updates, ...info } = await clientFor(row).loadSession(id, row.cwd);
      const state = { row, info, messages: [], stamp: currentStamp, ownStamp: previous?.ownStamp, running: false };
      for (const update of updates) {
        if (update.sessionUpdate === 'user_message_chunk' && update.content?.type === 'resource_link') {
          const user = state.messages.at(-1);
          const image = replayAttachment(brain(row), id, update.content);
          if (image && user?.kind === 'user') (user.attachments ??= []).push(image);
        } else record(state.messages, update);
      }
      states.set(id, state);
      return state;
    })().finally(() => loading.delete(id));
    loading.set(id, promise);
    return promise;
  }

  function observe(state, force = false) {
    const { row } = state;
    if (row.source !== 'antigravity' || state.running) return;
    const modified = stamp(row);
    if (!force && modified === state.observed && !state.desktopBusy) return;
    const active = busy(state);
    if (active !== !!state.desktopBusy || (active && modified !== state.observed)) {
      state.desktopBusy = active;
      if (active) state.desktopEntries = normalizeDesktopEntries(readTranscriptTail(brain(row), row.sessionId).slice(-40));
      publish('desktop', { sessionId: row.sessionId, scope: 'main', desktopBusy: active, entries: state.desktopEntries || [] });
    }
    state.observed = modified;
  }
  let watchedRow, watcher, debounce;
  function stopWatcher() {
    clearTimeout(debounce);
    debounce = null;
    watcher?.close();
    watcher = null;
  }
  function watchDesktop(row) {
    if (row !== watchedRow) stopWatcher();
    watchedRow = row;
    if (!row || row.source !== 'antigravity' || watcher) return;
    try {
      watcher = fs.watch(transcriptDirectory(brain(row), row.sessionId), { persistent: false }, (_, filename) => {
        if (filename && filename !== 'transcript.jsonl') return;
        if (debounce) return;
        debounce = setTimeout(() => {
          debounce = null;
          const state = states.get(row.sessionId);
          try { if (state) observe(state); }
          catch { publish('resync', {}); }
        }, 60);
      });
      watcher.on('error', stopWatcher);
    } catch { /* The interval also covers unavailable file watchers. */ }
  }
  const monitor = setInterval(() => {
    if (!subscribers.size || watching) return;
    watching = true;
    try { watchDesktop(watchedRow); for (const state of states.values()) observe(state); }
    catch { publish('resync', {}); }
    finally { watching = false; }
  }, 1000).unref();
  const heartbeat = setInterval(() => {
    const frame = 'data: ' + JSON.stringify({ type: 'ping', ts: Date.now() }) + '\n\n';
    for (const res of subscribers) deliver(res, frame);
  }, options.pingIntervalMs ?? 12000).unref();

  function startTurn(client, id, store, text, prompt, { paths, attachments }) {
    const index = store.messages.length;
    const message = { kind: 'user', text, ...(attachments.length ? { attachments } : {}) };
    if (store.sideSessionId) {
      disk.saveSide(sideOwners.get(id), { ...store, seeded: true, messages: [...store.messages, message] });
      store.seeded = true;
    }
    store.running = true;
    store.messages.push(message);
    publish('turn_start', scopeFor(id));
    publish('message', { ...scopeFor(id), index, message: summarizeMessage(message, index) });
    void (async () => {
      let result;
      try { result = await client.promptSession(id, prompt, paths); }
      catch { result = { stopReason: 'error' }; }
      finally {
        store.running = false;
        if (store.row) store.ownStamp = store.stamp = stamp(store.row);
        for (const [key, p] of permissions) {
          const scope = scopeFor(id);
          if (p.card.sessionId === scope.sessionId && p.card.scope === scope.scope) {
            client.pendingPermissions.delete(p.id);
            permissions.delete(key);
            publish('permission_done', { ...scope, id: key });
          }
        }
        if (store.sideSessionId) {
          try { disk.saveSide(sideOwners.get(id), store); }
          catch (err) {
            if (!err.code) throw err;
            result = { stopReason: 'error', error: 'side_save_failed' };
          }
        }
        publish('turn_done', { ...scopeFor(id), ...result });
      }
    })();
  }

  async function change(row, action, data) {
    const id = row.sessionId, client = clientFor(row);
    const sideAction = action.startsWith('btw');
    const lock = (sideAction ? 'side/' : 'main/') + id;
    if (action === 'cancel' || action === 'btw/cancel') {
      const store = sideAction ? btwSessions.get(id) : states.get(id);
      if (store?.running) client.cancelSession(sideAction ? store.sideSessionId : id);
      return {};
    }
    if (reserved.has(lock)) throw fail(409, 'turn_busy');
    reserved.add(lock);
    try {
      const state = await hydrate(row);
      if ((sideAction ? btwSessions.get(id) : state)?.running) throw fail(409, 'turn_busy');
      if (action === 'prompt') {
        if (busy(state)) { observe(state, true); throw fail(409, 'desktop_busy'); }
        const text = string(data.text);
        startTurn(client, id, state, text, text, promptAttachments(brain(row), id, data.attachments));
      } else if (action === 'btw/reset') {
        const side = btwSessions.get(id);
        if (side) {
          await client.closeSession(side.sideSessionId);
          disk.removeSide(id);
          btwSessions.delete(id);
          sideOwners.delete(side.sideSessionId);
          publish('btw_reset', { sessionId: id, scope: 'btw' });
        }
      } else if (action === 'btw') {
        const question = string(data.text);
        const images = promptAttachments(brain(row), id, data.attachments);
        let side = btwSessions.get(id);
        if (!side) {
          const info = await client.newSession(row.cwd);
          sideIds.add(info.sessionId);
          try { await client.setMode(info.sessionId, 'plan'); }
          catch (err) { await client.closeSession(info.sessionId); throw err; }
          side = { sideSessionId: info.sessionId, source: row.source, messages: [], seeded: false };
          sideOwners.set(info.sessionId, id);
          btwSessions.set(id, side);
        }
        if (side.needsResume) {
          await client.resumeSession(side.sideSessionId, row.cwd);
          await client.setMode(side.sideSessionId, 'plan');
          side.needsResume = false;
        }
        const turns = state.messages.filter(m => ['user', 'assistant'].includes(m.kind)).slice(-6)
          .map(m => m.kind + ': ' + m.text.slice(-700)).join('\n');
        const prefix = side.seeded ? '' : 'Read-only side question. Main conversation: ' + row.title +
          '\nDirectory: ' + row.cwd + '\nRecent context:\n' + turns + '\nQuestion:\n';
        startTurn(client, side.sideSessionId, side, question, prefix + question, images);
      } else if (['mode', 'model', 'config'].includes(action)) {
        const info = state.info;
        if (action === 'config') {
          const result = await client.setConfigOption(id, string(data.configId), string(data.value));
          info.configOptions = result.configOptions;
        } else {
          if (action === 'mode') await client.setMode(id, string(data.modeId));
          else await client.setModel(id, string(data.modelId));
          Object.assign(info, await client.resumeSession(id, row.cwd));
        }
        publish('config', { sessionId: id, scope: 'main', info });
        return info;
      } else throw fail(404, 'unknown_route');
      return { accepted: true };
    } finally { reserved.delete(lock); }
  }

  const server = http.createServer(async (req, res) => {
    const started = performance.now();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const acceptsGzip = (req.headers['accept-encoding'] || '').split(',').some(entry => {
      const [encoding, quality = 'q=1'] = entry.trim().toLowerCase().split(/\s*;\s*/);
      return encoding === 'gzip' && Number(quality.slice(2)) > 0;
    });
    function send(status, data, mime = 'application/json', gzip) {
      let bytes = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data));
      res.setHeader('Vary', 'Accept-Encoding');
      if (acceptsGzip && (gzip || bytes.length >= 1024)) {
        bytes = gzip ?? gzipSync(bytes);
        res.setHeader('Content-Encoding', 'gzip');
      }
      res.writeHead(status, { 'Content-Type': mime + '; charset=utf-8', 'Content-Length': bytes.length,
        'Server-Timing': 'gateway;dur=' + (performance.now() - started).toFixed(1) });
      res.end(bytes);
    }
    try {
      const url = new URL(req.url, 'http://localhost');
      const route = url.pathname, get = req.method === 'GET', post = req.method === 'POST';
      if (get && route === '/api/health') return send(200, {
        ready: pool.primary.ready, restarts: pool.primary.restarts, warmSessions: states.size,
      });
      if (get && route === '/pair') {
        if (!consumePairingToken(config.homeDir, url.searchParams.get('code'))) throw fail(403, 'invalid_pairing_code');
        res.writeHead(302, { Location: '/', 'Set-Cookie': createSessionCookie(signingKey, req.headers['x-forwarded-proto'] === 'https') });
        return res.end();
      }
      if (route.startsWith('/api/')) {
        if (!isAuthedRequest(req, signingKey)) throw fail(401, 'pairing_required');
        if (post && !hasCsrfHeader(req)) throw fail(403, 'csrf_header_required');
      }
      if (get && staticFiles.has(route)) {
        const asset = staticFiles.get(route);
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('ETag', asset.etag);
        res.setHeader('Vary', 'Accept-Encoding');
        const tags = (req.headers['if-none-match'] || '').split(',').map(tag => tag.trim());
        if (tags.some(tag => tag === '*' || tag.replace(/^W\//, '') === asset.etag.slice(2))) {
          res.writeHead(304);
          return res.end();
        }
        return send(200, asset.bytes, asset.mime, asset.gzip);
      }
      if (get && route === '/api/events') {
        res.socket?.setNoDelay(true);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
        res.write(': connected\n\n');
        const last = req.headers['last-event-id'] || url.searchParams.get('since');
        if (last) {
          const [instance, n] = last.split('.');
          if (instance !== epoch || !Number.isSafeInteger(+n) || +n < (replay[0]?.sequence ?? sequence + 1) - 1 || +n > sequence) {
            res.write('data: {"type":"resync"}\n\n');
          } else for (const e of replay) if (e.sequence > +n) deliver(res, e.frame);
        }
        subscribers.add(res);
        res.on('close', () => subscribers.delete(res));
        return;
      }
      if (get && route === '/api/sessions') return send(200, { sessions: await list(url.searchParams.has('refresh')) });
      if (post && route === '/api/sessions') {
        const data = await body(req);
        const cwd = data.cwd === undefined ? process.cwd() : string(data.cwd);
        if (!path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory()) throw fail(400, 'invalid_directory');
        const info = await pool.primary.newSession(cwd);
        const row = { sessionId: info.sessionId, title: 'New Session', updatedAt: new Date().toISOString(), cwd, source: config.source };
        newRows.set(row.sessionId, row);
        rows.set(row.sessionId, row);
        states.set(row.sessionId, { row, info, messages: [], stamp: stamp(row), ownStamp: stamp(row) });
        return send(201, row);
      }
      if (get && route === '/api/bootstrap') {
        const sessions = await list(url.searchParams.has('refresh'));
        const id = url.searchParams.get('session') || sessions[0]?.sessionId;
        const limit = integer(url.searchParams.get('limit'), 30, 1, 500);
        if (!id) return send(200, { sessions, active: null, ...page([], limit), pushEnabled: false,
          btw: { ...page([], limit), running: false }, cursor: cursor(), fallbackUrl: readFallbackRemoteUrl(null, config) });
        const row = await rowFor(id);
        const state = await hydrate(row);
        watchDesktop(row);
        observe(state, true);
        const side = btwSessions.get(id);
        return send(200, { sessions, active: row, info: state.info, ...page(state.messages, limit), pushEnabled: false,
          desktopBusy: !!state.desktopBusy, desktopEntries: state.desktopEntries || [], running: !!state.running,
          btw: { ...page(side?.messages || [], limit), running: !!side?.running },
          permissions: [...permissions.values()].map(p => p.card).filter(p => p.sessionId === id),
          cursor: cursor(), fallbackUrl: readFallbackRemoteUrl(id, config) });
      }
      const perm = /^\/api\/permission\/([\w-]+)$/.exec(route);
      if (post && perm) {
        const { optionId } = await body(req);
        const p = permissions.get(perm[1]);
        if (!p) throw fail(404, 'permission_expired');
        if (!p.client.respondPermission(p.id, optionId)) throw fail(400, 'invalid_option');
        permissions.delete(perm[1]);
        publish('permission_done', { ...p.card, id: perm[1] });
        return send(200, {});
      }
      const match = /^\/api\/session\/([^/]+)\/(.+)$/.exec(route);
      if (match) {
        const row = await rowFor(match[1]);
        const action = match[2];
        if (get && action === 'overview') return send(200, await getSessionOverview(brain(row), row.sessionId, row.cwd));
        if (get && (action === 'messages' || action.startsWith('tool/'))) {
          const scope = url.searchParams.get('scope') ?? 'main';
          if (!['main', 'btw'].includes(scope)) throw fail(400, 'invalid_scope');
          const messages = (scope === 'main' ? await hydrate(row) : btwSessions.get(row.sessionId))?.messages || [];
          if (action === 'messages') {
            const before = integer(url.searchParams.get('before'), messages.length, 0, messages.length);
            return send(200, page(messages, integer(url.searchParams.get('limit'), 30, 1, 200), before));
          }
          const toolCallId = decodeName(action.slice(5));
          const tool = messages.findLast(m => m.kind === 'tool' && m.toolCallId === toolCallId);
          if (!tool) throw fail(404, 'unknown_tool');
          return send(200, { toolCallId, title: tool.title ?? null, name: tool.name ?? null, status: tool.status ?? null,
            args: tool.rawInput ?? tool.args ?? null });
        }
        if (post && action === 'attachment') return send(201, saveAttachment(brain(row), row.sessionId, await body(req, true)));
        if (get && (action.startsWith('artifact/') || action.startsWith('upload/'))) {
          const upload = action.startsWith('upload/');
          const name = decodeName(action.slice(action.indexOf('/') + 1));
          if (!upload && name.endsWith('.md')) return send(200, { name, text: readArtifact(brain(row), row.sessionId, name) });
          const { bytes, mimeType } = readImage(brain(row), row.sessionId, name, upload);
          if (upload) res.setHeader('Cache-Control', 'private, max-age=3600');
          if (mimeType === 'image/svg+xml') res.setHeader('Content-Security-Policy', 'sandbox');
          res.writeHead(200, { 'Content-Type': mimeType, 'Content-Length': bytes.length });
          return res.end(bytes);
        }
        if (post) return send(200, await change(row, action, await body(req)));
      }
      throw fail(404, 'unknown_route');
    } catch (err) {
      // Drain any unread request bytes so a large upload can receive its 413 response.
      if (err.status === 413) req.resume();
      const status = err.status || (err.code === 'ENOENT' ? 404 : 502);
      send(status, { error: err.status ? err.message : status === 404 ? 'not_found' : 'gateway_error',
        ...(err.message === 'desktop_busy' ? { desktopBusy: true } : {}) });
    }
  });
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.on('close', () => { stopWatcher(); clearInterval(monitor); clearInterval(heartbeat); pool.stop(); });
  function close() {
    for (const res of subscribers) res.end();
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  }
  const ready = pool.start().then(() => list(true)).then(sessions => {
    if (sessions.length) hydrate(sessions[0]).catch(() => {});
    return sessions;
  });
  ready.catch(() => {}); // Recovery is owned by each persistent client.
  return { server, pool, ready, close };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const config = getConfig();
  const gateway = createGatewayServer({ config });
  gateway.server.listen(config.port, config.host);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => gateway.close());
}
