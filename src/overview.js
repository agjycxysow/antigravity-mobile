import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const isValidId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id);
const invalid = () => Object.assign(new Error('Invalid path'), { status: 400 });

export function resolveSafeChild(baseDir, childName) {
  if (typeof childName !== 'string' || !childName || /[\\/%\x00-\x1f]/.test(childName)) throw invalid();
  const base = path.resolve(baseDir);
  const file = path.resolve(base, childName);
  if (!file.startsWith(base + path.sep)) throw invalid();
  try { if (fs.lstatSync(file).isSymbolicLink()) throw invalid(); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
  return file;
}

function sessionDir(brainDir, id) {
  if (!isValidId(id)) throw invalid();
  return resolveSafeChild(brainDir, id);
}
function names(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); }
  catch (err) { if (err.code === 'ENOENT') return []; throw err; }
}
export function transcriptDirectory(brainDir, id) {
  return ['.system_generated', 'logs'].reduce(resolveSafeChild, sessionDir(brainDir, id));
}
function transcriptPath(brainDir, id) {
  return resolveSafeChild(transcriptDirectory(brainDir, id), 'transcript.jsonl');
}

function readBounded(file, limit, tail = false, binary = false) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw invalid();
    if (!tail && stat.size > limit) throw Object.assign(new Error('File too large'), { status: 413 });
    const buffer = Buffer.alloc(Math.min(stat.size, limit));
    const start = tail ? Math.max(0, stat.size - limit) : 0;
    const size = fs.readSync(fd, buffer, 0, buffer.length, start);
    if (binary) return buffer.subarray(0, size);
    const text = buffer.toString('utf8', 0, size);
    return start ? text.slice(text.indexOf('\n') < 0 ? text.length : text.indexOf('\n') + 1) : text;
  } finally { fs.closeSync(fd); }
}

export function readArtifact(brainDir, sessionId, name) {
  if (typeof name !== 'string' || !name.endsWith('.md')) throw invalid();
  return readBounded(resolveSafeChild(sessionDir(brainDir, sessionId), name), 2 * 1024 * 1024);
}

const imageTypes = new Map(Object.entries({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.svg': 'image/svg+xml',
}));
const imageType = name => imageTypes.get(path.extname(name).toLowerCase());
const invalidImage = () => Object.assign(new Error('invalid_image'), { status: 400 });
const uploadLimit = 4 * 1024 * 1024;

function matchesImage(bytes, mime) {
  switch (mime) {
    case 'image/png': return bytes.subarray(0, 4).toString('hex') === '89504e47';
    case 'image/jpeg': return bytes.subarray(0, 3).toString('hex') === 'ffd8ff';
    case 'image/webp': return bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP';
    case 'image/gif': return /^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6));
    case 'image/svg+xml': return /^\s*(?:<\?xml[^?]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg(?:\s|\/?>)/.test(bytes.toString('utf8'));
    default: return false;
  }
}
const resourceUrl = (id, action, name) => '/api/session/' + encodeURIComponent(id) + '/' + action + '/' + encodeURIComponent(name);

export function saveAttachment(brainDir, id, { name, mimeType, dataBase64 }) {
  if (typeof name !== 'string' || !name.trim() || typeof dataBase64 !== 'string' ||
      mimeType === 'image/svg+xml') throw invalidImage();
  const bytes = Buffer.from(dataBase64, 'base64');
  if (bytes.length > uploadLimit) throw Object.assign(new Error('attachment_too_large'), { status: 413 });
  if (bytes.toString('base64') !== dataBase64 || !matchesImage(bytes, mimeType)) throw invalidImage();
  const ext = [...imageTypes].find(([, type]) => type === mimeType)[0];
  const filename = randomUUID() + ext;
  const dir = resolveSafeChild(sessionDir(brainDir, id), 'uploads');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(resolveSafeChild(dir, filename), bytes, { mode: 0o600, flag: 'wx' });
  return { id, filename, name, mimeType, size: bytes.length, url: resourceUrl(id, 'upload', filename) };
}

