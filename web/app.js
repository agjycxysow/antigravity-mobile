'use strict';
const $ = id => document.getElementById(id);
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function inline(text) {
  const token = /(`[^`\n]+`|\*\*(?:[^`*\n]|`[^`\n]+`)+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\((?:https?:\/\/[^\s)]+|file:\/\/(?:[^()\n]|\([^()\n]*\))+)\))/gi;
  return text.split(token).map((s, i) => {
    if (!(i % 2)) return escapeHtml(s);
    if (s.startsWith('`')) return '<code>' + escapeHtml(s.slice(1, -1)) + '</code>';
    if (s.startsWith('**')) return '<strong>' + inline(s.slice(2, -2)) + '</strong>';
    if (s.startsWith('*')) return '<em>' + escapeHtml(s.slice(1, -1)) + '</em>';
    const split = s.indexOf('](');
    const href = s.slice(split + 2, -1);
    const label = s.slice(1, split);
    if (/^file:/i.test(href)) return '<code class="file-ref">' + escapeHtml(label.replace(/^`([^`]+)`$/, '$1')) + '</code>';
    return '<a target="_blank" rel="noreferrer" href="' + escapeHtml(href) + '">' + escapeHtml(label) + '</a>';
  }).join('');
}
function markdown(input) {
  const lines = String(input ?? '').split(/\r?\n/);
  const out = [];
  const cells = s => s.trim().replace(/^\||\|$/g, '').split('|');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      const block = [];
      while (++i < lines.length && !/^\s*```/.test(lines[i])) block.push(lines[i]);
      out.push('<div><button class="copy">Copy</button><pre><code>' + escapeHtml(block.join('\n')) + '</code></pre></div>');
    } else if (/^#{1,6} /.test(line)) {
      const level = line.startsWith('##') ? 'h3' : 'h2';
      out.push('<' + level + '>' + inline(line.replace(/^#+ /, '')) + '</' + level + '>');
    } else if (line.includes('|') && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] || '')) {
      const row = (s, tag) => '<tr>' + cells(s).map(c => '<' + tag + '>' + inline(c.trim()) + '</' + tag + '>').join('') + '</tr>';
      let table = row(line, 'th');
      i++;
      while (lines[i + 1]?.includes('|')) table += row(lines[++i], 'td');
      out.push('<div class="table"><table>' + table + '</table></div>');
    } else if (/^\s*(?:[-*]|\d+\.) /.test(line)) {
      const list = /^\s*\d/.test(line) ? 'ol' : 'ul';
      const item = list === 'ol' ? /^\s*\d+\. / : /^\s*[-*] /;
      let items = '<li>' + inline(line.replace(item, '')) + '</li>';
      while (item.test(lines[i + 1] || '')) items += '<li>' + inline(lines[++i].replace(item, '')) + '</li>';
      out.push('<' + list + '>' + items + '</' + list + '>');
    } else if (line) out.push('<p>' + inline(line) + '</p>');
  }
  return out.join('');
}

const isWork = message => message.kind === 'tool' || message.kind === 'thought';
function workSummary(messages, start, end, live) {
  let tools = 0, thoughts = false;
  for (let i = start; i <= end; i++) {
    if (messages[i].kind === 'tool') tools++;
    else thoughts = true;
  }
  const steps = n => n + (n === 1 ? ' step' : ' steps');
  const last = messages[end];
  if (live && last.kind === 'tool' && !['completed','failed','cancelled'].includes(last.status)) {
    return 'Running ' + (last.title || last.name || 'tool') + '… · ' + steps(tools);
  }
  if (live) return tools ? 'Thinking… · ' + steps(tools) : 'Thinking…';
  if (!tools) return 'Thought process';
  return thoughts ? 'Thought · ' + steps(tools) : 'Ran ' + steps(tools);
}

