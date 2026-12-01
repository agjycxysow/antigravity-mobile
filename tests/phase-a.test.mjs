import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { gatewayFixture, events } from './fixture.mjs';
import { createGatewayServer, summarizeMessage } from '../src/server.js';
import { normalizeDesktopEntries, parseDiff } from '../src/overview.js';
import { localState } from '../src/local-state.js';

const route = '/api/session/main/';
const boot = async (f, query = '') => (await f.get('/api/bootstrap?session=main' + query)).json();
const getJson = async (f, action) => (await f.get(route + action)).json();
const emit = (f, update, sessionId = 'main') => f.gateway.pool.primary.emit('update', { sessionId, update });
const raw = file => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const mode = file => fs.statSync(file).mode & 0o777;

test('tool summaries measure UTF-8 bytes, prefer raw input and preserve the original message', () => {
  const small = { kind: 'tool', rawInput: 'x'.repeat(510) };
  assert.deepEqual(summarizeMessage(small, 4), { ...small, index: 4 });
  const big = { kind: 'tool', toolCallId: 'id', title: 'Read', name: 'read', status: 'done', toolKind: 'read',
    rawInput: 'é'.repeat(256), args: 'fallback' };
  const { rawInput, args, ...fields } = big;
  assert.deepEqual(summarizeMessage(big, 5), { ...fields, index: 5, argsTruncated: true, argsBytes: 514,
    argsPreview: JSON.stringify(rawInput).slice(0, 160) });
  assert.equal(big.args, args);
  assert.equal(summarizeMessage({ kind: 'user', args: big.rawInput }, 1).args, big.rawInput);
});

test('bootstrap and scoped history clamp limits, keep absolute indexes and serve lazy tool input', async t => {
  const f = await gatewayFixture(t);
  await boot(f);
  for (let i = 0; i < 505; i++) emit(f, { sessionUpdate: 'tool_call', toolCallId: 't/' + i, args: { data: 'x'.repeat(550) } });
  const response = await f.get('/api/bootstrap?session=main');
  assert.equal(response.headers.get('content-encoding'), 'gzip');
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('vary'), 'Accept-Encoding');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const snapshot = await response.json();
  assert.deepEqual([snapshot.messages.length, snapshot.oldestIndex, snapshot.totalMessages, snapshot.hasMore, snapshot.pushEnabled],
    [30, 477, 507, true, false]);
  assert.deepEqual(snapshot.btw, { messages: [], totalMessages: 0, oldestIndex: 0, hasMore: false, running: false });
  assert.equal((await boot(f, '&limit=999')).messages.length, 500);
  assert.equal((await boot(f, '&limit=0')).messages.length, 1);
  assert.equal((await boot(f, '&limit=abc')).messages.length, 30);
  const earlier = await getJson(f, 'messages?before=477&limit=700&scope=main');
  assert.deepEqual(earlier.messages.map(m => m.index), Array.from({ length: 200 }, (_, i) => 277 + i));
  assert.equal(earlier.messages.at(-1).args, undefined);
  assert.deepEqual(await getJson(f, 'messages?before=-20'), { messages: [], oldestIndex: 0, totalMessages: 507, hasMore: false });
  assert.equal((await getJson(f, 'tool/t%2F504')).args.data.length, 550);
  assert.deepEqual(await getJson(f, 'tool/t%2F504?scope=btw'), { error: 'unknown_tool' });
  assert.equal((await f.get(route + 'messages?scope=other')).status, 400);

  const stream = await events(f);
  try {
    await f.post(route + 'btw', { text: 'inspect' });
    await stream.until(e => e.type === 'turn_done');
    const side = (await boot(f, '&limit=1')).btw;
    assert.ok(side.hasMore);
    const history = await getJson(f, 'messages?before=' + side.oldestIndex + '&scope=btw');
    assert.equal(history.messages[0].text, 'inspect');
    assert.equal((await getJson(f, 'tool/tool-1?scope=btw')).title, 'Read');
  } finally { await stream.close(); }
  for (const action of ['messages', 'tool/x', 'upload/image.png', 'artifact/image.png', 'attachment']) {
    assert.equal((await fetch(f.base + route + action, { method: action === 'attachment' ? 'POST' : 'GET' })).status, 401);
  }
});

