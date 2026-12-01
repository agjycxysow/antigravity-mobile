import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { gatewayFixture } from './fixture.mjs';

// A private Chromium profile and CDP pipe keep this optional UI check offline.
const chromium = [process.env.CHROME_BIN, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find(file => file && fs.existsSync(file));

async function mobilePage(f, run) {
  const proc = spawn(chromium, ['--headless','--remote-debugging-pipe','--no-first-run','--no-default-browser-check',
    '--disable-background-networking','--disable-component-update','--disable-sync','--disable-breakpad',
    '--use-mock-keychain','--password-store=basic','--user-data-dir=' + path.join(f.dir,'browser'),'about:blank'],
  { stdio:['ignore','ignore','ignore','pipe','pipe'] });
  const exited = once(proc, 'exit');
  const pending = new Map();
  let buffer = '', id = 0, sessionId;
  proc.stdio[4].setEncoding('utf8');
  proc.stdio[4].on('data', data => {
    buffer += data;
    let end;
    while ((end = buffer.indexOf('\0')) >= 0) {
      const packet = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      pending.get(packet.id)?.(packet);
    }
  });
  function call(method, params = {}) {
    const requestId = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chromium timeout: ' + method)), 8000);
      pending.set(requestId, packet => {
        clearTimeout(timer);
        pending.delete(requestId);
        if (packet.error) reject(new Error(packet.error.message));
        else resolve(packet.result);
      });
      proc.stdio[3].write(JSON.stringify({id:requestId, method, params, sessionId}) + '\0');
    });
  }
  async function js(expression) {
    const result = await call('Runtime.evaluate', {expression,returnByValue:true});
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || 'Page error');
    return result.result.value;
  }
  async function until(expression) {
    for (let i=0; i<100; i++) {
      if (await js(expression)) return;
      await delay(40);
    }
    assert.fail('Page did not reach ' + expression);
  }
  try {
    const { targetId } = await call('Target.createTarget', {url:'about:blank'});
    ({ sessionId } = await call('Target.attachToTarget', {targetId,flatten:true}));
    await call('Emulation.setDeviceMetricsOverride',{width:393,height:852,deviceScaleFactor:1,mobile:true});
    await call('Network.enable');
    await call('Network.setCookie', {name:'agy_mobile',value:f.cookie.slice('agy_mobile='.length),httpOnly:true,url:f.base});
    await call('Page.navigate', {url:f.base});
    await until('window.__AGY_MOBILE_APP__?.getDiagnostics().connected');
    await run({js,until,call});
  } finally {
    proc.kill();
    await exited;
  }
}

test('mobile work disclosures, interrupted SSE replay, wake and composer draft', {skip:!chromium && 'Chromium unavailable'}, async t => {
  const f = await gatewayFixture(t, {pingIntervalMs:100});
  await mobilePage(f, async ({js,until,call}) => {
    const hook = 'window.__AGY_MOBILE_APP__';
    const diagnostics = hook + '.getDiagnostics()';
    const group = "document.querySelector('#messages .work-group')";
    const update = payload => f.gateway.pool.primary.emit('update', {sessionId:'main',update:payload});
    const chunk = (kind,text) => update({sessionUpdate:kind,content:{type:'text',text}});
    assert.deepEqual(await js("[document.querySelector('header').offsetHeight,document.querySelector('nav').offsetHeight, document.body.scrollWidth]"),[48,56,393]);
    assert.equal(await js("document.querySelector('#connection').hidden"),true);
    assert.match(await js("document.querySelector('#settings').textContent"),/Model A/);
    await js(hook + ".setTab('sessions')");
    const metadata = await js(`(() => {
      const line = document.querySelector('[data-session="main"] small');
      const name = line.querySelector('.workspace');
      return { path:line.title, label:line.textContent, wrap:getComputedStyle(line).whiteSpace,
        overflow:getComputedStyle(name).textOverflow, height:line.offsetHeight, lineHeight:parseFloat(getComputedStyle(line).lineHeight) };
    })()`);
    assert.equal(metadata.path, f.repo);
    assert.equal(metadata.label, path.basename(f.repo) + ' · antigravity');
    assert.equal(metadata.wrap, 'nowrap');
    assert.equal(metadata.overflow, 'ellipsis');
    assert.equal(metadata.height, Math.round(metadata.lineHeight));
    await js('history.back()');
    await until(hook + ".getState().tab === 'chat'");

    const run = await f.post('/api/session/main/prompt',{text:'hold'});
    assert.equal(run.status,200);
    await until(group + "?.firstChild.textContent.includes('Running Read')");
    await js(group + '.firstChild.click()');
    const tool = {sessionUpdate:'tool_call_update',toolCallId:'tool-1',title:'Read',rawInput:{file:'a'},status:'completed'};
    update(tool);
    await until(group + ".querySelector('.tool-line')");
    await js(group + ".querySelector('.tool-line summary').click()");
    chunk('agent_thought_chunk','Next thought');
    update({sessionUpdate:'tool_call',toolCallId:'tool-2',title:'Search',status:'in_progress'});
    await until(group + ".firstChild.textContent.includes('Search… · 2 steps')");
    assert.equal(await js(group + '.open'),true);
    assert.equal(await js(group + ".querySelector('.tool-line').open"),true);
    assert.equal(await js("document.querySelectorAll('#messages .work-group').length"),1);
    chunk('agent_message_chunk','Response');
    chunk('agent_thought_chunk','Second group');
    await until("document.querySelectorAll('#messages .work-group').length === 2");
    assert.equal(await js(group + '.firstChild.textContent'),'Thought · 2 steps');
    await f.post('/api/session/main/cancel');
    await until("document.querySelector('#messages .work-group:last-child')?.firstChild.textContent === 'Thought process'");
    await js("document.querySelector('#prompt').value = '草稿保留';");
    f.gateway.server.closeAllConnections();
    chunk('agent_message_chunk','One missed response');
    await until(diagnostics + '.reconnects > 0 && ' + diagnostics + '.connected');
    await until("document.querySelector('#messages').lastChild.textContent === 'One missed response'");
    assert.equal(await js(hook + ".getState().messages.filter(m => m.text === 'One missed response').length"),1);
    assert.equal(await js(group + '.open'), true);
    const previous = await js(diagnostics + '.reconnects');
    await js("window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}))");
    await until(diagnostics + '.reconnects > ' + previous + ' && ' + diagnostics + '.connected');
    assert.equal(await js("document.querySelector('#prompt').value"),'草稿保留');
    await call('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
    await until(diagnostics + ".connectionState === 'offline'");
    assert.equal(await js("document.querySelector('#connection').hidden"),false);
    await call('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});
    await until(diagnostics + '.connected');
    assert.equal(await js("document.querySelector('#prompt').value"),'草稿保留');
    await js(hook + ".setTab('overview')");
    await until("document.querySelectorAll('#overviewBody h2').length === 3");
    await js('history.back()');
    await until(hook + ".getState().tab === 'chat'");
    await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'dark'}]});
    assert.equal(await js("getComputedStyle(document.querySelector('main .panel')).backgroundColor"),'rgb(24, 24, 27)');
  });
});
