'use strict';
const $ = id => document.getElementById(id);
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function inline(text) {
  const token = /(!\[[^\]\n]*\]\([^\s)]+\)|`[^`\n]+`|\*\*(?:[^`*\n]|`[^`\n]+`)+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\((?:https?:\/\/[^\s)]+|file:\/\/(?:[^()\n]|\([^()\n]*\))+)\))/gi;
  return text.split(token).map((s, i) => {
    if (!(i % 2)) return escapeHtml(s);
    if (s.startsWith('![')) {
      const split = s.indexOf('](');
      const url = s.slice(split + 2, -1);
      return safeImage(url) ? '<img loading="lazy" alt="' + escapeHtml(s.slice(2, split)) + '" src="' + escapeHtml(url) + '">' : escapeHtml(s);
    }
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
const sessionImage = /^\/api\/session\/[\w-]+\/(?:artifact|upload)\/[^/\\?#\s]+$/;
function safeImage(url) {
  if (!sessionImage.test(url)) return false;
  try { return !/[/%\\\x00-\x1f]/.test(decodeURIComponent(url.split('/').pop())) && !/\/\.{1,2}$/.test(decodeURIComponent(url)); }
  catch { return false; }
}

const listItem = /^(\s*)([-*]|\d+\.) (.*)$/;
function parseBlocks(input, offset = 0) {
  const lines = input.slice(offset).split('\n');
  const blocks = [];
  for (let i = 0; i < lines.length;) {
    const start = i;
    const line = lines[i++].replace(/\r$/, '');
    let kind = 'paragraph';
    if (/^\s*```/.test(line)) {
      kind = 'code';
      while (i < lines.length && !/^\s*```/.test(lines[i])) i++;
      if (i < lines.length) i++;
    } else if (/^#{1,6} /.test(line)) kind = 'heading';
    else if (line.includes('|') && /^\s*\|?\s*:?-{3,}/.test(lines[i] || '')) {
      kind = 'table';
      i++;
      while (i < lines.length && lines[i].includes('|')) i++;
    } else if (listItem.test(line)) {
      kind = 'list';
      const root = listItem.exec(line);
      while (i < lines.length) {
        const item = listItem.exec(lines[i].replace(/\r$/, ''));
        if (!item || item[1].length < root[1].length ||
            (item[1].length === root[1].length && /\d/.test(item[2]) !== /\d/.test(root[2]))) break;
        i++;
      }
    } else if (/^>/.test(line)) {
      kind = 'quote';
      while (i < lines.length && /^>/.test(lines[i])) i++;
    }
    const raw = lines.slice(start, i).join('\n');
    if (line) blocks.push({ kind, raw, offset });
    offset += raw.length + 1;
  }
  return blocks;
}

function highlight(code) {
  const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|#[^\r\n]*|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\b(?:async|await|break|case|class|const|continue|def|else|export|false|for|from|function|if|import|let|new|null|return|true|var|while)\b|\b\d+(?:\.\d+)?\b/g;
  let html = '', end = 0;
  for (const match of code.matchAll(tokens)) {
    const value = match[0];
    const style = /^[#/]/.test(value) ? 'com' : /^["']/.test(value) ? 'str' : /^\d/.test(value) ? 'num' : 'kw';
    html += escapeHtml(code.slice(end, match.index)) + '<span class="tok-' + style + '">' + escapeHtml(value) + '</span>';
    end = match.index + value.length;
  }
  return html + escapeHtml(code.slice(end));
}

function renderList(lines) {
  const stack = [];
  let html = '';
  for (const line of lines) {
    const [, spaces, marker, text] = listItem.exec(line);
    const indent = spaces.replace(/\t/g, '    ').length;
    const tag = /\d/.test(marker) ? 'ol' : 'ul';
    while (stack.length && (indent < stack.at(-1).indent ||
      (indent === stack.at(-1).indent && tag !== stack.at(-1).tag))) html += '</li></' + stack.pop().tag + '>';
    if (!stack.length || indent > stack.at(-1).indent) {
      stack.push({ indent, tag });
      html += '<' + tag + '>';
    } else html += '</li>';
    html += '<li>' + inline(text);
  }
  while (stack.length) html += '</li></' + stack.pop().tag + '>';
  return html;
}

function renderBlock({ kind, raw }) {
  const lines = raw.replace(/\r$/, '').split(/\r?\n/);
  if (kind === 'code') {
    const code = raw.replace(/^[^\n]*(?:\n|$)/, '').replace(/(?:^|\r?\n)[ \t]*```[^\n]*$/, '');
    // Character references preserve carriage returns through the HTML parser.
    return '<div><button class="copy">Copy</button><pre><code>' + highlight(code).replace(/\r/g, '&#13;') + '</code></pre></div>';
  }
  if (kind === 'heading') {
    const level = raw.startsWith('##') ? 'h3' : 'h2';
    return '<' + level + '>' + inline(lines[0].replace(/^#+ /, '')) + '</' + level + '>';
  }
  if (kind === 'table') {
    const row = (s, tag) => '<tr>' + s.trim().replace(/^\||\|$/g, '').split('|').map(c =>
      '<' + tag + '>' + inline(c.trim()) + '</' + tag + '>').join('') + '</tr>';
    return '<div class="table"><table>' + row(lines[0], 'th') + lines.slice(2).map(s => row(s, 'td')).join('') + '</table></div>';
  }
  if (kind === 'list') return renderList(lines);
  if (kind === 'quote') return '<blockquote>' + lines.map(line => inline(line.replace(/^> ?/, ''))).join('<br>') + '</blockquote>';
  return '<p>' + inline(raw.replace(/\r$/, '')) + '</p>';
}
function markdown(input) { return parseBlocks(String(input ?? '')).map(renderBlock).join(''); }

const proseCache = new WeakMap();
function patchProse(container, text) {
  const previous = proseCache.get(container);
  if (previous?.text === text) return;
  const old = previous?.blocks || [];
  const append = previous && text.startsWith(previous.text);
  let start = append ? Math.max(0, old.length - 1) : 0;
  // A streamed table delimiter can turn the preceding paragraph into its header.
  if (start && old[start - 1].kind === 'paragraph' && old[start - 1].raw.includes('|') &&
      /^[ :|-]+$/.test(old[start].raw) && /^\s*\|?\s*:?-{3,}/.test(text.slice(old[start].offset))) start--;
  const blocks = old.slice(0, start).concat(parseBlocks(text, append ? old[start]?.offset || 0 : 0));
  for (let i = start; i < blocks.length; i++) {
    if (old[i]?.raw === blocks[i].raw && old[i].kind === blocks[i].kind) continue;
    const template = document.createElement('template');
    template.innerHTML = renderBlock(blocks[i]);
    const element = template.content.firstElementChild;
    if (container.children[i]) container.children[i].replaceWith(element);
    else container.append(element);
  }
  while (container.children.length > blocks.length) container.lastElementChild.remove();
  proseCache.set(container, { text, blocks });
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
  version: '0.4.0', ready: false, coldStartMs: null,
  getState: () => structuredClone({ ...state, tab }), setTab, openArtifact,
  getDiagnostics: () => ({ version: hook.version, ready: hook.ready, coldStartMs: hook.coldStartMs,
    connected: connectionState === 'connected', connectionState, reconnects, lastEventAt, sessionId: state.active?.sessionId, secureContext: window.isSecureContext }),
};
function notify(message = '') { $('notice').textContent = message; $('notice').hidden = !message; }
const descriptions = {
  invalid_image: 'Choose a PNG, JPEG, WebP, or GIF image.', attachment_too_large: 'Choose an image up to 4 MB.',
  pairing_required: 'Open this page with the pairing link shown by agy-mobile.', invalid_option: 'This approval option is no longer valid.',
  desktop_busy: 'Desktop is actively writing; switched to read-only follow mode.', turn_busy: 'Wait for the current response to finish.',
  invalid_subscription: 'The gateway could not register this push subscription.',
  push_test_rate_limited: 'Wait a moment before sending another test notification.',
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
function workItem(message, old, scope) {
  if (message.kind === 'thought') {
    const el = old || document.createElement('div');
    el.className = 'prose';
    patchProse(el, message.text);
    return el;
  }
  const args = message.rawInput ?? message.args;
  const icon = { completed: '✓', failed: '×', cancelled: '−' }[message.status] || '⋯';
  const label = icon + ' ' + (message.title || message.name || 'Tool');
  if (args == null && !message.argsTruncated) {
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
  if (el.toolMessage !== message) {
    el.toolMessage = message;
    el.lastChild.textContent = message.argsTruncated ? message.argsPreview + '…' : JSON.stringify(args, null, 2);
    el.ontoggle = null;
    if (message.argsTruncated) {
      const url = route('tool/' + encodeURIComponent(message.toolCallId)) + '?scope=' + scope;
      let loading = false;
      const expand = async () => {
        if (!el.open || loading) return;
        loading = true;
        try {
          const full = await api(url);
          if (el.toolMessage === message) {
            el.lastChild.textContent = JSON.stringify(full.args, null, 2);
            el.ontoggle = null;
          }
        } catch (err) { if (el.isConnected) report(err); }
        finally { loading = false; }
      };
      el.ontoggle = expand;
      if (el.open) expand();
    }
  }
  return el;
}
function updateWorkBody(group, messages, index) {
  const body = group.node.lastChild;
  const old = body.children[index - group.start];
  const item = workItem(messages[index], old, group.scope);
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
        row = { node, scope: side ? 'btw' : 'main', work: true, start: index, end: index };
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
  } else {
    if (m.attachments?.length && !row.prose) {
      row.prose = document.createElement('div');
      row.node.replaceChildren(row.prose);
      for (const attachment of m.attachments) {
        const img = document.createElement('img');
        img.className = 'thumbnail';
        img.src = route('upload/' + encodeURIComponent(attachment.filename));
        img.alt = attachment.name;
        row.node.append(img);
      }
    }
    patchProse(row.prose || row.node, m.text);
  }
}
function renderMessages(side, preserve = false, shift = 0) {
  const target = $(side ? 'sideMessages' : 'messages');
  const list = rowIndexes[side ? 'btw' : 'main'];
  const expanded = preserve ? [...new Set(list.filter(r => r.work && r.node.open).map(r => r.start + shift))] : [];
  list.length = 0;
  target.replaceChildren();
  const messages = side ? state.btw.messages : state.messages;
  messages.forEach((_, index) => renderMessage(side, index, true));
  for (const i of expanded) if (list[i]?.work) list[i].node.open = true;
  const store = side ? state.btw : state;
  if (store.hasMore) {
    const button = document.createElement('button');
    button.textContent = 'Load earlier messages';
    button.onclick = async () => {
      button.disabled = true;
      try {
        const page = await api(route('messages') + '?scope=' + (side ? 'btw' : 'main') + '&before=' + store.oldestIndex);
        if (store !== (side ? state.btw : state)) return;
        const feed = target.parentElement;
        const top = feed.scrollTop, height = feed.scrollHeight;
        store.messages.unshift(...page.messages);
        store.oldestIndex = page.oldestIndex;
        store.hasMore = page.hasMore;
        renderMessages(side, true, page.messages.length);
        feed.scrollTop = top + feed.scrollHeight - height;
      } catch (err) { button.disabled = false; report(err); }
    };
    target.prepend(button);
  }
  if (!messages.length) target.innerHTML = empty(side ? 'Ask an isolated read-only question based on this conversation.' : state.active ? 'Send your first message.' : 'Create a conversation in Sessions.');
}
function renderDesktop() {
  $('busy').hidden = !state.desktopBusy;
  const entries = state.desktopEntries || [];
  $('desktop').innerHTML = entries.length ? '<details class="block"' + (state.desktopBusy ? ' open' : '') +
    '><summary>Live from Desktop (read-only)</summary>' + entries.map(e =>
      '<article class="msg ' + escapeHtml(e.kind) + '"><strong>' + escapeHtml(e.title || ({ thought: 'Thought', tool: 'Tool', user: 'You', assistant: 'Assistant' })[e.kind]) +
      '</strong> <small>' + escapeHtml(e.status) + '</small><p>' + escapeHtml(e.text) + '</p></article>').join('') + '</details>' : '';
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
  renderDraftImages();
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
  const names = [...o.artifacts, ...(o.mediaArtifacts || []).map(a => a.name)];
  const artifacts = names.map(name => '<button class="row" data-artifact="' + escapeHtml(name) + '">' + escapeHtml(name) + '</button>').join('');
  const diff = patch => patch.split('\n').map(line => '<span class="' + (line.startsWith('+') ? 'plus' : line.startsWith('-') ? 'minus' : '') +
    '">' + escapeHtml(line) + '</span>').join('\n');
  const heading = (title, count) => '<h2>' + title + '<span class="count">' + count + '</span></h2>';
  $('overviewBody').innerHTML = heading('Artifacts', names.length) + (artifacts || empty('No artifacts')) + heading('Subagents', o.subagents.length) +
    (o.subagents.map(s => {
      const preview = o.subagentPreviews?.findLast(p => p.name === s);
      return preview ? '<details><summary>' + escapeHtml(s) + '</summary><p>' + escapeHtml(preview.text || preview.status) + '</p></details>' :
        '<p class="block">' + escapeHtml(s) + '</p>';
    }).join('') || empty('No subagents')) +
    heading('Steps', o.steps.length) + '<details class="block"><summary>Git Workspace Diff</summary>' +
    (!o.git.available ? empty('Git workspace unavailable') : '<pre>' + escapeHtml(o.git.status || 'Working tree clean') +
      '</pre>' + (o.git.files?.length ? o.git.files.map(f =>
        '<details class="diff-file"><summary>' + escapeHtml(f.path) + ' <span class="plus">+' + f.additions +
        '</span> <span class="minus">-' + f.deletions + '</span></summary><pre>' + diff(f.patch) + '</pre></details>').join('') :
        '<pre>' + diff(o.git.diff) + '</pre>') + (o.git.truncated ? '<p>Output truncated</p>' : '')) + '</details>';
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
    const index = e.index - (store.oldestIndex || 0);
    if (index < 0) return;
    if (e.message) store.messages[index] = e.message;
    else store.messages[index].text += e.append;
    store.totalMessages = (store.oldestIndex || 0) + store.messages.length;
    const target = $(side ? 'sideMessages' : 'messages');
    const feed = target.parentElement;
    const pinned = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 90;
    renderMessage(side, index);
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
  } else if (e.type === 'btw_reset') { state.btw = { messages: [], oldestIndex: 0, totalMessages: 0, hasMore: false, running: false }; renderMessages(true); renderControls(); }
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
  if (!sameSession) { uploadGeneration++; uploading = false; draftImages = []; }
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
  if (state.overview?.mediaArtifacts?.some(a => a.name === name)) {
    sheet(name, '<img class="artifact-image" alt="' + escapeHtml(name) + '" src="' + escapeHtml(route('artifact/' + encodeURIComponent(name))) + '">', 'artifact');
    return;
  }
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
$('menu').onclick = () => sheet('Session Menu', '<button class="row new">New Session</button><button class="row" id="reload">Refresh</button><button class="row" id="notifications">Notifications</button>' +
  '<a class="row" rel="noreferrer" target="_blank" href="' + escapeHtml(state.fallbackUrl || 'https://antigravity.google.com/') + '">Official Remote Control ↗</a>', 'menu');

let notificationSettings;
async function notifications(message = '') {
  notificationSettings = null;
  const open = (status, buttons = '') => sheet('Notifications', empty(escapeHtml(status)) + buttons, 'notifications');
  if (!state.pushEnabled) {
    open('Push notifications require the Go gateway. Start it with --tsnet or use an HTTPS reverse proxy.');
    return;
  }
  if (!window.isSecureContext) {
    open('Open the gateway over HTTPS. Start it with --tsnet or use an HTTPS reverse proxy.');
    return;
  }
  if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    open('This browser does not offer Web Push here. On iPhone or iPad, add the app to your Home Screen and open it from there.');
    return;
  }
  open('Loading notification settings…');
  const request = sheetGeneration;
  try {
    const [registration, { publicKey }] = await Promise.all([
      navigator.serviceWorker.getRegistration(), api('/api/push/vapid-key'),
    ]);
    if (request !== sheetGeneration) return;
    if (!registration?.active) {
      open('The service worker is still starting. Open Notifications again in a moment.');
      return;
    }
    const subscription = await registration.pushManager.getSubscription();
    if (request !== sheetGeneration) return;
    const key = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')), byte => byte.charCodeAt(0));
    const boundKey = new Uint8Array(subscription?.options?.applicationServerKey || []);
    const enabled = subscription && boundKey.length === key.length && key.every((byte, i) => boundKey[i] === byte);
    notificationSettings = { registration, key, subscription };
    if (enabled) {
      open(message || 'Notifications are enabled on this device.',
        '<button class="row" id="pushTest">Send Test Notification</button><button class="row" id="pushDisable">Disable Notifications</button>');
    } else if (Notification.permission === 'denied') {
      open('Notifications are blocked in your browser settings.');
    } else {
      open(message || 'Get alerts for finished responses and tool approvals.',
        '<button class="row" id="pushEnable">Enable Notifications</button>');
    }
  } catch (err) {
    if (request === sheetGeneration) open(descriptions[err.message] || err.message);
  }
}

async function updateNotifications(action, button) {
  if (!notificationSettings) return;
  const { registration, key, subscription } = notificationSettings;
  const request = sheetGeneration;
  const buttons = [...button.parentElement.querySelectorAll('button')];
  for (const control of buttons) control.disabled = true;
  let status;
  try {
    if (action === 'pushEnable') {
      const permission = await Notification.requestPermission();
      if (permission === 'granted') {
        if (subscription) {
          await api('/api/push/unsubscribe', { endpoint: subscription.endpoint });
          await subscription.unsubscribe();
        }
        const next = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
        try { await api('/api/push/subscribe', next.toJSON()); }
        catch (err) { await next.unsubscribe(); throw err; }
      } else status = 'Notification permission was not granted.';
    } else if (action === 'pushTest') {
      await api('/api/push/subscribe', subscription.toJSON());
      const { queued } = await api('/api/push/test', { endpoint: subscription.endpoint });
      status = queued ? 'Test notification queued.' : 'No notification was queued. Try again in a moment.';
    } else {
      await api('/api/push/unsubscribe', { endpoint: subscription.endpoint });
      await subscription.unsubscribe();
      status = 'Notifications are disabled on this device.';
    }
  } catch (err) { status = descriptions[err.message] || err.message; }
  if (sheetGeneration === request) await notifications(status);
}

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
    } else if (b.id === 'notifications') await notifications();
    else if (['pushEnable', 'pushTest', 'pushDisable'].includes(b.id)) await updateNotifications(b.id, b);
    else if (b.id === 'reload') { history.back(); await refresh(state.active?.sessionId, true); }
    else if (b.dataset.perm) { b.disabled = true; await api('/api/permission/' + b.dataset.perm, { optionId: b.dataset.option }); }
    else if (b.classList.contains('copy')) { await copy(b.nextElementSibling.textContent); b.textContent = 'Copied'; }
  } catch (err) { b.disabled = false; report(err); }
});