export function readImage(brainDir, id, filename, upload) {
  const session = sessionDir(brainDir, id);
  const file = resolveSafeChild(upload ? resolveSafeChild(session, 'uploads') : session, filename);
  const mimeType = imageType(filename);
  if (!mimeType || (upload ? mimeType === 'image/svg+xml' : mimeType === 'image/gif')) throw invalidImage();
  const bytes = readBounded(file, upload ? uploadLimit : 8 * 1024 * 1024, false, true);
  if (!matchesImage(bytes, mimeType)) throw invalidImage();
  return { file, bytes, mimeType };
}

export function promptAttachments(brainDir, id, input = []) {
  if (!Array.isArray(input)) throw invalidImage();
  const paths = [];
  const attachments = input.map(item => {
    if (!item || typeof item.name !== 'string' || !item.name.trim()) throw invalidImage();
    const image = readImage(brainDir, id, item.filename, true);
    if (image.mimeType !== item.mimeType) throw invalidImage();
    paths.push({ file: image.file, name: item.name, mimeType: image.mimeType });
    return { filename: item.filename, name: item.name, mimeType: image.mimeType, url: resourceUrl(id, 'upload', item.filename) };
  });
  return { paths, attachments };
}

export function replayAttachment(brainDir, id, link) {
  if (link?.type !== 'resource_link' || !link.uri?.startsWith('file://')) return;
  let file;
  try { file = fileURLToPath(link.uri); }
  catch (err) { if (err instanceof TypeError) return; throw err; }
  const filename = path.basename(file);
  if (!/^[a-f0-9-]{36}\.(?:png|jpg|webp|gif)$/.test(filename)) return;
  const dir = resolveSafeChild(sessionDir(brainDir, id), 'uploads');
  if (path.dirname(file) !== dir || !fs.existsSync(resolveSafeChild(dir, filename))) return;
  return { filename, name: link.name || filename, mimeType: imageType(filename), url: resourceUrl(id, 'upload', filename) };
}

function desktopText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(desktopText).join('\n');
  return typeof value?.text === 'string' ? value.text : JSON.stringify(value ?? '');
}

export function normalizeDesktopEntries(entries) {
  return entries.flatMap(entry => {
    const rows = [];
    const add = (kind, value, title = '', status = entry.status || '') =>
      rows.push({ ...entry, kind, text: desktopText(value), title, status });
    const role = String(entry.role || entry.type || entry.kind || '').toLowerCase();
    if (entry.thinking) add('thought', entry.thinking);
    if (entry.content != null || entry.text != null) {
      const kind = /user|human/.test(role) ? 'user' : /thought|thinking/.test(role) ? 'thought' :
        /tool/.test(role) ? 'tool' : 'assistant';
      add(kind, entry.content ?? entry.text, entry.title);
    }
    for (const call of Array.isArray(entry.tool_calls) ? entry.tool_calls : []) {
      if (call) add('tool', call.args ?? call.function?.arguments ?? '', call.name || call.function?.name || 'Tool', call.status);
    }
    if (!rows.length) add('assistant', entry.status || entry);
    return rows;
  });
}

export function readTranscriptTail(brainDir, sessionId, sinceStep = -1) {
  let text;
  try { text = readBounded(transcriptPath(brainDir, sessionId), 1024 * 1024, true); }
  catch (err) { if (err.code === 'ENOENT') return []; throw err; }
  const entries = [];
  for (const line of text.trimEnd().split('\n')) {
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); }
    catch (err) { if (err instanceof SyntaxError) continue; throw err; }
    if (entry && typeof entry === 'object' && Number(entry.step_index) > sinceStep) entries.push(entry);
  }
  return entries;
}

export function transcriptStamp(brainDir, sessionId) {
  try { return fs.statSync(transcriptPath(brainDir, sessionId)).mtimeMs; }
  catch (err) { if (err.code === 'ENOENT') return 0; throw err; }
}
export function detectDesktopActivity(brainDir, sessionId, ownRunningSet = new Set()) {
  if (ownRunningSet.has(sessionId)) return false;
  const stamp = transcriptStamp(brainDir, sessionId);
  if (!stamp) return false;
  if (Date.now() - stamp < 6000) return true;
  const last = readTranscriptTail(brainDir, sessionId).at(-1);
  return /(?:in.progress|running|pending|executing|streaming)$/i.test(last?.status || '');
}

