import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isValidId, resolveSafeChild } from './overview.js';

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (err) {
    if (err.code === 'ENOENT' || err instanceof SyntaxError) return null;
    throw err;
  }
}

function writeJson(file, data) {
  const temp = path.join(path.dirname(file), randomUUID());
  fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(temp, file); }
  finally { fs.rmSync(temp, { force: true }); }
}

export function localState(homeDir, sources) {
  const cache = () => resolveSafeChild(homeDir, 'sessions-cache.json');
  const sideDir = () => resolveSafeChild(homeDir, 'btw');
  const sideFile = id => {
    if (!isValidId(id)) throw new Error('Invalid side session owner');
    return resolveSafeChild(sideDir(), id + '.json');
  };
  return {
    sessions() {
      const rows = readJson(cache());
      return Array.isArray(rows) && rows.every(row => isValidId(row?.sessionId) && sources.includes(row.source) &&
        typeof row.cwd === 'string' && path.isAbsolute(row.cwd) && (row.title == null || typeof row.title === 'string') &&
        (row.updatedAt == null || typeof row.updatedAt === 'string')) ? rows : null;
    },
    saveSessions(rows) { writeJson(cache(), rows); },
    sides() {
      const result = new Map();
      if (!fs.existsSync(sideDir())) return result;
      for (const entry of fs.readdirSync(sideDir(), { withFileTypes: true })) {
        if (!entry.isFile() || !/^[\w-]+\.json$/.test(entry.name)) continue;
        const id = entry.name.slice(0, -5);
        const side = readJson(sideFile(id));
        if (isValidId(side?.sideSessionId) && side.sideSessionId !== id && sources.includes(side.source) &&
            typeof side.seeded === 'boolean' && Array.isArray(side.messages) && side.messages.every(m =>
              m?.kind === 'tool' || (['user', 'assistant', 'thought'].includes(m?.kind) && typeof m.text === 'string'))) {
          result.set(id, { ...side, needsResume: true, running: false });
        }
      }
      return result;
    },
    saveSide(id, { sideSessionId, source, messages, seeded }) {
      fs.mkdirSync(sideDir(), { recursive: true, mode: 0o700 });
      writeJson(sideFile(id), { sideSessionId, source, messages, seeded });
    },
    removeSide(id) { fs.rmSync(sideFile(id), { force: true }); },
  };
}