test('JSON gzip threshold uses serialized bytes and respects identity and gzip quality zero', async t => {
  const f = await gatewayFixture(t);
  await boot(f);
  const tool = { toolCallId: 'a', title: null, name: null, status: null, args: '' };
  const overhead = Buffer.byteLength(JSON.stringify(tool));
  for (const length of [1023, 1024]) {
    emit(f, { sessionUpdate: 'tool_call', toolCallId: 'a', args: 'x'.repeat(length - overhead) });
    for (const encoding of ['gzip', 'identity', 'gzip;q=0']) {
      const res = await fetch(f.base + route + 'tool/a', { headers: { cookie: f.cookie, 'Accept-Encoding': encoding } });
      assert.equal(res.headers.get('content-encoding'), length === 1024 && encoding === 'gzip' ? 'gzip' : null);
      assert.equal((await res.text()).length, length);
    }
  }
});

test('disk cache returns immediately while a cold ACP list is pending, then refreshes atomically', async t => {
  const f = await gatewayFixture(t);
  await f.get('/api/sessions?refresh=1');
  const file = path.join(f.config.homeDir, 'sessions-cache.json');
  assert.equal(mode(file), 0o600);
  const cached = JSON.parse(fs.readFileSync(file));
  cached[0].title = 'Cached title';
  fs.writeFileSync(file, JSON.stringify(cached));
  f.gateway.pool.primary.cache = null;
  const pending = Promise.withResolvers();
  const list = t.mock.method(f.gateway.pool, 'list', () => pending.promise);
  try {
    const result = await (await f.get('/api/sessions')).json();
    assert.deepEqual(result.sessions, cached);
    assert.deepEqual(list.mock.calls[0].arguments, [{ fresh: true }]);
  } finally { pending.resolve([{ ...cached[0], title: 'Fresh title' }]); }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.parse(fs.readFileSync(file))[0].title, 'Fresh title');
  const disk = localState(f.config.homeDir, ['antigravity']);
  for (const value of ['{', '{}', '[null]', '[{"sessionId":"bad/row"}]']) {
    fs.writeFileSync(file, value);
    assert.equal(disk.sessions(), null);
  }
});

test('a restarted gateway serves its saved list before the primary ACP worker is ready', async t => {
  const f = await gatewayFixture(t);
  const sessions = (await (await f.get('/api/sessions?refresh=1')).json()).sessions;
  const primary = Object.assign(new EventEmitter(), { source: 'antigravity', ready: false });
  const secondary = Object.assign(new EventEmitter(), { source: 'antigravity-cli', ready: false });
  const pending = Promise.withResolvers();
  const pool = { clients: [primary, secondary], primary, start: () => pending.promise, list: () => pending.promise, stop() {} };
  const gateway = createGatewayServer({ config: f.config, pool });
  try {
    await new Promise(resolve => gateway.server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + gateway.server.address().port;
    const response = await fetch(url + '/api/sessions', { headers: { cookie: f.cookie }, signal: AbortSignal.timeout(2000) });
    assert.deepEqual((await response.json()).sessions, sessions);
  } finally {
    pending.resolve([]);
    await gateway.ready;
    await gateway.close();
  }
});

test('side turn saves before completion, restores on restart, resumes with plan mode and resets', async t => {
  const f = await gatewayFixture(t);
  const file = path.join(f.config.homeDir, 'btw/main.json');
  const stream = await events(f);
  let first;
  try {
    await f.post(route + 'btw', { text: 'ask-permission' });
    const ask = await stream.until(e => e.type === 'permission');
    first = JSON.parse(fs.readFileSync(file));
    assert.deepEqual(first.messages.map(m => m.text), ['ask-permission']);
    assert.equal(first.seeded, true);
    assert.equal(mode(file), 0o600);
    assert.equal(mode(path.dirname(file)), 0o700);
    await f.post('/api/permission/' + ask.card.id, { optionId: 'allow' });
    await stream.until(e => e.type === 'turn_done');
  } finally { await stream.close(); }
  const previous = (await boot(f)).btw;
  await f.restart();
  await f.gateway.ready;
  const restored = await boot(f);
  assert.deepEqual(restored.btw, previous);
  assert.ok(!restored.sessions.some(row => row.sessionId === first.sideSessionId));
  const after = await events(f);
  try {
    const offset = f.wire().length;
    await f.post(route + 'btw', { text: 'continue' });
    await after.until(e => e.type === 'turn_done');
    const calls = f.wire().slice(offset).filter(c => c.params?.sessionId === first.sideSessionId);
    assert.deepEqual(calls.map(c => c.method), ['session/resume', 'session/set_mode', 'session/prompt']);
    assert.equal(calls[1].params.modeId, 'plan');
    assert.equal(calls[2].params.prompt[0].text, 'continue');
    await f.post(route + 'btw/reset');
    assert.equal(fs.existsSync(file), false);
  } finally { await after.close(); }
});

test('watcher publishes normalized desktop updates promptly, and polls when logs appear later', async t => {
  const f = await gatewayFixture(t);
  const dir = path.join(f.sessionDir, '.system_generated/logs');
  fs.rmdirSync(dir);
  await boot(f);
  const s = await events(f);
  try {
    fs.mkdirSync(dir);
    const file = path.join(dir, 'transcript.jsonl');
    const append = (step_index, entry) => fs.appendFileSync(file, JSON.stringify({ step_index, ...entry }) + '\n');
    append(1, { role: 'user', content: [{ text: 'first' }] });
    const polled = await s.until(e => e.type === 'desktop' && e.entries.at(-1)?.text === 'first');
    assert.equal(polled.entries[0].kind, 'user');
    const start = performance.now();
    append(2, { thinking: 'Checking', tool_calls: [{ function: { name: 'Read', arguments: 'a' } }], status: 'running' });
    const live = await s.until(e => e.type === 'desktop' && e.entries.at(-1)?.title === 'Read');
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 350, 'watch latency ' + elapsed + ' ms');
    assert.deepEqual(live.entries.slice(-2).map(e => [e.kind, e.text]), [['thought', 'Checking'], ['tool', 'a']]);
  } finally { await s.close(); }
  assert.equal(normalizeDesktopEntries([{ newField: true }])[0].text, '{"newField":true}');
});

