import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { events, gatewayFixture } from './fixture.mjs';

test('health, pairing redirect, warm single-response bootstrap and both data stores', async t => {
  const f = await gatewayFixture(t);
  const secondary = f.gateway.pool.clients[1];
  await secondary.start();
  await secondary.refresh;
  assert.ok(secondary.cache, 'startup warmed the optional session list');
  assert.equal((await (await f.get('/api/health')).json()).ready, true);
  assert.equal(f.pair.status, 302); assert.equal(f.pair.headers.get('location'), '/');
  assert.match(f.pair.headers.get('set-cookie'), /HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000/);
  assert.equal((await fetch(f.base + '/pair?code=' + f.token)).status, 403);
  const res = await f.get('/api/bootstrap?session=main');
  assert.match(res.headers.get('server-timing'), /gateway;dur=/);
  const boot = await res.json();
  assert.equal(boot.active.sessionId, 'main');
  assert.equal(boot.messages[1].text, 'Existing answer');
  assert.equal(Object.hasOwn(boot, 'overview'), false);
  assert.equal(boot.info.configOptions.length, 3);
  assert.deepEqual(new Set(boot.sessions.map(s => s.source)), new Set(['antigravity','antigravity-cli']));
  assert.equal((await (await f.get('/api/sessions')).json()).sessions.length, 2);
  await f.get('/api/bootstrap?session=main');
  assert.equal(f.wire().filter(p => p.method === 'session/load').length, 1);
  assert.equal((await (await f.get('/api/bootstrap?session=cli')).json()).active.source, 'antigravity-cli');
});