let state = { sessions: [], active: null, messages: [], permissions: [], btw: { messages: [] } };
let tab = 'chat', stream, generation = 0, sheetGeneration = 0;
let connectionState = 'connecting', reconnects = 0, lastEventAt = 0, lastCursor = '';
let retryTimer, retryDelay = 500, needsSnapshot = true;
const hook = window.__AGY_MOBILE_APP__ = {
  version: '0.1.0', ready: false, coldStartMs: null,
  getState: () => structuredClone({ ...state, tab }), setTab, openArtifact,
  getDiagnostics: () => ({ version: hook.version, ready: hook.ready, coldStartMs: hook.coldStartMs,
    connected: connectionState === 'connected', connectionState, reconnects, lastEventAt, sessionId: state.active?.sessionId, secureContext: window.isSecureContext }),
};
function notify(message = '') { $('notice').textContent = message; $('notice').hidden = !message; }
const descriptions = {
  pairing_required: 'Open this page with the pairing link shown by agy-mobile.', invalid_option: 'This approval option is no longer valid.',
  desktop_busy: 'Desktop is actively writing; switched to read-only follow mode.', turn_busy: 'Wait for the current response to finish.',
  gateway_error: 'Gateway request failed. Refresh or run agy-mobile doctor.', permission_expired: 'This permission request has expired.',
};
function report(err) { notify(descriptions[err.message] || err.message); }
async function api(url, data) {
  const response = await fetch(url, data === undefined ? { signal: AbortSignal.timeout(30000) } : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AGY-Client': '1' }, body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}
const route = action => '/api/session/' + encodeURIComponent(state.active.sessionId) + '/' + action;
const empty = text => '<p class="empty">' + text + '</p>';
// Each ACP index points to its rendered row. Consecutive work items share one
// details element, including updates to an older toolCallId.
const rowIndexes = { main: [], btw: [] };
function workItem(message, old) {
  if (message.kind === 'thought') {
    const el = old || document.createElement('div');
    el.className = 'prose';
    el.innerHTML = markdown(message.text);
    return el;
  }
  const args = message.rawInput ?? message.args;
  const icon = { completed: '✓', failed: '×', cancelled: '−' }[message.status] || '⋯';
  const label = icon + ' ' + (message.title || message.name || 'Tool');
  if (args == null) {
    const el = old?.tagName === 'P' ? old : document.createElement('p');
    el.className = 'tool-title';
    el.textContent = label;
    return el;
  }
  const el = old?.tagName === 'DETAILS' ? old : document.createElement('details');
  if (!el.firstChild) {
    el.className = 'tool-line';
    el.innerHTML = '<summary><span class="tool-title"></span></summary><pre></pre>';
  }
  el.querySelector('span').textContent = label;
  el.lastChild.textContent = JSON.stringify(args, null, 2);
  return el;
}
function updateWorkBody(group, messages, index) {
  const body = group.node.lastChild;
  const old = body.children[index - group.start];
  const item = workItem(messages[index], old);
  if (!old) body.append(item);
  else if (old !== item) old.replaceWith(item);
}
function updateSummary(group, store) {
  group.node.firstChild.firstChild.textContent = workSummary(store.messages, group.start, group.end,
    store.running && group.end === store.messages.length - 1);
}
function renderMessage(side, index, initial = false) {
  const store = side ? state.btw : state;
  const list = rowIndexes[side ? 'btw' : 'main'];
  const target = $(side ? 'sideMessages' : 'messages');
  const m = store.messages[index];
  const previous = list[index - 1];
  let row = list[index];
  if (!row) {
    if (index === 0) target.replaceChildren();
    if (isWork(m) && previous?.work) {
      row = previous;
      row.end = index;
    } else {
      if (!initial && previous?.work) updateSummary(previous, store);
      if (isWork(m)) {
        const node = document.createElement('details');
        node.className = 'work-group';
        node.innerHTML = '<summary><span class="work-label"></span></summary><div class="work-body"></div>';
        row = { node, work: true, start: index, end: index };
        node.addEventListener('toggle', () => {
          if (node.open) for (let i = row.start; i <= row.end; i++) updateWorkBody(row, store.messages, i);
        });
      } else {
        const node = document.createElement('article');
        node.className = 'msg prose ' + m.kind;
        row = { node };
      }
      target.append(row.node);
    }
    list[index] = row;
  }
  if (row.work) {
    if (!initial || !isWork(store.messages[index + 1] || {})) updateSummary(row, store);
    if (row.node.open) updateWorkBody(row, store.messages, index);
  } else row.node.innerHTML = markdown(m.text);
}
function renderMessages(side, preserve = false) {
  const target = $(side ? 'sideMessages' : 'messages');
  const list = rowIndexes[side ? 'btw' : 'main'];
  const expanded = preserve ? [...new Set(list.filter(r => r.work && r.node.open).map(r => r.start))] : [];
  list.length = 0;
  target.replaceChildren();
  const messages = side ? state.btw.messages : state.messages;
  messages.forEach((_, index) => renderMessage(side, index, true));
  for (const i of expanded) if (list[i]?.work) list[i].node.open = true;
  if (!messages.length) target.innerHTML = empty(side ? 'Ask an isolated read-only question based on this conversation.' : state.active ? 'Send your first message.' : 'Create a conversation in Sessions.');
}
function renderDesktop() {
  $('busy').hidden = !state.desktopBusy;
  const entries = state.desktopEntries || [];
  $('desktop').innerHTML = entries.length ? '<details class="block"' + (state.desktopBusy ? ' open' : '') +
    '><summary>Desktop updates</summary>' + entries.map(e => '<p>' + escapeHtml(typeof e.content === 'string' ? e.content :
      JSON.stringify(e.content ?? e.tool_calls ?? e.thinking ?? e.status)) + '</p>').join('') + '</details>' : '';
}
function renderCards() {
  for (const scope of ['main', 'btw']) {
    const cards = state.permissions.filter(p => p.scope === scope);
    $(scope === 'main' ? 'mainCards' : 'sideCards').innerHTML = cards.map(p => '<article class="card"><h3>Tool permission requested</h3><p>' +
      escapeHtml(p.toolCall.title || p.toolCall.name) + '</p><pre>' + escapeHtml(JSON.stringify(p.toolCall.rawInput || p.toolCall.args || {}, null, 2)) +
      '</pre>' + p.options.map(o => '<button ' + (o.kind?.startsWith('allow') ? 'data-allow ' : '') + 'data-perm="' + escapeHtml(p.id) + '" data-option="' + escapeHtml(o.optionId) + '">' +
        escapeHtml(o.name) + '</button>').join('') + '</article>').join('');
  }
}
function renderControls() {
  for (const [form, running, busy] of [[$('chatForm'), state.running, state.desktopBusy], [$('sideForm'), state.btw.running, false]]) {
    form.querySelector('textarea').disabled = !state.active || !!busy;
    form.querySelector('[type=submit]').hidden = !!running;
    form.querySelector('[type=submit]').disabled = !state.active || !!busy;
    form.querySelector('.stop').hidden = !running;
  }
  const options = state.info?.configOptions || [];
  const labels = ['model','mode'].map(id => {
    const opt = options.find(o => o.id === id);
    if (opt) return choices(opt).find(c => c.value === opt.currentValue)?.name || opt.currentValue;
    const modes = state.info?.modes;
    if (id === 'mode') return modes?.availableModes?.find(m => m.id === modes.currentModeId)?.name;
    return state.info?.models?.currentModelId;
  }).filter(Boolean);
  $('settings').textContent = (labels.join(' · ') || 'Model & Mode') + ' ⌄';
  $('settings').disabled = !state.active || !!state.running;
  $('reset').disabled = !state.active || !!state.btw.running;
}
function renderOverview() {
  const o = state.overview;
  if (!o) { $('overviewBody').innerHTML = empty(state.active ? 'Loading overview…' : 'Select a session.'); return; }
  const artifacts = o.artifacts.map(name => '<button class="row" data-artifact="' + escapeHtml(name) + '">' + escapeHtml(name) + '</button>').join('');
  const diff = o.git.diff.split('\n').map(line => '<span class="' + (line.startsWith('+') ? 'plus' : line.startsWith('-') ? 'minus' : '') +
    '">' + escapeHtml(line) + '</span>').join('\n');
  const heading = (title, count) => '<h2>' + title + '<span class="count">' + count + '</span></h2>';
  $('overviewBody').innerHTML = heading('Artifacts', o.artifacts.length) + (artifacts || empty('No Markdown artifacts')) + heading('Subagents', o.subagents.length) +
    (o.subagents.map(s => '<p class="block">' + escapeHtml(s) + '</p>').join('') || empty('No subagents')) +
    heading('Steps', o.steps.length) + '<details class="block"><summary>Git Workspace Diff</summary>' +
    (!o.git.available ? empty('Git workspace unavailable') : '<pre>' + escapeHtml(o.git.status || 'Working tree clean') +
      '</pre><pre>' + diff + '</pre>' + (o.git.truncated ? '<p>Output truncated</p>' : '')) + '</details>';
}
function renderHeader() {
  $('title').textContent = { chat: state.active?.title || 'Chat', sessions: 'Sessions', overview: 'Overview', btw: '/btw' }[tab];
  for (const control of document.querySelectorAll('header [data-view]')) control.hidden = control.dataset.view !== tab;
}
function renderAll(preserve) {
  renderHeader();
  $('sessionList').innerHTML = state.sessions.map(s => '<button class="row" aria-current="' + (s.sessionId === state.active?.sessionId) + '" data-session="' + escapeHtml(s.sessionId) + '"><strong>' +
    escapeHtml(s.title || 'Untitled session') + '</strong><small title="' + escapeHtml(s.cwd) + '"><span class="workspace">' +
    escapeHtml(s.cwd?.split('/').filter(Boolean).at(-1) || s.cwd) + '</span> · ' + escapeHtml(s.source) + '</small></button>').join('') || empty('No sessions yet.');
  renderMessages(false, preserve); renderMessages(true, preserve); renderDesktop(); renderCards(); renderControls(); renderOverview();
}
function receive(e) {
  if (e.sessionId !== state.active?.sessionId) return;
  const side = e.scope === 'btw', store = side ? state.btw : state;
  if (e.type === 'message') {
    if (e.message) store.messages[e.index] = e.message;
    else store.messages[e.index].text += e.append;
    const target = $(side ? 'sideMessages' : 'messages');
    const feed = target.parentElement;
    const pinned = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 90;
    renderMessage(side, e.index);
    if (pinned) feed.scrollTop = feed.scrollHeight;
  } else if (e.type === 'permission') {
    state.permissions.push(e.card); renderCards();
    const feed = $(side ? 'sideFeed' : 'chatFeed'); feed.scrollTop = feed.scrollHeight;
  } else if (e.type === 'permission_done') { state.permissions = state.permissions.filter(p => p.id !== e.id); renderCards(); }
  else if (e.type === 'turn_start' || e.type === 'turn_done') {
    store.running = e.type === 'turn_start'; renderControls();
    const last = rowIndexes[side ? 'btw' : 'main'].at(-1);
    if (last?.work) updateSummary(last, store);
    if (e.stopReason === 'error') notify('Response interrupted. Check the ACP connection.');
  } else if (e.type === 'btw_reset') { state.btw = { messages: [] }; renderMessages(true); renderControls(); }
  else if (e.type === 'desktop') { state.desktopBusy = e.desktopBusy; state.desktopEntries = e.entries; renderDesktop(); renderControls(); }
  else if (e.type === 'config' && !side) { state.info = e.info; renderControls(); }
}

function connection(status) {
  connectionState = status;
  const badge = $('connection');
  badge.hidden = status === 'connected' || status === 'connecting';
  badge.textContent = status === 'offline' ? 'Offline · Reconnect' : 'Reconnecting';
}
function closeStream() {
  clearTimeout(retryTimer);
  stream?.close();
  stream = null;
}
function scheduleReconnect() {
  closeStream();
  if (!navigator.onLine) { connection('offline'); return; }
  connection('reconnecting');
  retryTimer = setTimeout(reconnect, retryDelay);
  retryDelay = Math.min(8000, retryDelay * 2);
}
let attemptAt = 0, recovering = false;
function openStream() {
  closeStream();
  if (!navigator.onLine) { connection('offline'); return; }
  connection(hook.ready ? 'reconnecting' : 'connecting');
  attemptAt = Date.now();
  const source = new EventSource('/api/events?since=' + encodeURIComponent(lastCursor));
  stream = source;
  source.onopen = () => {
    if (source !== stream) return;
    connection('connected');
    lastEventAt = Date.now();
    retryDelay = 500;
  };
  source.onmessage = event => {
    if (source !== stream) return;
    lastEventAt = Date.now();
    if (event.lastEventId) lastCursor = event.lastEventId;
    const frame = JSON.parse(event.data);
    if (frame.type === 'ping') return;
    if (frame.type === 'resync') { needsSnapshot = true; reconnect(); return; }
    receive(frame);
  };
  source.onerror = () => { if (source === stream) scheduleReconnect(); };
}
function reconnect() {
  closeStream();
  if (!navigator.onLine) { connection('offline'); return; }
  connection('reconnecting');
  if (recovering) return;
  reconnects++;
  if (needsSnapshot) recoverSnapshot();
  else openStream();
}
async function recoverSnapshot() {
  recovering = true;
  try {
    try { await refresh(state.active?.sessionId || lastSession); }
    catch (err) {
      if (!['unknown_session', 'invalid_session'].includes(err.message)) throw err;
      await refresh();
    }
  } catch (err) {
    if (err.message === 'pairing_required') { closeStream(); connection('offline'); report(err); }
    else scheduleReconnect();
  } finally { recovering = false; }
}
$('connection').onclick = reconnect;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') reconnect();
});
window.addEventListener('pageshow', event => {
  if (event.persisted || connectionState === 'offline' || connectionState === 'reconnecting') reconnect();
});
window.addEventListener('online', reconnect);
window.addEventListener('offline', () => { closeStream(); connection('offline'); });
setInterval(() => {
  if (stream && document.visibilityState === 'visible' && Date.now() - Math.max(lastEventAt, attemptAt) > 25000) reconnect();
}, 5000);