const samples = new Map([
  ['image/png', Buffer.from('89504e47', 'hex')], ['image/jpeg', Buffer.from('ffd8ff', 'hex')],
  ['image/webp', Buffer.from('RIFF1234WEBP')], ['image/gif', Buffer.from('GIF89a')],
]);
test('uploads validate their bytes and size, round-trip privately and reach both ACP prompts as file links', async t => {
  const f = await gatewayFixture(t);
  const payload = (mimeType, bytes) => ({ name: '../display name', mimeType, dataBase64: bytes.toString('base64') });
  const post = data => f.post(route + 'attachment', data);
  const denied = await fetch(f.base + route + 'attachment', { method: 'POST', headers: { cookie: f.cookie } });
  assert.equal(denied.status, 403);
  let image;
  for (const [mime, bytes] of samples) {
    const response = await post(payload(mime, bytes));
    assert.equal(response.status, 201);
    image = await response.json();
    assert.equal(image.name, '../display name');
    assert.equal(image.id, 'main');
    assert.equal(image.size, bytes.length);
    assert.match(image.filename, /^[0-9a-f-]{36}\.(?:png|jpg|webp|gif)$/);
    const saved = path.join(f.sessionDir, 'uploads', image.filename);
    assert.equal(mode(saved), 0o600);
    assert.equal(mode(path.dirname(saved)), 0o700);
    const res = await f.get(image.url);
    assert.equal(res.headers.get('content-type'), mime);
    assert.equal(res.headers.get('cache-control'), 'private, max-age=3600');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
  }
  for (const data of [payload('image/png', samples.get('image/jpeg')), payload('image/svg+xml', Buffer.from('<svg/>')),
    payload('image/gif', Buffer.from('GIF00a')), { ...payload('image/gif', Buffer.from('GIF87a')), dataBase64: '!!!!' }]) {
    const res = await post(data);
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'invalid_image' });
  }
  const full = Buffer.alloc(4 * 1024 * 1024);
  samples.get('image/png').copy(full);
  assert.equal((await post(payload('image/png', full))).status, 201);
  for (const length of [full.length + 1, 5 * 1024 * 1024]) {
    const res = await post(payload('image/png', Buffer.alloc(length)));
    assert.equal(res.status, 413);
    assert.deepEqual(await res.json(), { error: 'attachment_too_large' });
  }
  assert.equal((await f.post(route + 'prompt', { text: 'x'.repeat(256 * 1024) })).status, 413);
  for (const action of ['prompt', 'btw']) {
    for (const attachments of [null, {}, [null], [{ ...image, mimeType: 'image/png' }], [{ ...image, filename: '../a' }]]) {
      assert.equal((await f.post(route + action, { text: 'inspect', attachments })).status, 400);
    }
    const stream = await events(f);
    try {
      assert.equal((await f.post(route + action, { text: 'inspect', attachments: [image] })).status, 200);
      await stream.until(e => e.type === 'turn_done');
      const snapshot = await boot(f);
      const store = action === 'btw' ? snapshot.btw : snapshot;
      const sent = store.messages.findLast(m => m.kind === 'user');
      assert.equal(sent.attachments[0].url, image.url);
      assert.equal(sent.text, 'inspect');
      const prompt = f.wire().findLast(p => p.method === 'session/prompt').params.prompt;
      assert.equal(prompt.length, 2);
      assert.equal(prompt[1].uri, pathToFileURL(path.join(f.sessionDir, 'uploads', image.filename)).href);
      assert.ok(!prompt[0].text.includes(image.filename));
    } finally { await stream.close(); }
  }
  const prompt = f.wire().find(packet => packet.method === 'session/prompt' && packet.params.sessionId === 'main').params.prompt;
  const client = f.gateway.pool.primary;
  t.mock.method(client, 'loadSession', async () => ({ updates: prompt.map(content => ({ sessionUpdate: 'user_message_chunk', content })) }));
  client.emit('disconnect');
  const replayed = (await boot(f)).messages[0];
  assert.equal(replayed.text, 'inspect');
  assert.equal(replayed.attachments[0].name, image.name);
  assert.equal(replayed.attachments[0].url, image.url);
  fs.symlinkSync(path.join(f.sessionDir, 'uploads', image.filename), path.join(f.sessionDir, 'uploads', 'alias.gif'));
  assert.equal((await f.get(route + 'upload/alias.gif')).status, 400);
  assert.equal((await f.get(route + 'upload/..%2Fa.png')).status, 400);
  assert.equal((await f.get('/api/session/cli/upload/' + image.filename)).status, 404);
});