let draftImages = [];
let uploadGeneration = 0, uploading = false;
function renderDraftImages() {
  $('chips').replaceChildren();
  for (const image of draftImages) {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-label', 'Remove ' + image.name);
    const img = document.createElement('img');
    img.src = image.url;
    img.alt = '';
    button.append(img, '×');
    button.onclick = () => { draftImages = draftImages.filter(i => i !== image); renderDraftImages(); };
    $('chips').append(button);
  }
  $('attach').disabled = !state.active || state.desktopBusy || uploading;
  $('chatForm').querySelector('[type=submit]').disabled = !state.active || state.desktopBusy || uploading;
}
$('attach').onclick = () => $('images').click();
$('images').onchange = async () => {
  const files = Array.from($('images').files);
  $('images').value = '';
  const current = ++uploadGeneration;
  const url = route('attachment');
  uploading = true;
  renderDraftImages();
  try {
    for (const file of files) {
      if (file.size > 4 * 1024 * 1024) throw new Error('attachment_too_large');
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.split(',')[1]);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      if (current !== uploadGeneration) return;
      const image = await api(url, { name: file.name, mimeType: file.type, dataBase64: data });
      if (current !== uploadGeneration) return;
      draftImages.push(image);
    }
  } catch (err) { if (current === uploadGeneration) report(err); }
  finally { if (current === uploadGeneration) { uploading = false; renderDraftImages(); } }
};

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
    if (!text || !state.active || submitting || (!side && uploading) || (side ? state.btw.running : state.running || state.desktopBusy)) return;
    submitting = true;
    try {
      const slash = !side && /^\/btw\s+/.test(text);
      const owner = state.active.sessionId;
      const images = side ? [] : draftImages.slice();
      await api(route(side || slash ? 'btw' : 'prompt'), { text: slash ? text.replace(/^\/btw\s+/, '') : text,
        attachments: images.map(({ filename, name, mimeType }) => ({ filename, name, mimeType })) });
      if (owner !== state.active?.sessionId) return;
      if (images.length) { draftImages = draftImages.filter(i => !images.includes(i)); renderDraftImages(); }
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
const linkedSession = new URLSearchParams(window.location.search).get('session');
if (linkedSession && /^[a-zA-Z0-9_-]+$/.test(linkedSession)) lastSession = linkedSession;
recoverSnapshot();