test('cold optional list stays in the background and an explicit refresh joins it', async t => {
  const f = await gatewayFixture(t);
  const pool = f.gateway.pool;
  const secondary = pool.clients[1];
  await pool.list({ fresh: true });
  await secondary.start();
  await secondary.refresh;
  secondary.cache = null;
  const response = Promise.withResolvers();
  const rpc = t.mock.method(secondary, 'call', () => response.promise);
  try {
    const first = await Promise.race([
      pool.list({ fresh: false }),
      new Promise(resolve => setImmediate(() => resolve(null))),
    ]);
    assert.deepEqual(first?.map(s => s.sessionId), ['main']);
    let refreshed = false;
    const fresh = pool.list({ fresh: true }).then(rows => { refreshed = true; return rows; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(refreshed, false);
    assert.equal(rpc.mock.callCount(), 1);
    assert.equal(rpc.mock.calls[0].arguments[0], 'session/list');
    response.resolve({ sessions: [{ sessionId: 'cli', cwd: f.repo }] });
    assert.ok((await fresh).some(s => s.sessionId === 'cli'));
    assert.ok((await pool.list({ fresh: false })).some(s => s.sessionId === 'cli'));
  } finally { response.resolve({ sessions: [] }); }
});

test('primary health and sessions survive optional ACP initialization and list failures', async t => {
  const f = await gatewayFixture(t);
  const pool = f.gateway.pool;
  const secondary = pool.clients[1];
  await secondary.start();
  t.mock.method(secondary, 'listSessions', async () => { throw new Error('optional connection lost'); });
  assert.deepEqual((await pool.list({ fresh: true })).map(s => s.sessionId), ['main']);

  const exited = once(secondary.proc, 'exit');
  secondary.stop();
  await exited;
  await pool.start();
  assert.equal(secondary.ready, false);
  assert.equal((await (await f.get('/api/health')).json()).ready, true);
  const boot = await (await f.get('/api/bootstrap?refresh=1')).json();
  assert.deepEqual(boot.sessions.map(s => s.sessionId), ['main']);
  assert.equal(boot.active.sessionId, 'main');
  t.mock.method(pool.primary, 'listSessions', async () => { throw new Error('primary disconnected'); });
  await assert.rejects(pool.list(), /primary disconnected/);
});

test('leading blank chunks create no message or SSE index, interior whitespace still appends', async t => {
  const f = await gatewayFixture(t);
  const boot = await (await f.get('/api/bootstrap?session=main')).json();
  const chunk = (sessionUpdate, text) => f.gateway.pool.primary.emit('update', {
    sessionId: 'main', update: { sessionUpdate, content: { type: 'text', text } },
  });
  chunk('agent_thought_chunk', ' \n');
  chunk('user_message_chunk', '\t');
  chunk('agent_thought_chunk', 'First');
  chunk('agent_thought_chunk', ' ');
  chunk('agent_thought_chunk', 'word');
  const sse = await events(f, boot.cursor);
  try {
    await sse.until(e => e.append === 'word');
    const changes = sse.seen.filter(e => e.type === 'message');
    assert.deepEqual(changes.map(e => e.index), Array(3).fill(boot.messages.length));
    assert.deepEqual(changes.map(e => e.message?.text ?? e.append), ['First', ' ', 'word']);
    const snapshot = await (await f.get('/api/bootstrap?session=main')).json();
    assert.deepEqual(snapshot.messages.slice(boot.messages.length), [{ kind: 'thought', text: 'First word', index: boot.messages.length }]);
  } finally { await sse.close(); }
});

test('new session streams thought, tool, approval and reply; reconnect replays missed events', async t => {
  const f = await gatewayFixture(t);
  const created = await f.post('/api/sessions', { cwd: f.repo });
  assert.equal(created.status, 201);
  const row = await created.json();
  const route = '/api/session/' + row.sessionId;
  const boot = await (await f.get('/api/bootstrap?session=' + row.sessionId)).json();
  const sse = await events(f);
  try {
    for (const optionId of ['allow','deny']) {
      const from = sse.seen.length;
      assert.equal((await f.post(route + '/prompt', { text: 'ask-permission' })).status, 200);
      const ask = await sse.until(e => e.type === 'permission', from);
      const snapshot = await (await f.get('/api/bootstrap?session=' + row.sessionId)).json();
      assert.equal(snapshot.permissions[0].id, ask.card.id);
      assert.ok(snapshot.running);
      assert.equal((await f.post('/api/permission/' + ask.card.id, { optionId: 'unknown' })).status, 400);
      assert.equal((await f.post('/api/permission/' + ask.card.id, { optionId })).status, 200);
      const done = await sse.until(e => e.type === 'turn_done', from);
      assert.equal(done.stopReason, 'end_turn');
      assert.ok(sse.seen.slice(from).some(e => e.message?.kind === 'thought'));
      assert.ok(sse.seen.slice(from).some(e => e.message?.kind === 'tool'));
      assert.ok(sse.seen.slice(from).some(e => e.message?.text === 'Decision ' + optionId));
      assert.deepEqual(f.wire().findLast(p => !p.method).result.outcome, { outcome: 'selected', optionId });
    }
    const replay = await events(f, boot.cursor);
    try { assert.equal((await replay.until(e => e.type === 'turn_done')).sessionId, row.sessionId); }
    finally { await replay.close(); }
  } finally { await sse.close(); }
});

test('cancel sends notification and current configuration round trips', async t => {
  const f = await gatewayFixture(t);
  const url = '/api/session/main/';
  const sse = await events(f);
  try {
    await f.post(url + 'prompt', { text: 'hold' });
    await sse.until(e => e.message?.kind === 'thought');
    assert.equal((await f.post(url + 'prompt', { text: 'duplicate' })).status, 409);
    await f.post(url + 'cancel');
    assert.equal((await sse.until(e => e.type === 'turn_done')).stopReason, 'cancelled');
    assert.ok(!Object.hasOwn(f.wire().find(p => p.method === 'session/cancel'), 'id'));
    for (const [configId,value] of [['model','model-b'],['thought_level','high'],['mode','plan']]) {
      const info = await (await f.post(url + 'config', { configId,value })).json();
      assert.equal(info.configOptions.find(o => o.id === configId).currentValue, value);
    }
    assert.equal((await f.post(url + 'mode', { modeId: 'default' })).status, 200);
    assert.equal((await f.post(url + 'model', { modelId: 'model-a' })).status, 200);
    assert.ok(f.wire().some(p => p.method === 'session/set_mode'));
    assert.ok(f.wire().some(p => p.method === 'session/set_model'));
  } finally { await sse.close(); }
});

test('external recent writes and older in-progress steps block prompt and stream read-only transcript', async t => {
  const f = await gatewayFixture(t);
  const log = path.join(f.sessionDir,'.system_generated/logs/transcript.jsonl');
  const step = { step_index: 1, status: 'IN_PROGRESS', content: 'desktop started' };
  fs.writeFileSync(log, JSON.stringify(step) + '\n');
  const sse = await events(f);
  try {
    const boot = await (await f.get('/api/bootstrap?session=main')).json();
    assert.equal(boot.desktopBusy, true);
    let conflict = await f.post('/api/session/main/prompt', { text: 'stop here' });
    assert.equal(conflict.status, 409);
    assert.deepEqual(await conflict.json(), { error:'desktop_busy', desktopBusy:true });
    fs.appendFileSync(log, JSON.stringify({ ...step, step_index:2, content:'desktop streaming' }) + '\n');
    const live = await sse.until(e => e.type === 'desktop' && e.entries.at(-1)?.step_index === 2);
    assert.equal(live.entries.at(-1).content,'desktop streaming');
    const old = new Date(Date.now()-30000);
    fs.utimesSync(log, old, old);
    conflict = await f.post('/api/session/main/prompt', { text: 'still locked' });
    assert.equal(conflict.status, 409);
    assert.ok(!f.wire().some(p => p.method === 'session/prompt'));
    fs.appendFileSync(log, JSON.stringify({ step_index:3,status:'DONE' }) + '\n');
    fs.utimesSync(log,old,old);
    assert.equal((await f.post('/api/session/main/prompt', { text:'now free' })).status, 200);
  } finally { await sse.close(); }
});

test('btw isolates prompts, plan mode, first-turn context, persistence and reset', async t => {
  const f = await gatewayFixture(t);
  const sse = await events(f);
  try {
    for (const question of ['one','two']) {
      const from = sse.seen.length;
      assert.equal((await f.post('/api/session/main/btw', { text: question })).status, 200);
      await sse.until(e => e.type === 'turn_done' && e.scope === 'btw', from);
      assert.ok(sse.seen.slice(from).some(e => e.type === 'message' && e.scope === 'btw' && e.sessionId === 'main'));
    }
    const wire = f.wire();
    const prompts = wire.filter(p => p.method === 'session/prompt');
    assert.equal(prompts.length, 2);
    const sideId = prompts[0].params.sessionId;
    assert.notEqual(sideId, 'main');
    assert.equal(prompts[1].params.sessionId, sideId);
    assert.match(prompts[0].params.prompt[0].text, /初始对话[\s\S]+Existing answer[\s\S]+one/);
    assert.equal(prompts[1].params.prompt[0].text, 'two');
    const mode = wire.find(p => p.method === 'session/set_mode');
    assert.deepEqual(mode.params, { sessionId: sideId, modeId: 'plan' });
    assert.ok(wire.indexOf(mode) < wire.indexOf(prompts[0]));
    assert.ok(!wire.some(p => p.method === 'session/prompt' && p.params.sessionId === 'main'));
    const boot = await (await f.get('/api/bootstrap?session=main')).json();
    assert.equal(boot.messages.length, 2);
    assert.deepEqual(boot.btw.messages.filter(m => m.kind === 'user').map(m => m.text), ['one','two']);
    assert.equal((await f.post('/api/session/main/btw/reset')).status, 200);
    assert.ok(f.wire().some(p => p.method === 'session/close' && p.params.sessionId === sideId));
    assert.equal((await (await f.get('/api/bootstrap?session=main&refresh=1')).json()).btw.messages.length, 0);
    assert.ok(!(await (await f.get('/api/sessions?refresh=1')).json()).sessions.some(s => s.sessionId === sideId));
  } finally { await sse.close(); }
});

test('overview reads Markdown, subagents, steps and bounded Git diff', async t => {
  const f = await gatewayFixture(t);
  fs.writeFileSync(path.join(f.sessionDir,'plan.md'), '# Plan');
  fs.mkdirSync(path.join(f.sessionDir,'.system_generated/subagents/review'), { recursive:true });
  fs.mkdirSync(path.join(f.sessionDir,'.system_generated/steps'));
  fs.writeFileSync(path.join(f.sessionDir,'.system_generated/steps/1'),'');
  execFileSync('git',['init','-q'], { cwd:f.repo });
  const file = path.join(f.repo,'tracked.txt');
  fs.writeFileSync(file,'before\n');
  execFileSync('git',['add','tracked.txt'], { cwd:f.repo });
  fs.writeFileSync(file,'after\n');
  const overview = await (await f.get('/api/session/main/overview')).json();
  assert.deepEqual(overview.artifacts,['plan.md']);
  assert.deepEqual(overview.subagents,['review']);
  assert.deepEqual(overview.steps,['1']);
  assert.match(overview.git.diff,/\+after/);
  assert.match(overview.git.status,/tracked.txt/);
  assert.deepEqual(await (await f.get('/api/session/main/artifact/plan.md')).json(), { name:'plan.md', text:'# Plan' });
});

test('ACP crash ends a pending turn and a restarted worker reloads the session', async t => {
  const f = await gatewayFixture(t);
  const sse = await events(f);
  try {
    await f.post('/api/session/main/prompt', { text:'hold' });
    await sse.until(e => e.message?.kind === 'thought');
    const exited = once(f.processes[0], 'exit');
    f.processes[0].kill();
    await exited;
    assert.equal((await sse.until(e => e.type === 'turn_done')).stopReason, 'error');
    for (let i=0;i<60 && !f.gateway.pool.primary.ready;i++) await delay(50);
    assert.ok(f.gateway.pool.primary.ready);
    assert.equal((await f.get('/api/bootstrap?session=main')).status,200);
    assert.equal(f.wire().filter(p => p.method === 'session/load').length,2);
  } finally { await sse.close(); }
});

test('startup warms the latest session and only the overview route invokes git', async t => {
  const f = await gatewayFixture(t);
  let health;
  for (let i = 0; i < 30; i++) {
    health = await (await f.get('/api/health')).json();
    if (health.warmSessions) break;
    await delay(25);
  }
  assert.deepEqual(health, {ready:true,restarts:0,warmSessions:1});
  assert.deepEqual(f.wire().filter(p => p.method === 'session/load').map(p => p.params.sessionId), ['main']);
  const bin = path.join(f.dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\necho "$@" >> git-calls\nsleep .1\n', {mode:0o700});
  const originalPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + originalPath;
  try {
    const boot = await (await f.get('/api/bootstrap')).json();
    assert.equal(Object.hasOwn(boot, 'overview'), false);
    const calls = path.join(f.repo, 'git-calls');
    assert.equal(fs.existsSync(calls), false);
    assert.equal((await f.get('/api/session/main/overview')).status, 200);
    assert.match(fs.readFileSync(calls, 'utf8'), /status --porcelain/);
    assert.match(fs.readFileSync(calls, 'utf8'), /diff --no-ext-diff/);
    assert.equal(f.wire().filter(p => p.method === 'session/load').length, 1);
  } finally { process.env.PATH = originalPath; }
});

test('static shell negotiates gzip and weak ETags, API responses remain private', async t => {
  const f = await gatewayFixture(t);
  const url = f.base + '/app.js';
  const asset = await fetch(url, {headers:{'accept-encoding':'gzip'}});
  const etag = asset.headers.get('etag');
  assert.match(etag, /^W\/"[^"]+"$/);
  assert.equal(asset.headers.get('cache-control'), 'no-cache');
  assert.equal(asset.headers.get('content-encoding'), 'gzip');
  const raw = await fetch(url, {headers:{'accept-encoding':'gzip;q=0'}});
  assert.equal(raw.headers.get('content-encoding'), null);
  assert.equal(await asset.text(), await raw.text());
  const cached = await fetch(url, {headers:{'if-none-match':etag}});
  assert.equal(cached.status, 304);
  assert.equal(await cached.text(), '');
  assert.equal((await f.get('/api/bootstrap')).headers.get('cache-control'), 'no-store');
  assert.equal(f.gateway.server.keepAliveTimeout, 65000);
  assert.equal(f.gateway.server.headersTimeout, 66000);
});

test('heartbeats do not advance cursor and Last-Event-ID resumes the missed frames', async t => {
  const f = await gatewayFixture(t, {pingIntervalMs:25});
  const boot = async () => (await f.get('/api/bootstrap?session=main')).json();
  const cursor = (await boot()).cursor;
  const live = await events(f, cursor);
  try {
    const ping = await live.until(e => e.type === 'ping');
    assert.ok(Number.isFinite(ping.ts));
    assert.equal((await boot()).cursor, cursor);
  } finally { await live.close(); }
  f.gateway.pool.primary.emit('update', {sessionId:'main',update:{
    sessionUpdate:'agent_message_chunk',content:{type:'text',text:' missed'}}});
  const replay = await events(f, 'obsolete.1', {'Last-Event-ID':cursor});
  try {
    assert.equal((await replay.until(e => e.type === 'message')).append, ' missed');
    assert.equal(replay.seen.some(e => e.type === 'resync'), false);
    const [epoch, seq] = cursor.split('.');
    assert.equal((await boot()).cursor, epoch + '.' + (Number(seq) + 1));
  } finally { await replay.close(); }
});

test('hung control RPC recycles worker with backoff; long prompts have no RPC deadline', async t => {
  const f = await gatewayFixture(t);
  const client = f.gateway.pool.primary;
  await f.get('/api/bootstrap?session=main');
  const defaultTimeout = client.rpcTimeoutMs;
  client.rpcTimeoutMs = 180;
  const prompt = client.promptSession('main','hold');
  await delay(250);
  client.cancelSession('main');
  assert.equal((await prompt).stopReason,'cancelled');
  const lost = once(client,'disconnect');
  const started = performance.now();
  await assert.rejects(client.loadSession('unresponsive', f.repo), /session\/load timed out/);
  client.rpcTimeoutMs = defaultTimeout;
  await lost;
  await assert.rejects(client.start(), /restarting/);
  for (let i = 0; i < 100 && !client.ready; i++) await delay(30);
  assert.ok(client.ready);
  assert.equal(client.restarts, 1);
  assert.ok(performance.now() - started >= 650);
  assert.equal((await client.listSessions({fresh:true}))[0].sessionId,'main');
  assert.equal((await (await f.get('/api/health')).json()).restarts, 1);
});
