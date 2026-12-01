import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { temporary } from './fixture.mjs';
import { detectLanAddresses, loadOrCreateSecrets } from '../src/config.js';
import { issuePairingToken } from '../src/auth.js';

const read = file => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');

test('frontend, operations and shell scripts parse', () => {
  for (const file of ['web/app.js','web/sw.js','scripts/doctor.mjs','scripts/pair.mjs']) execFileSync(process.execPath,['--check', file]);
  for (const file of ['install.sh','uninstall.sh']) execFileSync('bash',['-n',file]);
  assert.equal(JSON.parse(read('web/manifest.json')).display, 'standalone');
});

test('safe Markdown renders rich content and escapes untrusted text and attributes', () => {
  const source = read('web/app.js').split('let state =')[0];
  const render = new vm.Script(source + '\nmarkdown').runInNewContext({});
  const html = render('# Heading\n<script>alert(1)</script>\n[open](https://example.org/?q="abc")\n[bad](javascript:x)\n**bold** *em*\n```\n<img onerror=x>\n```\n|A|B|\n|---|---|\n|a|b|');
  for (const match of [/<h2>Heading/, /&lt;script&gt;/, /q=&quot;abc&quot;/, /<strong>bold/, /<em>em/, /class="copy"/, /&lt;img/, /<table>/]) assert.match(html,match);
  assert.doesNotMatch(html,/<script>|href="javascript:|<img/);
  assert.equal(render('见 [name.ts](file:///Users/me/(src)/name.ts) 和 **运行 `foo * bar`**。'),
    '<p>见 <code class="file-ref">name.ts</code> 和 <strong>运行 <code>foo * bar</code></strong>。</p>');
  assert.equal(render('[<img>](FILE:///private/file) **`<x>`** [bad](javascript:x)'),
    '<p><code class="file-ref">&lt;img&gt;</code> <strong><code>&lt;x&gt;</code></strong> [bad](javascript:x)</p>');
});

test('mobile layout, IME guard, back navigation and app shell', () => {
  const css = read('web/app.css'), js = read('web/app.js'), html = read('web/index.html');
  for (const term of ['100svh','--target-size:44px','env(safe-area-inset-bottom)','scroll-padding-bottom','overflow-wrap:anywhere']) assert.ok(css.includes(term));
  assert.doesNotMatch(css,/(?:body|html)[^{]*\{[^}]*overflow-x\s*:\s*hidden/);
  assert.match(js,/event\.isComposing \|\| event\.keyCode === 229/);
  assert.match(js,/addEventListener\('popstate'/);
  assert.match(js,/visualViewport/);
  assert.match(html,/interactive-widget=resizes-content/);
  assert.equal((html.match(/type="submit"/g) || []).length,2);
  assert.equal((html.match(/<label /g) || []).length,2);
  assert.match(read('web/sw.js'),/!shell.includes\(url.pathname\)/);
});

test('service dry-runs generate definitions without writing service files or secrets', t => {
  const dir = temporary();
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const env = { ...process.env, HOME:dir, AGY_MOBILE_HOME:path.join(dir,'private state'), XDG_CONFIG_HOME:path.join(dir,'config') };
  const run = platform => execFileSync('bash',['install.sh','--dry-run','--platform',platform,'--port','19999','--host','127.0.0.1'], { env,encoding:'utf8' });
  const plist = run('DARWIN'), unit = run('LINUX');
  assert.match(plist,/<key>ProgramArguments<\/key><array><string>.+node<\/string><string>.+src\/server.js<\/string>/);
  assert.match(plist,/<key>PORT<\/key><string>19999<\/string>/);
  if (process.platform === 'darwin') execFileSync('plutil',['-lint','-'], { input:plist });
  assert.match(unit,/\[Service\][\s\S]*ExecStart=:.+src\/server.js"/);
  assert.match(unit,/Environment="HOST=127.0.0.1"/);
  assert.match(unit,/WantedBy=default.target/);
  execFileSync('bash',['uninstall.sh','--dry-run','--purge'],{env});
  assert.deepEqual(fs.readdirSync(dir),[]);
});

test('doctor exits zero and does not expose pairing credentials or create files', t => {
  const dir = temporary();
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const env = { ...process.env, HOME:dir, AGY_MOBILE_HOME:dir, HOST:'127.0.0.1', PORT:'1' };
  // Isolate the official executable, including any telemetry its version command may write.
  const bin = path.join(dir,'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin,'agy'),'#!/bin/sh\necho 1.5.16\n',{mode:0o700});
  env.PATH = bin + path.delimiter + env.PATH;
  const { signingKey } = loadOrCreateSecrets(dir);
  const code = issuePairingToken(dir);
  const before = fs.readdirSync(dir);
  const report = execFileSync(process.execPath,['scripts/doctor.mjs'], {env,encoding:'utf8'});
  assert.match(report,/0600/);
  assert.match(report,/unreachable/);
  assert.ok(!report.includes(signingKey) && !report.includes(code) && !report.includes('pair?code='));
  assert.deepEqual(fs.readdirSync(dir),before);
});

test('QR candidates prefer private physical LAN and exclude link-local and loopback', () => {
  const ipv4 = (address, internal = false) => [{family:'IPv4', internal, address}];
  const sorted = detectLanAddresses({
    utun3:ipv4('10.9.1.1'), bridge0:ipv4('192.168.8.2'), en4:ipv4('169.254.2.4'),
    en1:ipv4('198.18.0.1'), lo0:ipv4('127.0.0.1', true), en0:ipv4('192.168.1.42'),
    ens33:ipv4('172.31.20.9'), wlan0:ipv4('10.1.1.1'),
  });
  assert.deepEqual(sorted, ['192.168.1.42','172.31.20.9','10.1.1.1','10.9.1.1','192.168.8.2','198.18.0.1']);
});

test('official shell colors and summary labels for historical and active work', () => {
  const css = read('web/app.css');
  for (const token of ['#f3f3f3','#ffffff','#355f9e','#dbdbdb','#0f1012','#18181b','#4f7fc4','prefers-color-scheme: dark'])
    assert.ok(css.includes(token));
  const shell = css + read('web/index.html') + read('web/icon.svg') + read('web/manifest.json');
  assert.doesNotMatch(shell, /#(?:165b43|f6f7f4|e3eee1|bdd596)/i);
  const labels = new vm.Script(read('web/app.js').split('let state =')[0] + '\nworkSummary').runInNewContext({});
  const messages = [{kind:'thought'},{kind:'tool',title:'Read'},{kind:'tool',title:'Search'}];
  assert.equal(labels(messages,0,2,true),'Running Search… · 2 steps');
  assert.equal(labels(messages,0,2,false),'Thought · 2 steps');
  assert.equal(labels(messages,1,2,false),'Ran 2 steps');
  assert.equal(labels(messages,0,0,false),'Thought process');
});
