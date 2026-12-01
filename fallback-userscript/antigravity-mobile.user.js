// ==UserScript==
// @name         Antigravity Mobile Enhancer
// @namespace    agy-mobile-enhancer
// @version      0.1.0
// @description  Mobile navigation and remote session recovery for Antigravity
// @match        https://antigravity.google.com/*
// @match        https://antigravity.static.usercontent.goog/web/*
// @run-at       document-start
// @grant        none
// ==/UserScript==
(() => {
"use strict";
const modules = Object.create(null);
modules["shared/protocol.js"] = (() => {
const NAMESPACE = 'agy-mobile-enhancer:v1';
const OUTER = 'https://antigravity.google.com';
const INNER = 'https://antigravity.static.usercontent.goog';
const ALLOWED_ORIGINS = Object.freeze([OUTER, INNER]);
const MOBILE_BREAKPOINT_PX = 768;
const STORAGE_KEYS = Object.freeze({
  pinned: 'agyMobile.pinnedInstanceId', conversations: 'agyMobile.lastConvByInstance',
  fallback: 'agy.remoteControl.lastInstance', home: 'agyMobile.explicitHome',
  restored: 'agyMobile.alreadyRestored', force: 'agyMobile.forceEnable', disabled: 'agyMobile.disabled'
});

const validId = value => typeof value === 'string' && /^[a-z\d_-]+$/i.test(value)
  && !['__proto__', 'prototype', 'constructor'].includes(value);

function parseOuterRoute(href) {
  const url = new URL(href);
  const id = url.pathname.match(/^\/r\/([^/]+)\/?$/)?.[1];
  const instanceId = url.origin === OUTER && validId(id) ? id : null;
  return {
    kind: instanceId ? 'instance' : url.origin === OUTER && url.pathname === '/' ? 'root' : 'other',
    instanceId, convPath: url.searchParams.get('p'),
    noAutoRedirect: url.searchParams.get('noAutoRedirect') === '1'
  };
}

function parseInnerConvId(pathname) {
  const id = pathname.match(/^\/web\/[^/]+\/c\/([^/]+)\/?$/)?.[1];
  return validId(id) ? id : null;
}

function buildInstanceUrl(origin, instanceId, convId) {
  if (origin !== OUTER || !validId(instanceId)) throw new TypeError('Invalid instance URL');
  const url = new URL('/r/' + instanceId, origin);
  if (validId(convId)) url.searchParams.set('p', 'c/' + convId);
  return url.href;
}

function computeAutoRedirectTarget({ href, pinnedInstanceId, lastInstanceFallback, lastConvByInstance, explicitHome, alreadyRestored }) {
  const route = parseOuterRoute(href);
  if (route.noAutoRedirect || route.kind === 'other') return null;
  const id = route.instanceId || (validId(pinnedInstanceId) ? pinnedInstanceId : lastInstanceFallback);
  if (!validId(id)) return null;
  const conv = explicitHome || !Object.hasOwn(lastConvByInstance ?? {}, id) ? null : lastConvByInstance[id];
  if (route.kind === 'instance' && (alreadyRestored || route.convPath !== null || !validId(conv))) return null;
  return buildInstanceUrl(OUTER, id, conv);
}

function isAllowedOrigin(origin) {
  return ALLOWED_ORIGINS.includes(origin);
}

function isValidMessage({ origin, data }) {
  if (!isAllowedOrigin(origin) || !data || data.ns !== NAMESPACE) return false;
  if (origin === OUTER) {
    if (data.type === 'outer:viewport') return Number.isFinite(data.height) && data.height > 0 &&
      Number.isFinite(data.reduction) && data.reduction >= 0;
    return ['outer:ping', 'outer:ready'].includes(data.type);
  }
  if (data.type === 'inner:route-changed') {
    if (typeof data.pathname !== 'string') return false;
    return data.convId === null ? /^\/web\/[^/]+\/?$/.test(data.pathname)
      : validId(data.convId) && parseInnerConvId(data.pathname) === data.convId;
  }
  return ['inner:pong', 'inner:request-switch-instance', 'inner:request-reload',
    'inner:request-toggle-account', 'inner:disable', 'inner:enable'].includes(data.type);
}

function shouldActivateMobile({ innerWidth, matchMobileMedia, forceEnable, disabled }) {
  return disabled !== '1' && (innerWidth <= MOBILE_BREAKPOINT_PX || matchMobileMedia || forceEnable === '1');
}

return {NAMESPACE, OUTER, INNER, ALLOWED_ORIGINS, MOBILE_BREAKPOINT_PX, STORAGE_KEYS, parseOuterRoute, parseInnerConvId, buildInstanceUrl, computeAutoRedirectTarget, isAllowedOrigin, isValidMessage, shouldActivateMobile};
})();
modules["outer/outer.css"] = "html[data-agy-mobile=\"1\"] :is(ga-root.fullscreen, .iframe-panel, iframe[title=\"Antigravity Remote Control\"]) {\n  box-sizing: border-box;\n  width: 100% !important;\n  height: 100svh !important;\n  height: 100dvh !important;\n}\nhtml[data-agy-mobile=\"1\"][data-agy-connected=\"1\"] :is(.app-brand, button[aria-label=\"Send feedback\"], button[title=\"Send feedback\"]),\nhtml[data-agy-mobile=\"1\"][data-agy-connected=\"1\"]:not([data-agy-show-account]) :is(.boqOnegoogleliteOgbOneGoogleBar, #gb) {\n  display: none !important;\n}\nhtml[data-agy-mobile=\"1\"] :is(#agy-mobile-connect-card, #agy-mobile-reconnect-banner) {\n  color-scheme: light dark;\n  position: fixed;\n  z-index: 4700;\n  box-sizing: border-box;\n  background: Canvas;\n  color: CanvasText;\n  border: 1px solid GrayText;\n  border-radius: 14px;\n  padding: 12px;\n  font: 500 15px/1.4 system-ui, sans-serif;\n}\nhtml[data-agy-mobile=\"1\"] #agy-mobile-connect-card {\n  inset: auto 12px max(16px, env(safe-area-inset-bottom)) 12px;\n  display: flex;\n  align-items: center;\n  gap: 8px;\n  flex-wrap: wrap;\n  box-shadow: 0 4px 24px #0003;\n}\nhtml[data-agy-mobile=\"1\"] #agy-mobile-connect-card button {\n  min-height: 44px;\n  font: inherit;\n}\nhtml[data-agy-mobile=\"1\"] #agy-mobile-reconnect-banner {\n  top: max(8px, env(safe-area-inset-top));\n  left: 50%;\n  transform: translateX(-50%);\n  white-space: nowrap;\n  min-height: 44px;\n}\n";
modules["outer/outer-controller.js"] = (() => {
const { INNER, NAMESPACE, STORAGE_KEYS, buildInstanceUrl, computeAutoRedirectTarget, isValidMessage, parseOuterRoute } = modules["shared/protocol.js"];

function initOuterController(refresh) {
  const root = document.documentElement;
  const frame = () => document.querySelector('iframe[title="Antigravity Remote Control"]');
  const route = () => parseOuterRoute(location.href);
  const keys = STORAGE_KEYS;
  const card = document.createElement('section');
  card.id = 'agy-mobile-connect-card';
  const label = document.createElement('strong');
  const elapsed = document.createElement('span');
  function button(text, action) {
    const node = document.createElement('button');
    node.textContent = text;
    node.onclick = action;
    return node;
  }
  const switchInstance = () => location.assign('/?noAutoRedirect=1');
  const reload = () => location.reload();
  const retry = button('Retry', reload);
  card.append(label, elapsed, button('Switch Instance', switchInstance), retry);
  const banner = button('Connection may be sleeping · Tap to reconnect', reload);
  banner.id = 'agy-mobile-reconnect-banner';
  let active = false, cold = true, started = 0, hiddenAt = 0, timeout, timer, pending, knownFrame;
  function conversations() {
    try {
      const map = JSON.parse(localStorage.getItem(keys.conversations));
      return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
    } catch (error) {
      if (error instanceof SyntaxError) return {};
      throw error;
    }
  }
  function send(type, data = {}) {
    frame()?.contentWindow?.postMessage({ns: NAMESPACE, type, ...data}, INNER);
  }
  // Nested frames can expose only their layout viewport on iOS.
  function reportViewport() {
    const vv = window.visualViewport;
    if (!vv || !active) return;
    send('outer:viewport', {height: vv.height, reduction: Math.max(0, window.innerHeight - vv.height)});
  }
  function render() {
    pending = 0;
    if (!active || !document.body) return;
    const iframe = frame();
    if (iframe !== knownFrame) {
      knownFrame = iframe;
      if (iframe) send('outer:ready');
    }
    if (iframe) root.dataset.agyConnected = '1';
    else delete root.dataset.agyConnected;
    const id = route().instanceId;
    if (id) localStorage.setItem(keys.pinned, id);
    const text = id && !iframe && document.querySelector('ga-root')?.textContent;
    const failed = text && /failed to connect|connection failed|could not connect/i.test(text);
    if (!text || (!failed && !/connecting to instance/i.test(text))) {
      started = 0;
      clearInterval(timer);
      timer = undefined;
      card.remove();
      return;
    }
    if (!started) started = Date.now();
    const seconds = Math.floor((Date.now() - started) / 1000);
    const title = (failed ? 'Connection failed · ' : 'Connecting · ') + id.slice(0, 8);
    if (label.textContent !== title) label.textContent = title;
    const time = seconds + 's';
    if (elapsed.textContent !== time) elapsed.textContent = time;
    retry.hidden = !failed && seconds < 10;
    if (!card.isConnected) document.body.append(card);
    timer ??= setInterval(render, 1000);
  }
  const observer = new MutationObserver(() => {
    if (!pending) pending = requestAnimationFrame(render);
  });
  window.addEventListener('message', event => {
    if (event.origin !== INNER || !event.source || event.source !== frame()?.contentWindow || !isValidMessage(event)) return;
    const type = event.data.type;
    if (type === 'inner:enable') {
      sessionStorage.removeItem(keys.disabled);
      refresh();
      return;
    }
    if (!active) return;
    if (type === 'inner:disable') {
      sessionStorage.setItem(keys.disabled, '1');
      refresh();
    } else if (type === 'inner:route-changed') {
      const id = route().instanceId;
      if (!id) return;
      reportViewport();
      const map = conversations();
      if (event.data.convId) {
        map[id] = event.data.convId;
        sessionStorage.removeItem(keys.home);
      } else {
        // During deep-link boot the iframe may briefly announce its home route.
        if (event.data.deliberateHome === false && route().convPath) return;
        delete map[id];
        sessionStorage.setItem(keys.home, '1');
      }
      localStorage.setItem(keys.conversations, JSON.stringify(map));
    } else if (type === 'inner:pong') {
      clearTimeout(timeout);
      banner.remove();
    } else if (type === 'inner:request-switch-instance') switchInstance();
    else if (type === 'inner:request-reload') {
      const id = route().instanceId;
      const conv = conversations()[id];
      const target = id && buildInstanceUrl(location.origin, id, conv);
      if (target && target !== location.href) location.replace(target);
      else reload();
    } else if (type === 'inner:request-toggle-account') {
      root.toggleAttribute('data-agy-show-account');
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!active) return;
    clearTimeout(timeout);
    if (document.hidden) hiddenAt = Date.now();
    else {
      if (route().instanceId && hiddenAt && Date.now() - hiddenAt >= 30000) {
        send('outer:ping');
        timeout = setTimeout(() => document.body?.append(banner), 2500);
      }
      hiddenAt = 0;
    }
  });
  return {
    activate(enabled) {
      active = enabled;
      if (enabled) {
        const target = cold && computeAutoRedirectTarget({href: location.href, pinnedInstanceId: localStorage.getItem(keys.pinned),
          lastInstanceFallback: localStorage.getItem(keys.fallback), lastConvByInstance: conversations(),
          explicitHome: sessionStorage.getItem(keys.home) === '1', alreadyRestored: sessionStorage.getItem(keys.restored) === '1'});
        cold = false;
        if (target) {
          if (route().kind === 'instance') sessionStorage.setItem(keys.restored, '1');
          location.replace(target);
          return;
        }
        window.visualViewport?.addEventListener('resize', reportViewport);
        observer.observe(root, {childList: true, subtree: true, characterData: true});
        render();
      } else {
        window.visualViewport?.removeEventListener('resize', reportViewport);
        observer.disconnect();
        cancelAnimationFrame(pending);
        clearInterval(timer);
        clearTimeout(timeout);
        pending = started = hiddenAt = 0;
        timer = knownFrame = undefined;
        card.remove();
        banner.remove();
        delete root.dataset.agyConnected;
        root.removeAttribute('data-agy-show-account');
      }
    },
    api: {
      getState: () => ({active, route: route().kind, connected: !!frame()}),
      getDiagnostics: () => ({viewport: {width: window.innerWidth, height: window.innerHeight},
        iframe: frame()?.getBoundingClientRect().toJSON() ?? null, connecting: card.isConnected,
        reconnectBanner: banner.isConnected})
    }
  };
}

return {initOuterController};
})();
modules["inner/inner.css"] = "html[data-agy-mobile=\"1\"] {\n  --agy-m-topbar-h: 48px;\n  --agy-m-nav-h: 56px;\n  --target-size: 44px;\n  --agy-bottom: calc(var(--agy-m-nav-h) + env(safe-area-inset-bottom, 0px));\n  --agy-bg: var(--card, var(--background, Canvas));\n  --agy-fg: var(--foreground, CanvasText);\n  --agy-line: var(--border, GrayText);\n}\nhtml[data-agy-mobile=\"1\"][data-agy-kb-open=\"1\"] { --agy-bottom: 0px; }\nhtml[data-agy-mobile=\"1\"] .agy-shell {\n  box-sizing: border-box;\n  height: 100vh !important;\n  height: var(--agy-visible-height, 100svh) !important;\n  padding-bottom: var(--agy-bottom) !important;\n  min-width: 0;\n}\nhtml[data-agy-mobile=\"1\"] :is([data-testid=\"autoscroll-viewport\"], [data-testid=\"conversation-list-sidebar\"]) {\n  scroll-padding-bottom: max(.75rem, env(safe-area-inset-bottom, 0px));\n}\nhtml[data-agy-mobile=\"1\"] :is([data-testid=\"conversation-navigator\"], [data-testid=\"side-panel-sash\"], [data-testid=\"manual-update-button\"], [data-testid=\"right-cluster-fade\"], .agy-inset-shell > div.absolute.left-0.top-0 > span:first-child, .agy-inset-shell > div.absolute.left-0.top-0 > div > span:first-child) {\n  display: none !important;\n}\nhtml[data-agy-mobile=\"1\"] :is([data-testid=\"toggle-overview-panel\"], [data-testid=\"toggle-aux-sidebar\"], [data-testid=\"toggle-maximize-pane\"], [data-testid=\"sidebar-toggle\"]) {\n  position: fixed !important;\n  inset: 0 auto auto 0 !important;\n  width: 1px !important;\n  height: 1px !important;\n  min-width: 0 !important;\n  min-height: 0 !important;\n  padding: 0 !important;\n  overflow: hidden !important;\n  clip-path: inset(50%);\n  opacity: 0;\n  pointer-events: none;\n}\nhtml[data-agy-mobile=\"1\"] .agy-inset-shell > div.absolute.left-0.top-0 {\n  left: 4px !important;\n  width: auto !important;\n  height: var(--agy-m-topbar-h) !important;\n  padding: 0 !important;\n}\nhtml[data-agy-mobile=\"1\"] .agy-inset-shell > div.absolute.left-0.top-0 > div {\n  padding-left: 0 !important;\n}\nhtml[data-agy-mobile=\"1\"] [data-main-content-header=\"true\"] {\n  position: relative;\n  box-sizing: border-box;\n  width: 100% !important;\n  height: var(--agy-m-topbar-h) !important;\n  padding-inline: 52px 124px !important;\n  min-width: 0 !important;\n  display: flex;\n  align-items: center;\n}\nhtml[data-agy-mobile=\"1\"] [data-main-content-header=\"true\"] .agy-layout-vars {\n  padding-left: 0 !important;\n  flex: 1 1 auto !important;\n  min-width: 0 !important;\n}\nhtml[data-agy-mobile=\"1\"] [data-main-content-header=\"true\"] :is(div:has(> nav[aria-label=\"Breadcrumb\"]), nav[aria-label=\"Breadcrumb\"], nav[aria-label=\"Breadcrumb\"] :is(ol, li)) {\n  flex: 1 1 auto;\n  min-width: 0;\n  max-width: 100%;\n}\nhtml[data-agy-mobile=\"1\"] [data-main-content-header=\"true\"] div:has(> [data-testid=\"titlebar-more-actions\"]) {\n  padding-right: 0 !important;\n}\nhtml[data-agy-mobile=\"1\"] [data-main-content-header=\"true\"] div:has(> [data-testid=\"titlebar-more-actions\"]) > div:empty {\n  display: none !important;\n}\nhtml[data-agy-mobile=\"1\"] [data-testid=\"breadcrumb-segment\"] {\n  display: block;\n  line-height: var(--target-size);\n  min-width: 0 !important;\n  max-width: 100% !important;\n  flex: 1 1 auto;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n}\nhtml[data-agy-mobile=\"1\"] [data-testid=\"breadcrumb-segment\"] > span {\n  display: block;\n  max-width: 100%;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n}\nhtml[data-agy-mobile=\"1\"] :is([data-testid=\"sidebar-search-button\"], [data-testid=\"titlebar-more-actions\"], [data-testid=\"agent-input-box\"] button, [role=\"navigation\"][aria-label=\"Sidebar\"] button, [data-testid=\"conversation-row-sidebar\"], [data-testid=\"overview-panel\"] :is(button,[role=\"button\"]), #agy-mobile-bottom-nav button, #agy-mobile-top-actions button, #agy-mobile-side-bar button, #agy-mobile-quick-menu button) {\n  box-sizing: border-box;\n  min-height: var(--target-size) !important;\n  min-width: var(--target-size) !important;\n}\nhtml[data-agy-mobile=\"1\"] :is([data-testid^=\"new-tab-card-\"], [data-testid=\"subagent-node\"], [data-testid=\"background-task-row\"], [data-testid=\"worked-for-collapsible\"], [data-testid=\"tool-group-collapsible\"], [data-testid=\"step-plan-chip\"], [data-testid=\"breadcrumb-segment\"]) {\n  min-height: var(--target-size) !important;\n}\nhtml[data-agy-mobile=\"1\"] [data-testid=\"agent-input-box\"] { max-width: 100%; min-width: 0; }\nhtml[data-agy-mobile=\"1\"] :is([data-testid=\"conversation-view\"], .prose, .markdown-body) {\n  min-width: 0;\n  overflow-wrap: break-word;\n}\nhtml[data-agy-mobile=\"1\"] :is([data-testid=\"conversation-view\"], .prose, .markdown-body) :is(a, code) { overflow-wrap: anywhere; }\nhtml[data-agy-mobile=\"1\"] :is([data-testid=\"conversation-view\"], .prose, .markdown-body) :is(pre, table) {\n  display: block;\n  max-width: 100%;\n  overflow-x: auto;\n  overscroll-behavior-x: contain;\n}\nhtml[data-agy-mobile=\"1\"] :is(#agy-mobile-bottom-nav, #agy-mobile-side-bar, #agy-mobile-top-actions, #agy-mobile-quick-menu) {\n  box-sizing: border-box;\n  background: var(--agy-bg);\n  color: var(--agy-fg);\n  font: 500 14px/1.25 system-ui, sans-serif;\n}\nhtml[data-agy-mobile=\"1\"] :is(#agy-mobile-bottom-nav, #agy-mobile-side-bar, #agy-mobile-top-actions, #agy-mobile-quick-menu) button {\n  font: inherit;\n  background: transparent;\n  border: 0;\n  color: inherit;\n  cursor: pointer;\n  border-radius: 8px;\n}\nhtml[data-agy-mobile=\"1\"] #agy-mobile-bottom-nav {\n  position: fixed;\n  z-index: 4500;\n  inset: auto 0 0;\n  height: var(--agy-bottom);\n  padding: 4px 6px calc(4px + env(safe-area-inset-bottom, 0px));\n  display: grid;\n  grid-template-columns: repeat(4, 1fr);\n  gap: 4px;\n  border-top: 1px solid var(--agy-line);\n}\nhtml[data-agy-mobile=\"1\"] #agy-mobile-bottom-nav button { position: relative; }\nhtml[data-agy-mobile=\"1\"] #agy-mobile-bottom-nav [aria-pressed=\"true\"] {\n  background: var(--muted, ButtonFace);\n  color: var(--secondary-foreground, var(--agy-fg));\n  font-weight: 700;\n}\nhtml[data-agy-mobile=\"1\"] #agy-mobile-bottom-nav [data-badge]::after {\n  content: '';\n  display: inline-block;\n  vertical-align: super;\n  margin-inline-start: 3px;\n  width: 6px;\n  height: 6px;\n  border-radius: 50%;\n  background: var(--primary, currentColor);\n}\nhtml[data-agy-mobile=\"1\"][data-agy-kb-open=\"1\"] #agy-mobile-bottom-nav,\nhtml[data-agy-mobile=\"1\"] #agy-mobile-side-bar,\nhtml[data-agy-mobile=\"1\"] #agy-mobile-backdrop { display: none; }\nhtml[data-agy-mobile=\"1\"] #agy-mobile-top-actions {\n  position: fixed;\n  z-index: 4300;\n  top: 0;\n  right: 0;\n  height: var(--agy-m-topbar-h);\n  display: flex;\n  align-items: center;\n  gap: 6px;\n  padding-right: 6px;\n  max-width: 124px;\n}\nhtml[data-agy-mobile=\"1\"] :is(#agy-mobile-top-actions, #agy-mobile-side-bar) button {\n  height: var(--target-size);\n  border: 1px solid var(--agy-line);\n  border-radius: 10px;\n  background: var(--secondary, rgba(128,128,128,.16));\n  padding: 0 10px;\n  white-space: nowrap;\n}\nhtml[data-agy-mobile=\"1\"]:is([data-agy-mode=\"sessions\"], [data-agy-mode=\"overview\"], [data-agy-menu]) #agy-mobile-backdrop {\n  display: block;\n  position: fixed;\n  z-index: 4400;\n  inset: 0 0 var(--agy-bottom);\n  width: 100%;\n  border: 0;\n  border-radius: 0;\n  background: #0006;\n  color: transparent;\n}\nhtml[data-agy-mobile=\"1\"][data-agy-mode=\"sessions\"]:not([data-agy-menu]) #agy-mobile-backdrop {\n  inset: 0 0 var(--agy-bottom) min(88vw, 340px);\n  width: auto;\n}\nhtml[data-agy-mobile=\"1\"][data-agy-mode=\"overview\"]:not([data-agy-menu]) #agy-mobile-backdrop {\n  inset: 0 0 calc(var(--agy-bottom) + var(--agy-overview-h, 0px));\n}\nhtml[data-agy-mobile=\"1\"][data-agy-mode=\"sessions\"] [data-agy-drawer],\nhtml[data-agy-mobile=\"1\"][data-agy-mode=\"sessions\"] [data-agy-drawer] [role=\"navigation\"][aria-label=\"Sidebar\"] {\n  position: fixed !important;\n  left: 0;\n  top: 0;\n  z-index: 4600;\n  width: min(88vw, 340px) !important;\n  height: 100svh !important;\n  box-sizing: border-box;\n  padding-bottom: max(.75rem, env(safe-area-inset-bottom, 0px));\n  background: var(--agy-bg);\n}\nhtml[data-agy-mobile=\"1\"][data-agy-mode=\"overview\"] [data-testid=\"overview-panel-host\"] {\n  z-index: 4550 !important;\n}\nhtml[data-agy-mobile=\"1\"][data-agy-mode=\"overview\"] [data-testid=\"overview-panel-host-overlay\"] {\n  position: fixed !important;\n  z-index: 4600 !important;\n  inset: auto 0 var(--agy-bottom) !important;\n  box-sizing: border-box;\n  width: 100% !important;\n  max-width: none !important;\n  height: auto !important;\n  max-height: 78svh !important;\n  overflow: auto;\n  border-radius: 16px 16px 0 0;\n  background: var(--agy-bg);\n  box-shadow: 0 -4px 24px #0002;\n}\nhtml[data-agy-mobile=\"1\"][data-agy-mode=\"overview\"] [data-testid=\"overview-panel\"] {\n  width: 100% !important;\n  max-width: none !important;\n  padding: 8px 12px;\n  box-sizing: border-box;\n}\nhtml[data-agy-mobile=\"1\"][data-agy-mode=\"side\"] [data-agy-side-pane] {\n  position: fixed !important;\n  inset: var(--agy-m-topbar-h) 0 var(--agy-bottom) !important;\n  width: 100% !important;\n  max-width: none !important;\n  height: calc(var(--agy-visible-height, 100svh) - var(--agy-bottom) - var(--agy-m-topbar-h)) !important;\n  background: var(--agy-bg);\n  z-index: 4200;\n}\nhtml[data-agy-mobile=\"1\"][data-agy-mode=\"side\"] #agy-mobile-side-bar {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: 8px;\n  position: fixed;\n  inset: 0 62px auto 0;\n  z-index: 4299;\n  height: var(--agy-m-topbar-h);\n  border-bottom: 1px solid var(--agy-line);\n  padding-inline: 10px;\n}\nhtml[data-agy-mobile=\"1\"][data-agy-mode=\"side\"] #agy-mobile-side-bar button:last-child {\n  background: var(--primary, #007acc);\n  color: var(--primary-foreground, #fff);\n  padding: 0 12px;\n}\nhtml[data-agy-mobile=\"1\"][data-agy-mode=\"side\"] [data-agy-side-pane] .agy-layout-vars:has(.agy-aux-tab) {\n  padding-left: 8px !important;\n  margin-left: 0 !important;\n}\nhtml[data-agy-mobile=\"1\"][data-agy-mode=\"sessions\"] #agy-mobile-top-actions { display: none; }\nhtml[data-agy-mobile=\"1\"][data-agy-mode=\"side\"] #agy-mobile-top-actions button:first-child { display: none; }\nhtml[data-agy-mobile=\"1\"] :has(> .agy-aux-tab) { overflow-x: auto; }\nhtml[data-agy-mobile=\"1\"] .agy-aux-tab { min-height: 44px; flex-shrink: 0; }\nhtml[data-agy-mobile=\"1\"] #agy-mobile-quick-menu:not([hidden]) {\n  position: fixed;\n  inset: auto 8px calc(var(--agy-bottom) + 8px);\n  display: grid;\n  z-index: 4700;\n  border: 1px solid var(--agy-line);\n  border-radius: 14px;\n  padding: 8px;\n}\nhtml[data-agy-mobile=\"1\"] :is([data-modal-shell], .agy-dialog) {\n  box-sizing: border-box;\n  max-width: calc(100vw - 16px) !important;\n  max-height: calc(100svh - 32px) !important;\n  overflow-y: auto;\n}\nhtml[data-agy-mobile=\"1\"] [data-testid=\"post-onboarding-terms-body\"] { min-height: 0; overflow-y: auto; }\nhtml[data-agy-mobile=\"1\"] :is([data-modal-shell], .agy-dialog) :is(footer,[data-modal-footer]) {\n  position: sticky;\n  bottom: 0;\n  background: var(--agy-bg);\n}\nhtml[data-agy-mobile=\"1\"][data-agy-modal-open] [data-agy-defer] { display: none !important; }\nhtml[data-agy-mobile=\"1\"][data-agy-modal-open] :is(#agy-mobile-top-actions, #agy-mobile-side-bar, #agy-mobile-quick-menu, #agy-mobile-backdrop, #agy-mobile-bottom-nav) {\n  visibility: hidden;\n}\n";
modules["inner/inner-controller.js"] = (() => {
const { NAMESPACE, OUTER, STORAGE_KEYS, isValidMessage, parseInnerConvId } = modules["shared/protocol.js"];

function initInnerController(refresh) {
  const root = document.documentElement;
  const q = selector => document.querySelector(selector);
  const tid = name => '[data-testid="' + name + '"]';
  const byId = name => q(tid(name));
  const drawerSelector = '[role="navigation"][aria-label="Sidebar"]';
  const overviewSelector = tid('overview-panel-host-overlay');
  let overviewSheet = null;
  const overviewResize = window.ResizeObserver && new window.ResizeObserver(updateOverviewHeight);
  function updateOverviewHeight() {
    const box = overviewSheet?.getBoundingClientRect();
    if (box?.width > 0 && box.height > 0) root.style.setProperty('--agy-overview-h', Math.ceil(box.height) + 'px');
    else root.style.removeProperty('--agy-overview-h');
  }
  function syncOverviewBackdrop(sheet) {
    if (!sheet && !overviewSheet) return;
    if (sheet !== overviewSheet) {
      overviewResize?.disconnect();
      overviewSheet = sheet;
      if (sheet) overviewResize?.observe(sheet, {box: 'border-box'});
    }
    updateOverviewHeight();
  }
  const maximize = () => byId('toggle-maximize-pane');
  const modes = ['sessions', 'chat', 'overview', 'side'];
  let active = false, mode = 'chat', goal, deadline, lastClick, pendingBtw;
  let hostViewport, immediate, overviewAttempts, retryOverviewAt, notificationContainer;
  let previous, initial, drawerWrapper, sideWrapper, notification, raf, wake, fallback, menuOpen = false;
  let lastPath, deliberateHome = false, originalPush, originalReplace, wrappedPush, wrappedReplace;
  const send = (type, data = {}) => window.parent.postMessage({ns: NAMESPACE, type, ...data}, OUTER);
  function element(tag, id) {
    const node = document.createElement(tag);
    if (id) node.id = id;
    return node;
  }
  function button(label, action) {
    const node = element('button');
    node.type = 'button';
    node.textContent = label;
    node.onclick = action;
    return node;
  }
  const nav = element('nav', 'agy-mobile-bottom-nav');
  nav.setAttribute('aria-label', 'Mobile navigation');
  const tabs = modes.map((value, index) => {
    const tab = button(['Sessions', 'Chat', 'Overview', '/btw'][index], () => setMode(value));
    nav.append(tab);
    return tab;
  });
  const backdrop = button('Close panel', () => menuOpen ? showMenu(false) : setMode('chat'));
  backdrop.id = 'agy-mobile-backdrop';
  const strip = element('div', 'agy-mobile-side-bar');
  strip.append(button('← Back to Chat', () => setMode('chat')), button('+ New /btw', openNewBtw));
  const top = element('div', 'agy-mobile-top-actions');
  const more = button('More', () => showMenu(!menuOpen));
  top.append(button('+ /btw', openNewBtw), more);
  for (const bar of [nav, strip, top]) {
    for (const type of ['pointerdown', 'mousedown', 'click']) {
      bar.addEventListener(type, event => {
        if (event.target.closest('button')) event.stopPropagation();
      });
    }
  }
  const menu = element('section', 'agy-mobile-quick-menu');
  function menuItem(label, action) {
    return button(label, () => { showMenu(false); action(); });
  }
  menu.append(menuItem('Switch Instance', () => send('inner:request-switch-instance')),
    menuItem('Reconnect', () => send('inner:request-reload')),
    menuItem('Google Account', () => send('inner:request-toggle-account')),
    menuItem('Desktop View', () => {
      send('inner:disable');
      sessionStorage.setItem(STORAGE_KEYS.disabled, '1');
      refresh();
      showRestore();
    }));
  const restore = button('Mobile View', () => {
    sessionStorage.removeItem(STORAGE_KEYS.disabled);
    send('inner:enable');
    refresh();
    restore.remove();
  });
  restore.style.cssText = 'position:fixed;bottom:8px;right:8px;z-index:4500;min-height:44px';
  function showRestore() {
    if (sessionStorage.getItem(STORAGE_KEYS.disabled) === '1' && (window.innerWidth <= 768 || localStorage.getItem(STORAGE_KEYS.force) === '1')) {
      if (document.body && !restore.isConnected) document.body.append(restore);
    } else restore.remove();
  }
  document.addEventListener('DOMContentLoaded', showRestore, {once: true});
  window.addEventListener('resize', showRestore);
  showRestore();
  function showMenu(open) {
    menuOpen = open;
    root.toggleAttribute('data-agy-menu', open);
    menu.hidden = !open;
    more.setAttribute('aria-expanded', String(open));
    schedule();
  }
  function route(force = false) {
    const pathname = location.pathname;
    if (!active || (!force && pathname === lastPath)) return;
    if (pathname !== lastPath) deliberateHome = lastPath !== undefined;
    lastPath = pathname;
    const convId = parseInnerConvId(pathname);
    if (convId || /^\/web\/[^/]+\/?$/.test(pathname)) send('inner:route-changed', {pathname, convId, deliberateHome});
  }
  function wrapHistory(original) {
    return function (...args) {
      const result = original.apply(this, args);
      route();
      return result;
    };
  }
  window.addEventListener('message', e => {
    if (e.source !== window.parent || e.origin !== OUTER || !isValidMessage(e) || !active) return;
    if (e.data.type === 'outer:ping') send('inner:pong');
    if (e.data.type === 'outer:ready') route(true);
    if (e.data.type === 'outer:viewport') {
      hostViewport = e.data;
      keyboard();
    }
  });
  function keyboard() {
    if (!active) return;
    const vv = window.visualViewport;
    const delta = Math.max(vv ? window.innerHeight - vv.height : 0, hostViewport?.reduction ?? 0);
    if (delta > 140 || (delta > 0 && window.matchMedia('(pointer: coarse)').matches &&
      document.activeElement?.closest('[data-testid="agent-input-box"]') &&
      document.activeElement.matches('textarea,input,[contenteditable="true"]'))) {
      root.dataset.agyKbOpen = '1';
      const height = Math.min(vv?.height ?? window.innerHeight, hostViewport?.height ?? window.innerHeight);
      root.style.setProperty('--agy-visible-height', height + 'px');
    } else {
      delete root.dataset.agyKbOpen;
      root.style.removeProperty('--agy-visible-height');
    }
  }
  function visible(node) {
    return !!node && node.getBoundingClientRect().width > 0 && node.getBoundingClientRect().height > 0;
  }
  function expanded(toggle, fallbackValue) {
    const state = byId(toggle)?.getAttribute('aria-expanded');
    return state === null || state === undefined ? fallbackValue : state === 'true';
  }
  function nativeState() {
    const sidebar = q(drawerSelector);
    const drawerSize = sidebar?.closest('[data-split-sized]');
    const aux = maximize();
    const anchor = byId('side-panel-new-tab-view') || q('.agy-aux-tab') || q('[aria-label="New tab" i]');
    const pane = anchor?.closest('[data-split-sized]');
    if (pane !== sideWrapper) {
      sideWrapper?.removeAttribute('data-agy-side-pane');
      sideWrapper = pane;
      pane?.setAttribute('data-agy-side-pane', '');
    }
    const drawerRect = (drawerSize || sidebar)?.getBoundingClientRect();
    const drawerOpen = drawerRect?.right > 0 && drawerRect.width > 0 &&
      drawerSize?.parentElement?.style.width !== '0px';
    return {sessions: expanded('sidebar-toggle', drawerOpen),
      overview: visible(q(overviewSelector)),
      side: expanded('toggle-aux-sidebar', visible(pane || anchor)),
      maximized: /restore/i.test(aux?.getAttribute('aria-label') || '')};
  }
  function display(value) {
    mode = value;
    root.dataset.agyMode = value;
    modes.forEach((item, index) => tabs[index].setAttribute('aria-pressed', String(item === value)));
  }
  function schedule() {
    if (!active) return;
    if (!raf) raf = requestAnimationFrame(syncModeFromDom);
    if (goal && !immediate) immediate = setTimeout(syncModeFromDom, 0);
  }
  function begin(value) {
    goal = value;
    deadline = Date.now() + 3000;
    lastClick = null;
    overviewAttempts = 0;
    retryOverviewAt = 0;
    display(value);
  }
  function setMode(value) {
    if (!active || !modes.includes(value)) return false;
    showMenu(false);
    pendingBtw = false;
    if (goal !== value) begin(value);
    schedule();
    return true;
  }
  function openNewBtw() {
    if (!setMode('side')) return false;
    pendingBtw = true;
    schedule();
    return true;
  }
  // Allow one native click per observed transition. React can commit in a later frame.
  function clickOnce(key, node) {
    if (!node || lastClick === key) return;
    lastClick = key;
    node.click();
    schedule();
  }
  function syncModeFromDom() {
    cancelAnimationFrame(raf);
    clearTimeout(immediate);
    immediate = raf = 0;
    if (!active || !document.body) return;
    if (!nav.isConnected) document.body.append(nav, backdrop, strip, top, menu);
    const s = nativeState();
    if (!initial && byId('sidebar-toggle')) {
      initial = {...s};
      if (!goal && mode === 'chat') begin('chat');
    }
    const nativeModes = ['side', 'overview', 'sessions'];
    if (!goal && previous) {
      const opened = nativeModes.find(key => s[key] && !previous[key]);
      if (opened) begin(opened);
      else if (mode !== 'chat' && !s[mode]) begin('chat');
      else if (mode === 'side' && !s.maximized) begin('side');
    }
    previous = s;
    const drawer = q(drawerSelector);
    const wrapper = drawer?.closest('[data-split-sized]');
    if (wrapper !== drawerWrapper) {
      drawerWrapper?.removeAttribute('data-agy-drawer');
      drawerWrapper = wrapper;
    }
    wrapper?.toggleAttribute('data-agy-drawer', s.sessions);
    const triggers = {sessions: 'sidebar-toggle', overview: 'toggle-overview-panel', side: 'toggle-aux-sidebar'};
    if (goal) {
      const conflict = nativeModes.find(key => key !== goal && s[key]);
      const nextAction = conflict || (goal !== 'chat' && !s[goal] ? goal : null);
      if (Date.now() >= deadline) {
        display(nativeModes.find(key => s[key]) || 'chat');
        goal = null;
        pendingBtw = false;
      } else if (nextAction === 'overview' && goal === 'overview') {
        const toggle = byId(triggers.overview);
        if (toggle && overviewAttempts < 2 && Date.now() >= retryOverviewAt) {
          overviewAttempts++;
          retryOverviewAt = Date.now() + 250;
          toggle.click();
          schedule();
        }
      } else if (nextAction) clickOnce(nextAction, byId(triggers[nextAction]));
      else if (goal === 'side' && !s.maximized) {
        const control = maximize();
        if (/maximize/i.test(control?.getAttribute('aria-label') || '')) clickOnce('maximize', control);
      } else if (pendingBtw) {
        const card = byId('new-tab-card-side-question');
        if (card) {
          pendingBtw = false;
          goal = null;
          card.click();
        } else clickOnce('new-tab', q('[aria-label="New tab" i]'));
      } else goal = null;
      clearTimeout(wake);
      if (goal) {
        const nextCheck = overviewAttempts === 1 && retryOverviewAt > Date.now() ? retryOverviewAt : deadline;
        wake = setTimeout(syncModeFromDom, Math.min(120, Math.max(0, nextCheck - Date.now())));
      }
    }
    syncOverviewBackdrop(mode === 'overview' ? q(overviewSelector) : null);
    tabs[3].toggleAttribute('data-badge', !!q('.agy-aux-tab,[data-testid="subagent-node"],[data-testid="background-task-row"]'));
    tabs[1].toggleAttribute('data-badge', !!byId('input-cancel-button'));
    const modals = Array.from(document.querySelectorAll('[data-modal-shell]')).filter(visible);
    root.toggleAttribute('data-agy-modal-open', modals.length > 0);
    const prompt = modals.length ? Array.from(document.querySelectorAll('[role="dialog"]')).find(node =>
      /Enable Notifications/i.test(node.textContent) && modals.some(modal =>
        !node.contains(modal) && !modal.contains(node))) : null;
    let container = null;
    for (let parent = prompt?.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      if (parent.querySelector('[data-modal-shell]') || parent.matches('[data-modal-shell]')) break;
      if (getComputedStyle(parent).position === 'fixed') container = parent;
    }
    if (notificationContainer !== container) {
      notificationContainer?.removeAttribute('data-agy-defer');
      notificationContainer = container;
      container?.setAttribute('data-agy-defer', '');
    }
    if (notification !== prompt) {
      notification?.removeAttribute('data-agy-defer');
      notification = prompt;
      prompt?.setAttribute('data-agy-defer', '');
    }
  }
  const structural = '[data-testid],[aria-label],[role="dialog"],[data-modal-shell],.agy-aux-tab';
  const observer = new MutationObserver(records => {
    if (raf) return;
    for (const record of records) {
      if (record.type === 'attributes' && ['style','class'].includes(record.attributeName) &&
          !record.target.matches('[data-split-sized],[data-testid="overview-panel-host-overlay"],[data-modal-shell],.agy-aux-tab')) continue;
      if (record.type === 'attributes' || [...record.addedNodes, ...record.removedNodes].some(node =>
        node.nodeType === 1 && (node.matches(structural) || node.querySelector(structural)))) {
        schedule();
        break;
      }
    }
  });
  function onKey(event) {
    if (event.key !== 'Escape' || (!menuOpen && mode === 'chat') || q('[data-modal-shell]')) return;
    if (menuOpen) showMenu(false);
    else setMode('chat');
  }
  function onClick(event) {
    if (mode === 'sessions' && event.target.closest?.('[data-testid="conversation-row-sidebar"],[data-testid="new-conversation-button"]')) setMode('chat');
  }
  function rect(node) { return visible(node) ? node.getBoundingClientRect().toJSON() : null; }
  function diagnostics() {
    return {viewport: {width: window.innerWidth, height: window.innerHeight, visualHeight: window.visualViewport?.height},
      mode, title: rect(byId('breadcrumb-segment')), composer: rect(byId('agent-input-box')), bottomNav: rect(nav),
      overview: rect(q(overviewSelector)), sidePanel: rect(sideWrapper), modalVisible: visible(q('[data-modal-shell],.agy-dialog'))};
  }
  return {
    api: {getState: () => ({active, mode, pendingMode: goal ?? null, keyboardOpen: !!root.dataset.agyKbOpen}),
      setMode, openNewBtw, getDiagnostics: diagnostics},
    activate(enabled) {
      active = enabled;
      if (active) {
        originalPush = history.pushState;
        originalReplace = history.replaceState;
        history.pushState = wrappedPush = wrapHistory(originalPush);
        history.replaceState = wrappedReplace = wrapHistory(originalReplace);
        window.addEventListener('popstate', route);
        fallback = setInterval(route, 1200);
        window.visualViewport?.addEventListener('resize', keyboard);
        document.addEventListener('focusin', keyboard);
        document.addEventListener('focusout', keyboard);
        document.addEventListener('keydown', onKey);
        document.addEventListener('click', onClick, true);
        observer.observe(root, {childList: true, subtree: true, attributes: true, attributeFilter: ['aria-label','aria-expanded','style','class']});
        showMenu(false);
        display('chat');
        if (byId('sidebar-toggle')) begin('chat');
        route(true);
        keyboard();
        schedule();
      } else {
        observer.disconnect();
        syncOverviewBackdrop(null);
        cancelAnimationFrame(raf);
        clearTimeout(wake);
        clearTimeout(immediate);
        immediate = 0;
        clearInterval(fallback);
        raf = 0;
        if (history.pushState === wrappedPush) history.pushState = originalPush;
        if (history.replaceState === wrappedReplace) history.replaceState = originalReplace;
        window.removeEventListener('popstate', route);
        window.visualViewport?.removeEventListener('resize', keyboard);
        document.removeEventListener('focusin', keyboard);
        document.removeEventListener('focusout', keyboard);
        document.removeEventListener('keydown', onKey);
        document.removeEventListener('click', onClick, true);
        [nav, backdrop, strip, top, menu].forEach(node => node.remove());
        if (initial) {
          const s = nativeState();
          if (s.side && s.maximized !== initial.maximized) maximize()?.click();
          for (const [key, trigger] of Object.entries({overview:'toggle-overview-panel', sessions:'sidebar-toggle', side:'toggle-aux-sidebar'})) {
            if (s[key] !== initial[key]) byId(trigger)?.click();
          }
        }
        drawerWrapper?.removeAttribute('data-agy-drawer');
        drawerWrapper = null;
        sideWrapper?.removeAttribute('data-agy-side-pane');
        notificationContainer?.removeAttribute('data-agy-defer');
        notificationContainer = null;
        notification?.removeAttribute('data-agy-defer');
        goal = previous = initial = sideWrapper = notification = null;
        pendingBtw = false;
        hostViewport = undefined;
        delete root.dataset.agyMode;
        delete root.dataset.agyKbOpen;
        root.removeAttribute('data-agy-menu');
        root.removeAttribute('data-agy-modal-open');
        root.style.removeProperty('--agy-visible-height');
      }
    }
  };
}

return {initInnerController};
})();
modules["entry.js"] = (() => {
const { INNER, OUTER, STORAGE_KEYS, shouldActivateMobile } = modules["shared/protocol.js"];
const { initInnerController } = modules["inner/inner-controller.js"];
const { initOuterController } = modules["outer/outer-controller.js"];
const innerCSS = modules["inner/inner.css"];
const outerCSS = modules["outer/outer.css"];

function boot() {
  const inner = location.origin === INNER && location.pathname.startsWith('/web/');
  if ((!inner && location.origin !== OUTER) || window.__AGY_MOBILE_BOOTED__) return;
  window.__AGY_MOBILE_BOOTED__ = true;
  const root = document.documentElement;
  if (!root) {
    const observer = new MutationObserver(() => {
      if (!document.documentElement) return;
      observer.disconnect();
      window.__AGY_MOBILE_BOOTED__ = false;
      boot();
    });
    observer.observe(document, {childList: true});
    return;
  }
  const style = document.createElement('style');
  style.textContent = inner ? innerCSS : outerCSS;
  root.append(style);
  let active = false;
  const media = window.matchMedia('(max-width: 768px)');
  const controller = inner ? initInnerController(refresh) : initOuterController(refresh);
  function refresh() {
    const enabled = shouldActivateMobile({innerWidth: window.innerWidth, matchMobileMedia: media.matches,
      forceEnable: localStorage.getItem(STORAGE_KEYS.force), disabled: sessionStorage.getItem(STORAGE_KEYS.disabled)});
    if (enabled === active) return;
    active = enabled;
    if (active) root.dataset.agyMobile = '1';
    else delete root.dataset.agyMobile;
    controller.activate(active);
  }
  window.__AGY_MOBILE__ = { version: '0.1.0', context: inner ? 'inner' : 'outer',
    isActive: () => active, ...controller.api,
    getDiagnostics() {
      const targets = Array.from(document.querySelectorAll('button,[role="button"]')).filter(node => {
        const style = getComputedStyle(node);
        return style.visibility !== 'hidden' && style.pointerEvents !== 'none';
      }).map(node => node.getBoundingClientRect()).filter(box => box.width > 0 && box.height > 0);
      return {...controller.api.getDiagnostics(), touchTargets: {total: targets.length,
        undersized: targets.filter(box => box.width < 44 || box.height < 44).length}};
    }
  };
  media.addEventListener('change', refresh);
  window.addEventListener('resize', refresh);
  window.addEventListener('storage', refresh);
  refresh();
}
boot();

return {};
})();
})();