async function refresh(id, fresh = false) {
  const request = ++generation;
  const query = new URLSearchParams();
  if (id) query.set('session', id);
  if (fresh) query.set('refresh', '1');
  const data = await api('/api/bootstrap?' + query);
  if (generation !== request) return;
  const sameSession = data.active?.sessionId === state.active?.sessionId;
  state = { messages: [], permissions: [], btw: { messages: [] }, ...data };
  lastSession = state.active?.sessionId;
  try { if (lastSession) localStorage.setItem('agy-session', lastSession); } catch {}
  lastCursor = data.cursor;
  needsSnapshot = false;
  renderAll(sameSession); notify();
  openStream();
  if (!hook.ready) hook.coldStartMs = performance.now();
  hook.ready = true;
  if (tab === 'overview') refreshOverview().catch(report);
  for (const feed of [$('chatFeed'), $('sideFeed')]) feed.scrollTop = feed.scrollHeight;
}
function showTab(name) {
  tab = name;
  renderHeader();
  if (tab === 'overview') refreshOverview().catch(report);
  for (const panel of document.querySelectorAll('.panel')) panel.hidden = panel.id !== tab;
  for (const button of document.querySelectorAll('nav button')) button.setAttribute('aria-current', String(button.dataset.tab === tab));
}
function setTab(name) {
  if (!['sessions', 'chat', 'overview', 'btw'].includes(name) || name === tab) return;
  if (name === 'chat' && history.state?.tab && history.state.tab !== 'chat') { history.back(); return; }
  if (tab === 'chat') history.pushState({ tab: name }, '');
  else history.replaceState({ tab: name }, '');
  showTab(name);
}
function sheet(title, html, kind) {
  ++sheetGeneration;
  if (!$('sheet').open) history.pushState({ tab, sheet: kind }, '');
  $('sheet').classList.toggle('artifact', kind === 'artifact');
  $('sheetTitle').textContent = title;
  $('sheetBody').innerHTML = html;
  if (!$('sheet').open) $('sheet').showModal();
}
async function openArtifact(name) {
  if (!state.active) return;
  const id = state.active.sessionId;
  sheet(name, empty('Loading…'), 'artifact');
  const request = sheetGeneration;
  try {
    const data = await api(route('artifact/' + encodeURIComponent(name)));
    if (request === sheetGeneration && state.active?.sessionId === id) $('sheetBody').innerHTML = '<div class="prose">' + markdown(data.text) + '</div>';
  } catch (err) { if (request === sheetGeneration) $('sheetBody').textContent = err.message; }
}
window.addEventListener('popstate', event => {
  ++sheetGeneration;
  if ($('sheet').open) $('sheet').close();
  showTab(event.state?.tab || 'chat');
});
$('sheet').addEventListener('cancel', event => { event.preventDefault(); history.back(); });
$('dismiss').onclick = () => history.back();
$('menu').onclick = () => sheet('Session Menu', '<button class="row new">New Session</button><button class="row" id="reload">Refresh</button>' +
  '<a class="row" rel="noreferrer" target="_blank" href="' + escapeHtml(state.fallbackUrl || 'https://antigravity.google.com/') + '">Official Remote Control ↗</a>', 'menu');