test('overview retains Markdown, validates binary artifacts and groups a bounded Git patch by file', async t => {
  const f = await gatewayFixture(t);
  const mimeFiles = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml' };
  for (const [ext, mime] of Object.entries(mimeFiles)) {
    const bytes = samples.get(mime) || Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    fs.writeFileSync(path.join(f.sessionDir, 'My image.' + ext), bytes);
  }
  fs.writeFileSync(path.join(f.sessionDir, 'notes.md'), 'Notes');
  fs.writeFileSync(path.join(f.sessionDir, '.system_generated/logs/transcript.jsonl'),
    JSON.stringify({ step_index: 1, status: 'done', tool_calls: [{ name: 'invoke_subagent', args: { name: 'Review', task: 'Check the patch' } }] }));
  execFileSync('git', ['init', '-q'], { cwd: f.repo });
  for (const file of ['a.txt', 'b space.txt']) fs.writeFileSync(path.join(f.repo, file), 'before\n');
  execFileSync('git', ['add', '.'], { cwd: f.repo });
  fs.unlinkSync(path.join(f.repo, 'a.txt'));
  fs.writeFileSync(path.join(f.repo, 'b space.txt'), 'new\n'.repeat(22000));
  const overview = await getJson(f, 'overview');
  assert.deepEqual(overview.artifacts, ['notes.md']);
  assert.deepEqual(overview.subagentPreviews, [{ name: 'Review', status: 'done', text: 'Check the patch' }]);
  assert.equal(overview.mediaArtifacts.length, 5);
  for (const artifact of overview.mediaArtifacts) {
    const res = await f.get(artifact.url);
    assert.equal(res.headers.get('content-type'), artifact.mimeType);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    if (artifact.mimeType === 'image/svg+xml') assert.equal(res.headers.get('content-security-policy'), 'sandbox');
    assert.equal((await res.arrayBuffer()).byteLength, artifact.size);
  }
  assert.equal(overview.git.truncated, false);
  assert.deepEqual(overview.git.files.map(f => [f.path, f.additions, f.deletions]), [['a.txt', 0, 1], ['b space.txt', 22000, 1]]);
  assert.equal(overview.git.files.map(f => f.patch).join(''), overview.git.diff);
  assert.deepEqual(parseDiff(''), []);
  fs.writeFileSync(path.join(f.repo, 'b space.txt'), 'new\n'.repeat(80000));
  assert.equal((await getJson(f, 'overview')).git.truncated, true);
  fs.writeFileSync(path.join(f.sessionDir, 'wrong.png'), '<html/>');
  assert.equal((await f.get(route + 'artifact/wrong.png')).status, 400);
  fs.writeFileSync(path.join(f.sessionDir, 'large.jpg'), Buffer.alloc(8 * 1024 * 1024 + 1));
  assert.equal((await f.get(route + 'artifact/large.jpg')).status, 413);
  fs.symlinkSync(path.join(f.sessionDir, 'My image.jpg'), path.join(f.sessionDir, 'alias.jpg'));
  assert.equal((await f.get(route + 'artifact/alias.jpg')).status, 400);
});