async function gitRead(cwd, args) {
  try {
    const { stdout } = await run('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false',
      '-c', 'core.untrackedCache=false', ...args], { cwd, timeout: 3000, maxBuffer: 256 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' } });
    return { text: stdout, truncated: false };
  } catch (err) {
    if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { text: err.stdout, truncated: true };
    return { text: '', unavailable: true };
  }
}

function gitPath(value) {
  if (!value.startsWith('"')) return value.slice(2);
  // Git quotes control characters and may encode UTF-8 bytes as octal escapes.
  const escapes = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };
  const bytes = Buffer.from(value.slice(1, -1)).toString('latin1').replace(/\\([0-7]{3}|.)/g, (_, c) =>
    c.length === 3 ? String.fromCharCode(parseInt(c, 8)) : escapes[c] ?? c);
  return Buffer.from(bytes, 'latin1').toString().slice(2);
}

export function parseDiff(text) {
  const files = [];
  for (const patch of text.split(/(?=^diff --git )/m)) {
    if (!patch.startsWith('diff --git ')) continue;
    const lines = patch.split('\n');
    const destination = lines[0].match(/ ("b\/.*"|b\/.*)$/)?.[1];
    let filename = destination ? gitPath(destination) : lines[0].slice(11);
    let additions = 0, deletions = 0, hunk = false;
    for (const line of lines) {
      if (!hunk && /^(?:\+\+\+ |--- )"?[ab]\//.test(line)) filename = gitPath(line.slice(4).replace(/\t$/, ''));
      if (line.startsWith('@@')) hunk = true;
      if (hunk && line.startsWith('+')) additions++;
      if (hunk && line.startsWith('-')) deletions++;
    }
    files.push({ path: filename, additions, deletions, patch });
  }
  return files;
}

export async function getSessionOverview(brainDir, sessionId, cwd) {
  const dir = sessionDir(brainDir, sessionId);
  const generated = resolveSafeChild(dir, '.system_generated');
  const files = names(dir).filter(f => f.isFile()).map(f => f.name).sort();
  const artifacts = files.filter(name => name.endsWith('.md'));
  const mediaArtifacts = files.filter(name => imageType(name) && imageType(name) !== 'image/gif').map(name => ({
    name, mimeType: imageType(name), size: fs.statSync(resolveSafeChild(dir, name)).size, url: resourceUrl(sessionId, 'artifact', name),
  }));
  const children = key => names(resolveSafeChild(generated, key)).filter(f => f.isDirectory() || f.isFile()).map(f => f.name).sort();
  const subagents = new Set(children('subagents'));
  const subagentPreviews = [];
  for (const entry of readTranscriptTail(brainDir, sessionId)) {
    if (!Array.isArray(entry.tool_calls)) continue;
    for (const call of entry.tool_calls) {
      if ((call?.name || call?.function?.name) === 'invoke_subagent') {
        const args = call.args || call.function?.arguments;
        const name = String(args?.name || call.id || 'invoke_subagent');
        subagents.add(name);
        subagentPreviews.push({ name, text: desktopText(args?.prompt ?? args?.task ?? entry.content ?? '').slice(0, 400), status: entry.status || '' });
      }
    }
  }
  const [status, diff] = await Promise.all([
    gitRead(cwd, ['status', '--porcelain', '--ignore-submodules=all']),
    gitRead(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--']),
  ]);
  return { artifacts, mediaArtifacts, subagentPreviews, subagents: [...subagents], steps: children('steps'), git: {
    files: parseDiff(diff.text), status: status.text, diff: diff.text, truncated: !!(diff.truncated || status.truncated),
    available: !diff.unavailable && !status.unavailable,
  } };
}
