import fs from 'node:fs';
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
function transcriptPath(brainDir, id) {
  return [ '.system_generated', 'logs', 'transcript.jsonl' ].reduce(resolveSafeChild, sessionDir(brainDir, id));
}

function readBounded(file, limit, tail = false) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw invalid();
    if (!tail && stat.size > limit) throw Object.assign(new Error('File too large'), { status: 413 });
    const buffer = Buffer.alloc(Math.min(stat.size, limit));
    const start = tail ? Math.max(0, stat.size - limit) : 0;
    const size = fs.readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.toString('utf8', 0, size);
    return start ? text.slice(text.indexOf('\n') < 0 ? text.length : text.indexOf('\n') + 1) : text;
  } finally { fs.closeSync(fd); }
}

export function readArtifact(brainDir, sessionId, name) {
  if (typeof name !== 'string' || !name.endsWith('.md')) throw invalid();
  return readBounded(resolveSafeChild(sessionDir(brainDir, sessionId), name), 2 * 1024 * 1024);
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
      '-c', 'core.untrackedCache=false', ...args], { cwd, timeout: 3000, maxBuffer: 65536,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' } });
    return { text: stdout, truncated: false };
  } catch (err) {
    if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { text: err.stdout, truncated: true };
    return { text: '', unavailable: true };
  }
}

export async function getSessionOverview(brainDir, sessionId, cwd) {
  const dir = sessionDir(brainDir, sessionId);
  const generated = resolveSafeChild(dir, '.system_generated');
  const artifacts = names(dir).filter(f => f.isFile() && f.name.endsWith('.md')).map(f => f.name).sort();
  const children = key => names(resolveSafeChild(generated, key)).filter(f => f.isDirectory() || f.isFile()).map(f => f.name).sort();
  const subagents = new Set(children('subagents'));
  for (const entry of readTranscriptTail(brainDir, sessionId)) {
    if (!Array.isArray(entry.tool_calls)) continue;
    for (const call of entry.tool_calls) {
      if ((call.name || call.function?.name) === 'invoke_subagent') subagents.add(String(call.args?.name || call.id || 'invoke_subagent'));
    }
  }
  const [status, diff] = await Promise.all([
    gitRead(cwd, ['status', '--porcelain', '--ignore-submodules=all']),
    gitRead(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--']),
  ]);
  return { artifacts, subagents: [...subagents], steps: children('steps'), git: {
    status: status.text, diff: diff.text, truncated: !!(diff.truncated || status.truncated),
    available: !diff.unavailable && !status.unavailable,
  } };
}