test('simulated DOM patches only changed Markdown blocks and recognizes a streamed table delimiter', () => {
  const nodes = [];
  const container = { children: nodes, append(n) { nodes.push(n); }, get lastElementChild() { return nodes.at(-1); } };
  const htmlWrites = [];
  const document = { createElement() { return { set innerHTML(html) {
    htmlWrites.push(html);
    const node = { html, replaceWith(other) { nodes[nodes.indexOf(node)] = other; }, remove() { nodes.splice(nodes.indexOf(node), 1); } };
    this.content = { firstElementChild: node };
  } }; } };
  const { patchProse, markdown } = vm.runInNewContext(raw('web/app.js').split('let state =')[0] + '\n({ patchProse, markdown })', { document });
  patchProse(container, 'Header\n> Quote\n\nTail');
  const [header, quote] = nodes;
  htmlWrites.length = 0;
  patchProse(container, 'Header\n> Quote\n\nTail grows');
  assert.deepEqual(htmlWrites, ['<p>Tail grows</p>']);
  assert.equal(nodes[0], header);
  assert.equal(nodes[1], quote);
  let input = 'Header\n|Name|\n|-';
  patchProse(container, input);
  input += '--|\n|Row|';
  patchProse(container, input);
  assert.equal(nodes.map(n => n.html).join(''), markdown(input));
  assert.match(markdown('- one\n  1. two\n- three'), /<ul><li>one<ol><li>two<\/li><\/ol><\/li><li>three/);
  assert.match(markdown('![ok](/api/session/main/artifact/a.png)'), /<img /);
  for (const url of ['https://example.org/a.png', '//example.org', '/api/session/main/upload/%2e%2e', 'javascript:x'])
    assert.doesNotMatch(markdown('![no](' + url + ')'), /<img /);
});

test('served worker hashes shell content and refreshes its offline fallback without caching APIs', async t => {
  const f = await gatewayFixture(t);
  const response = await f.get('/sw.js');
  const worker = await response.text();
  const hash = createHash('sha256');
  for (const name of fs.readdirSync(new URL('../web/', import.meta.url)).sort()) {
    const bytes = Buffer.from(raw('web/' + name));
    hash.update(JSON.stringify([name, bytes.length])).update(bytes);
  }
  assert.ok(worker.includes(hash.digest('hex').slice(0, 16)));
  assert.ok(!worker.includes('__SW_CACHE_VERSION__'));
  const cache = new Map([['/app.js', new Response('old')]]);
  const handlers = {};
  let offline = false;
  vm.runInNewContext(worker, {
    self: { location: { origin: f.base }, addEventListener(key, fn) { handlers[key] = fn; } }, URL,
    caches: { open: () => ({ match: key => cache.get(key)?.clone(), put: (key, value) => cache.set(key, value) }) },
    fetch: async () => { if (offline) throw new TypeError('offline'); return new Response('fresh'); },
  });
  function request(path, method = 'GET') {
    let result;
    handlers.fetch({ request: { url: f.base + path, method }, respondWith(p) { result = p; } });
    return result;
  }
  assert.equal(await (await request('/app.js')).text(), 'fresh');
  offline = true;
  assert.equal(await (await request('/app.js')).text(), 'fresh');
  for (const path of ['/api/bootstrap', '/pair?code=redacted', '/?x=1']) assert.equal(request(path), undefined);
  assert.equal(request('/app.js', 'POST'), undefined);
});
