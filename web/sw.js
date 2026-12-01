const cacheName = 'agy-mobile-shell-__SW_CACHE_VERSION__';
const shell = ['/', '/app.js', '/app.css', '/icon.svg', '/manifest.json'];
self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(cacheName);
  await cache.addAll(shell.map(url => new Request(url, { cache: 'reload' })));
  await self.skipWaiting();
})()));
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const key of await caches.keys()) if (key.startsWith('agy-mobile-shell-') && key !== cacheName) await caches.delete(key);
  await self.clients.claim();
})()));
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.search || !shell.includes(url.pathname)) return;
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    let response;
    try { response = await fetch(event.request, { cache: 'no-cache' }); }
    catch (err) {
      const cached = await cache.match(url.pathname);
      if (cached) return cached;
      throw err;
    }
    if (response.ok) await cache.put(url.pathname, response.clone());
    return response;
  })());
});

self.addEventListener('push', event => {
  let data = {};
  try { data = event.data?.json() || {}; } catch {}
  const title = typeof data.title === 'string' ? data.title : 'Antigravity Mobile';
  const body = typeof data.body === 'string' ? data.body : '';
  const id = typeof data.sessionId === 'string' && /^[a-zA-Z0-9_-]+$/.test(data.sessionId) ? data.sessionId : '';
  event.waitUntil(self.registration.showNotification(title, { body, icon: '/icon.svg', data: { sessionId: id } }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const id = event.notification.data?.sessionId;
  const target = new URL('/', self.location.origin);
  if (typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id)) target.searchParams.set('session', id);
  event.waitUntil((async () => {
    const windows = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
      .filter(client => new URL(client.url).origin === target.origin);
    const preferred = windows.find(client => client.focused) || windows[0];
    if (preferred) {
      if (!target.search) return preferred.focus();
      if (typeof preferred.navigate === 'function') {
        const navigated = await preferred.navigate(target.href).catch(() => null);
        if (navigated) return navigated.focus();
      }
    }
    return self.clients.openWindow(target.href);
  })());
});