function choices(option) { return (option.options || []).flatMap(o => o.options || [o]); }
$('settings').onclick = () => {
  const info = state.info || {};
  const options = [...(info.configOptions || [])];
  if (!options.some(o => o.id === 'mode') && info.modes) options.push({ id: 'mode', name: 'Mode', currentValue: info.modes.currentModeId,
    options: info.modes.availableModes.map(m => ({ value: m.id, name: m.name })), viaMode: true });
  sheet('Model & Mode', options.filter(o => ['model','thought_level','mode'].includes(o.id)).map(o =>
    '<label>' + escapeHtml(({ model: 'Model', thought_level: 'Reasoning Effort', mode: 'Mode' })[o.id]) +
    '<select data-config="' + escapeHtml(o.id) + '"' + (o.viaMode ? ' data-mode="true"' : '') + '>' +
    choices(o).map(c => '<option value="' + escapeHtml(c.value) + '"' + (c.value === o.currentValue ? ' selected' : '') +
      '>' + escapeHtml(c.name || c.value) + '</option>').join('') + '</select></label>').join('') || empty('No configurable options for this session.'), 'settings');
};
$('sheetBody').addEventListener('change', async event => {
  const select = event.target.closest('select[data-config]');
  if (!select) return;
  select.disabled = true;
  try {
    state.info = select.dataset.mode ? await api(route('mode'), { modeId: select.value }) :
      await api(route('config'), { configId: select.dataset.config, value: select.value });
    renderControls(); $('settings').onclick();
  } catch (err) { $('settings').onclick(); report(err); }
});
async function refreshOverview() {
  const id = state.active?.sessionId;
  if (!id) return;
  const o = await api(route('overview'));
  if (state.active?.sessionId === id) { state.overview = o; renderOverview(); }
}
$('refreshOverview').onclick = () => refreshOverview().catch(report);
$('reset').onclick = () => api(route('btw/reset'), {}).catch(report);
async function copy(text) {
  if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(text);
  else {
    const input = document.createElement('textarea');
    ($('sheet').open ? $('sheet') : document.body).append(input);
    input.value = text; input.select();
    try { if (!document.execCommand('copy')) throw new Error('Long-press the code block to copy.'); } finally { input.remove(); }
  }
}
document.addEventListener('click', async event => {
  const b = event.target.closest('button');
  if (!b) return;
  try {
    if (b.dataset.tab) setTab(b.dataset.tab);
    else if (b.dataset.artifact) await openArtifact(b.dataset.artifact);
    else if (b.dataset.session) { await refresh(b.dataset.session); setTab('chat'); }
    else if (b.classList.contains('new')) {
      if ($('sheet').open) history.back();
      const row = await api('/api/sessions', state.active ? { cwd: state.active.cwd } : {});
      await refresh(row.sessionId); setTab('chat');
    } else if (b.id === 'reload') { history.back(); await refresh(state.active?.sessionId, true); }
    else if (b.dataset.perm) { b.disabled = true; await api('/api/permission/' + b.dataset.perm, { optionId: b.dataset.option }); }
    else if (b.classList.contains('copy')) { await copy(b.nextElementSibling.textContent); b.textContent = 'Copied'; }
  } catch (err) { b.disabled = false; report(err); }
});

