import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const hash = value => createHash('sha256').update(value).digest('hex');
const same = (a, b) => timingSafeEqual(Buffer.from(hash(a), 'hex'), Buffer.from(hash(b), 'hex'));
const lifetime = 30 * 24 * 60 * 60;

function readActive(home) {
  try { return fs.readFileSync(path.join(home, 'pairing'), 'utf8'); }
  catch (err) { if (err.code === 'ENOENT') return ''; throw err; }
}

export function issuePairingToken(home) {
  const code = randomBytes(24).toString('base64url');
  const digest = hash(code);
  const previous = readActive(home);
  // Publish the new digest atomically. Each digest has a one-use claim file.
  fs.writeFileSync(path.join(home, 'claim-' + digest), '', { flag: 'wx', mode: 0o600 });
  const tmp = path.join(home, 'next-' + digest);
  fs.writeFileSync(tmp, digest, { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, path.join(home, 'pairing'));
  if (/^[a-f0-9]{64}$/.test(previous)) fs.rmSync(path.join(home, 'claim-' + previous), { force: true });
  return code;
}

export function consumePairingToken(home, code) {
  if (typeof code !== 'string' || code.length !== 32) return false;
  const digest = hash(code);
  if (!same(readActive(home), digest)) return false;
  try { fs.unlinkSync(path.join(home, 'claim-' + digest)); }
  catch (err) { if (err.code === 'ENOENT') return false; throw err; }
  return true;
}

const mac = (key, payload) => createHmac('sha256', key).update(payload).digest('base64url');
export function createSessionCookie(key, secure = false, now = Date.now()) {
  const payload = Math.floor(now / 1000) + lifetime + '.' + randomBytes(16).toString('hex');
  return 'agy_mobile=' + payload + '.' + mac(key, payload) +
    '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + lifetime + (secure ? '; Secure' : '');
}
export function verifySessionCookie(key, value, now = Date.now()) {
  const match = /^(\d{10,12})\.([a-f0-9]{32})\.([\w-]{43})$/.exec(value || '');
  return !!match && same(match[3], mac(key, match[1] + '.' + match[2])) && Number(match[1]) > now / 1000;
}
export function isAuthedRequest(req, key) {
  const value = /(?:^|;\s*)agy_mobile=([^;]+)/.exec(req.headers.cookie || '')?.[1];
  return verifySessionCookie(key, value);
}
export const hasCsrfHeader = req => req.headers['x-agy-client'] === '1';
