import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const [directory, source] = process.argv.slice(2);
const cwd = path.join(directory, 'repo');
const file = path.join(directory, source + '-sessions.json');
const sessions = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : [{
  sessionId: source === 'antigravity' ? 'main' : 'cli', cwd, title: '初始对话', updatedAt: '2026-11-20',
}];
const configOptions = [
  { id: 'model', currentValue: 'model-a', options: [{ value: 'model-a', name: 'Model A' }, { value: 'model-b', name: 'Model B' }] },
  { id: 'thought_level', currentValue: 'low', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
  { id: 'mode', currentValue: 'default', options: ['default','plan'].map(value => ({ value, name: value })) },
];
const info = sessionId => ({ sessionId, configOptions, modes: { currentModeId: configOptions[2].currentValue,
  availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] } });
const send = data => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
const update = (sessionId, event) => send({ method: 'session/update', params: { sessionId, update: event } });
const chunk = (sid, sessionUpdate, text) => update(sid, { sessionUpdate, content: { type: 'text', text } });
const pending = new Map(), approvals = new Map();
let counter = 1000;
function done(sessionId, stopReason) {
  const id = pending.get(sessionId);
  pending.delete(sessionId);
  send({ id, result: { stopReason, usage: { totalTokens: 8 } } });
}
for await (const line of createInterface({ input: process.stdin })) {
  const packet = JSON.parse(line);
  fs.appendFileSync(path.join(directory, 'wire.jsonl'), JSON.stringify({ source, ...packet }) + '\n');
  const { id, method, params } = packet;
  const sid = params?.sessionId;
  const result = value => send({ id, result: value });
  if (!method && approvals.has(id)) {
    const sessionId = approvals.get(id);
    approvals.delete(id);
    chunk(sessionId, 'agent_message_chunk', 'Decision ' + packet.result.outcome.optionId);
    done(sessionId, 'end_turn');
  } else if (method === 'initialize') result({ protocolVersion: 1 });
  else if (method === 'session/list') {
    const size = Number(process.env.AGY_MOBILE_MOCK_LIST_PAGE_SIZE) || sessions.length || 1;
    const start = Number(params.cursor) || 0;
    result({ sessions: sessions.slice(start, start + size),
      ...(start + size < sessions.length ? { nextCursor: String(start + size) } : {}) });
  }
  else if (method === 'session/new') {
    const sessionId = source + '-' + sessions.length;
    sessions.unshift({ sessionId, cwd: params.cwd, title: 'New', updatedAt: new Date().toISOString() });
    fs.writeFileSync(file, JSON.stringify(sessions));
    result(info(sessionId));
  } else if (method === 'session/load') {
    if (sid === 'unresponsive') continue;
    chunk(sid, 'user_message_chunk', 'Existing question');
    chunk(sid, 'agent_message_chunk', 'Existing answer');
    for (let i = 0; sid === 'main' && i < Number(process.env.AGY_MOBILE_MOCK_HISTORY || 0); i++) {
      update(sid, { sessionUpdate: 'tool_call', toolCallId: 'history/' + i, title: 'Read',
        status: 'completed', rawInput: { file: 'x'.repeat(550) } });
    }
    result(info(sid));
  } else if (method === 'session/resume') result(info(sid));
  else if (method === 'session/prompt') {
    pending.set(sid, id);
    chunk(sid, 'agent_thought_chunk', 'Thinking');
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Read', status: 'in_progress', kind: 'read' });
    const text = params.prompt[0].text;
    if (text.includes('ask-permission')) {
      const ask = ++counter;
      approvals.set(ask, sid);
      send({ id: ask, method: 'session/request_permission', params: { sessionId: sid,
        toolCall: { toolCallId: 'tool-1', name: 'read', title: 'Read', args: { file: 'a' } },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } });
    } else if (text !== 'hold') {
      chunk(sid, 'agent_message_chunk', 'Mock response');
      chunk(sid, 'agent_message_chunk', ' complete');
      done(sid, 'end_turn');
    }
  } else if (method === 'session/cancel') done(sid, 'cancelled');
  else if (method === 'session/set_mode') { configOptions[2].currentValue = params.modeId; result({}); }
  else if (method === 'session/set_model') { configOptions[0].currentValue = params.modelId; result({}); }
  else if (method === 'session/set_config_option') {
    configOptions.find(o => o.id === params.configId).currentValue = params.value;
    result({ configOptions });
  } else if (method === 'session/close') result({});
  else send({ id, error: { code: -32601, message: 'Unsupported method' } });
}