for (const [form, input, side] of [[$('chatForm'), $('prompt'), false], [$('sideForm'), $('question'), true]]) {
  function resizeInput() {
    input.style.height = 'auto';
    input.style.height = input.scrollHeight + 'px';
  }
  input.addEventListener('input', resizeInput);
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); form.requestSubmit(); }
  });
  let submitting = false;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text || !state.active || submitting || (side ? state.btw.running : state.running || state.desktopBusy)) return;
    submitting = true;
    try {
      const slash = !side && /^\/btw\s+/.test(text);
      await api(route(side || slash ? 'btw' : 'prompt'), { text: slash ? text.replace(/^\/btw\s+/, '') : text });
      if (input.value.trim() === text) { input.value = ''; resizeInput(); }
      if (slash) setTab('btw');
    } catch (err) { report(err); } finally { submitting = false; }
  });
  form.querySelector('.stop').onclick = () => api(route(side ? 'btw/cancel' : 'cancel'), {}).catch(report);
}
const viewport = window.visualViewport;
let fullHeight = window.innerHeight;
function keyboard() {
  const editing = document.activeElement?.matches('textarea');
  if (!editing) fullHeight = window.innerHeight;
  const visible = viewport?.height || window.innerHeight;
  document.body.classList.toggle('keyboard', !!editing && fullHeight - visible > 110);
  document.documentElement.style.setProperty('--visible-height', visible + 'px');
}
viewport?.addEventListener('resize', keyboard);
window.addEventListener('resize', keyboard);
document.addEventListener('focusout', () => requestAnimationFrame(keyboard));
if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js').catch(() => {});
history.replaceState({ tab: 'chat' }, '');
showTab('chat');
let lastSession;
try { lastSession = localStorage.getItem('agy-session'); } catch {}
recoverSnapshot();
