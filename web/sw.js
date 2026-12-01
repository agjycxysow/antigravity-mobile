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
