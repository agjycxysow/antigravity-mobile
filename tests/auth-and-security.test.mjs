import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadOrCreateSecrets, readFallbackRemoteUrl } from '../src/config.js';
import { issuePairingToken, consumePairingToken, createSessionCookie, verifySessionCookie } from '../src/auth.js';
import { readArtifact } from '../src/overview.js';
import { temporary, gatewayFixture } from './fixture.mjs';

test('rotation, one-time consumption, signature, expiry and private key file', t => {
  const dir = temporary();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { signingKey } = loadOrCreateSecrets(dir);
  assert.equal(loadOrCreateSecrets(dir).signingKey, signingKey);
  assert.equal(fs.statSync(path.join(dir, 'secrets.json')).mode & 0o777, 0o600);
  const a = issuePairingToken(dir), b = issuePairingToken(dir);
  for (const wrong of [a, '', null, 'z'.repeat(32)]) assert.equal(consumePairingToken(dir, wrong), false);
  assert.ok(consumePairingToken(dir, b)); assert.equal(consumePairingToken(dir, b), false);
  const now = Date.now();
  const cookie = createSessionCookie(signingKey, true, now);
  assert.match(cookie, /; Secure/);
  const value = cookie.split(';')[0].split('=')[1];
  assert.ok(verifySessionCookie(signingKey, value, now));
  assert.equal(verifySessionCookie(signingKey, value, now + 31 * 86400000), false);
  assert.equal(verifySessionCookie(signingKey, value.slice(0, -1) + (value.endsWith('a') ? 'b' : 'a')), false);
});

test('HTTP authorization and file confinement including symlinks', async t => {
  const f = await gatewayFixture(t);
  for (const route of ['/api/bootstrap','/api/events','/api/sessions','/api/session/main/artifact/a.md']) {
    assert.equal((await fetch(f.base + route)).status, 401);
  }
  assert.equal((await fetch(f.base + '/api/sessions', { method: 'POST', headers: { cookie: f.cookie } })).status, 403);
  for (const name of ['../hidden.md','%2e%2e%2fhidden.md','\0.md','/abs.md','x/hidden.md']) {
    assert.throws(() => readArtifact(path.dirname(f.sessionDir), 'main', name));
    const res = await f.get('/api/session/main/artifact/' + encodeURIComponent(name));
    assert.ok([400,404].includes(res.status));
  }
  fs.symlinkSync(path.join(f.config.homeDir,'secrets.json'), path.join(f.sessionDir,'alias.md'));
  assert.equal((await f.get('/api/session/main/artifact/alias.md')).status, 400);
  assert.throws(() => readArtifact(path.dirname(f.sessionDir), '../main', 'x.md'));
});

test('fallback uses only a safe instance on the official origin', t => {
  const dir = temporary();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settings = path.join(dir, 'settings.json');
  const config = { gemini: path.dirname(dir), source: path.basename(dir) };
  const prev = process.env.AGY_REMOTE_INSTANCE_ID;
  delete process.env.AGY_REMOTE_INSTANCE_ID;
  t.after(() => { if (prev !== undefined) process.env.AGY_REMOTE_INSTANCE_ID = prev; });
  fs.writeFileSync(settings, JSON.stringify({ remoteControlHostname: 'evil.invalid/path' }));
  assert.equal(readFallbackRemoteUrl('abc', config), 'https://antigravity.google.com/');
  fs.writeFileSync(settings, JSON.stringify({ remoteControlHostname: 'desk-1' }));
  assert.equal(readFallbackRemoteUrl('abc', config), 'https://antigravity.google.com/r/desk-1?p=c%2Fabc');
});
