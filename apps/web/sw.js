// Only built, public-facing UI files belong in this cache. All data goes elsewhere.
const cacheName = 'plantcare-shell-' + BUILD_HASH;
const shell = STATIC_FILES;
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(cacheName)
      .then((cache) =>
        cache.addAll(
          shell.map((path) => new Request(path, { credentials: 'same-origin', cache: 'reload' })),
        ),
      ),
  );
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith('plantcare-shell-') && name !== cacheName) await caches.delete(name);
      }
      await self.clients.claim();
    })(),
  );
});
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (
    event.request.method !== 'GET' ||
    url.origin !== location.origin ||
    url.search ||
    !shell.includes(url.pathname)
  )
    return;
  event.respondWith(
    caches
      .open(cacheName)
      .then(async (cache) => (await cache.match(url.pathname)) || fetch(event.request)),
  );
});
